//! Exact planner: finds the provably best plan as one mixed-integer program over the whole
//! production network, instead of a continuous solve followed by rounding and heuristic passes.
//!
//! ## Model
//! - Every available recipe `r` gets a rate `b_r` (batches/sec) and a whole number of units
//!   `u_r` set to it (plots for a crop, machines for a processed item): `b_r * t_r <= u_r`, where
//!   `t_r` is the recipe's time per batch. A unit makes one thing and is left running, so units
//!   are never shared between recipes, including the tiers of RV upgrade materials.
//! - Every item balances: what's made covers what recipes use plus what's sold. A quick variant
//!   (e.g. `quick_wheat`) makes the same item as the regular one (`wheat`).
//! - Each facility's units per recipe add up to at most what's owned, counting only units at a
//!   high enough level for each recipe.
//! - A crop that needs a growing environment needs its plots covered: each environment building
//!   runs one mode and one coverage mix (see [`crate::coverage::single_building_options`]).
//! - Woodland and Mine byproducts (Wood Blocks, Mineral Sand) balance like any other item, so the
//!   Woodworking Bench and Chimney Kiln can use them.
//! - During a season, its items also earn points when sold, which a priority or floor can name
//!   as [`crate::models::SEASON_POINTS`]. Season seeds cost the season currency, which plans treat
//!   as unlimited (see [`crate::models::SeasonTerms`]) unless the player sets a daily budget:
//!   `86400 * sum of seed_cost_r * b_r <= currency per day`.
//! - The objective is the target currency per second from everything sold; for coins, minus seed
//!   costs (seeds are paid in coins, so they don't come off an Aniimo EXP total). A floor can
//!   name another currency, so a plan keeps up the Aniimo EXP or Aniipods an earlier solve found
//!   while earning as many coins as that leaves room for. For an RV level-up
//!   ([`Goal::LevelUp`]) it's the pace instead: level-ups per day, where making the coins and
//!   items it costs, on top of what's already in stock, takes a day per level-up. Stock enters each
//!   balance as `pace * stock`, and the cost as `-pace * cost`, which keeps the model linear.
//!
//! ## Search
//! Branch and bound over the whole-unit variables, with each node's continuous relaxation solved
//! from scratch by `microlp` (its own integer search isn't robust enough here). Nodes are explored
//! best bound first; a node whose relaxation can't beat the best plan found so far is dropped. When
//! the search runs out of nodes the plan is proven optimal; if it hits the time limit, the best
//! open bound says how far from optimal it could be.

use std::collections::{BTreeMap, BinaryHeap, HashMap};
use std::time::{Duration, Instant};

use microlp::{ComparisonOp, OptimizationDirection, Problem};

use crate::coverage::{
    facility_footprint, mode_temperature, single_building_options, temperature_mode, CoverageOption,
    building_size, pair_options_over_offsets, Offset, PairOption, PairSizes, Zone,
};
use crate::models::{byproduct_item, FacilityCounts, ModuleLevels, ProductionItem};
use crate::power::{electric_level, watts_per_level, GENERATOR};

/// Whether plans may place two environment buildings to overlap, for the zone their temperatures
/// make together. Confirmed in game: a plot reached by Scorching and Cool reads Warm and grows a
/// Warm crop at 100%, and one reached by Warm and Cool reads Room temp, growing a Scorching crop
/// at 50% and a Warm one at 80%.
const OVERLAP_ZONES: bool = true;

/// Switched on only to measure how much the coverage model could be leaving on the table. It lets
/// a building or a pair take a fraction of each arrangement instead of committing to one, so the
/// plan solves an easier problem than the game and earns at least what the true best possibly
/// could. Mixing arrangements is a far tighter relaxation than allowing the most of every type in
/// every zone at once, which no layout comes near: for a Farmland and Woodland pair that box
/// holds 103 plots where 55 really fit, so it reported a gap whatever the plan did. Off in every
/// real plan; the `coverage_gap` test turns it on.
static COVERAGE_RELAXED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[doc(hidden)]
pub fn set_coverage_relaxed(on: bool) {
    COVERAGE_RELAXED.store(on, std::sync::atomic::Ordering::Relaxed);
}

fn coverage_relaxed() -> bool {
    // A wasm build has no switch to flip from the outside, so the measurement builds its own copy
    // with `ANIIMAX_RELAX_COVERAGE` set and runs it through the same solver the app uses.
    option_env!("ANIIMAX_RELAX_COVERAGE").is_some()
        || COVERAGE_RELAXED.load(std::sync::atomic::Ordering::Relaxed)
}

// Each invocation compares layouts using the same buildings, modes and crew
// requirements. Keep the original geometry as a witness, but compare only
// capacities that can serve plots demanded by this model.
fn useful_coverage<T>(options: Vec<T>, capacity: impl Fn(&T) -> Vec<u32>) -> Vec<T> {
    let mut frontier: Vec<(Vec<u32>,T)> = Vec::new();
    let covers = |a: &[u32], b: &[u32]| a.iter().zip(b).all(|(x,y)| x>=y);
    for option in options {
        let counts = capacity(&option);
        if frontier.iter().any(|(other,_)| covers(other,&counts)) { continue; }
        frontier.retain(|(other,_)| !covers(&counts,other));
        frontier.push((counts,option));
    }
    frontier.into_iter().map(|(_,option)|option).collect()
}

/// Exact upper-envelope facets of the downward-closed convex hull of single-building
/// coverage options (each capped by `limits`). Every facet `sum_t a[t] * alloc[t] <= rhs * B`
/// is verified against all capped options so it is a 100% valid relaxation.
fn single_coverage_facets(options: &[CoverageOption], limits: &[u32]) -> Vec<(Vec<f64>, f64)> {
    let dim = limits.len();
    if dim == 2 {
        let mut by_x = BTreeMap::<u32, u32>::new();
        for o in options {
            let x = o.counts[0].min(limits[0]);
            let y = o.counts[1].min(limits[1]);
            by_x.entry(x).and_modify(|e| *e = (*e).max(y)).or_insert(y);
        }
        let mut pts: Vec<(i64, i64)> = Vec::new();
        for (x, y) in by_x {
            let (xi, yi) = (i64::from(x), i64::from(y));
            // Keep only upper concave envelope points: remove p_b if cross(p_b - p_a, p_c - p_b) >= 0.
            while pts.len() >= 2 {
                let (xa, ya) = pts[pts.len() - 2];
                let (xb, yb) = pts[pts.len() - 1];
                let cross = (xb - xa) * (yi - yb) - (yb - ya) * (xi - xb);
                if cross >= 0 {
                    pts.pop();
                } else {
                    break;
                }
            }
            pts.push((xi, yi));
        }
        let mut facets = Vec::new();
        for edge in pts.windows(2) {
            let ((x1, y1), (x2, y2)) = (edge[0], edge[1]);
            let a = y1 - y2;
            let b = x2 - x1;
            if a <= 0 || b <= 0 { continue; }
            let rhs = x2 * y1 - x1 * y2;
            if rhs > 0 {
                facets.push((vec![a as f64, b as f64], rhs as f64));
            }
        }
        return facets;
    }
    if dim == 3 {
        // Exact 3D upper-hull normals of the (5x5, 4x4, 2x2) single-building frontier.
        // Computing RHS directly as the max over the capped options guarantees validity
        // for any facility count caps.
        const NORMALS: &[[u32; 3]] = &[
            [1, 1, 0],
            [1, 1, 1],
            [2, 2, 1],
            [3, 2, 1],
            [5, 2, 2],
            [5, 3, 0],
            [6, 1, 1],
            [19, 6, 3],
        ];
        let mut facets = Vec::new();
        for &[a, b, c] in NORMALS {
            let rhs = options.iter().map(|o| {
                a * o.counts[0].min(limits[0])
                    + b * o.counts[1].min(limits[1])
                    + c * o.counts[2].min(limits[2])
            }).max().unwrap_or(0);
            if rhs > 0 {
                facets.push((vec![f64::from(a), f64::from(b), f64::from(c)], f64::from(rhs)));
            }
        }
        return facets;
    }
    Vec::new()
}

/// Exact packing check: find `count` options from `options` whose componentwise sum
/// covers `need`. Returns `(option_index, multiplicity)` pairs or `None` if unpackable.
fn pack_single_options(options: &[CoverageOption], count: u32, need: &[u32]) -> Option<Vec<(usize, u32)>> {
    if count == 0 {
        return need.iter().all(|&d| d == 0).then_some(Vec::new());
    }
    if options.is_empty() {
        return None;
    }
    let dim = need.len();
    if need.iter().all(|&d| d == 0) {
        return Some(vec![(0, count)]);
    }
    if count == 1 {
        return options.iter().position(|o| {
            o.counts.len() >= dim && (0..dim).all(|t| o.counts[t] >= need[t])
        }).map(|idx| vec![(idx, 1)]);
    }
    let mut max_dim = vec![0u32; dim];
    for o in options {
        for t in 0..dim {
            if let Some(&c) = o.counts.get(t) {
                max_dim[t] = max_dim[t].max(c);
            }
        }
    }
    fn dfs(
        options: &[CoverageOption],
        max_dim: &[u32],
        start: usize,
        rem: u32,
        need: &[u32],
        chosen: &mut Vec<usize>,
    ) -> bool {
        let dim = need.len();
        if need.iter().all(|&d| d == 0) {
            for _ in 0..rem {
                chosen.push(0);
            }
            return true;
        }
        if rem == 0 {
            return false;
        }
        for t in 0..dim {
            if need[t] > rem.saturating_mul(max_dim[t]) {
                return false;
            }
        }
        if rem == 1 {
            if let Some(rel) = options[start..].iter().position(|o| (0..dim).all(|t| o.counts[t] >= need[t])) {
                chosen.push(start + rel);
                return true;
            }
            return false;
        }
        let mut next = vec![0u32; dim];
        for idx in start..options.len() {
            let o = &options[idx];
            // Skip options that make zero progress on every remaining need.
            if !(0..dim).any(|t| need[t] > 0 && o.counts[t] > 0) {
                continue;
            }
            for t in 0..dim {
                next[t] = need[t].saturating_sub(o.counts[t]);
            }
            chosen.push(idx);
            if dfs(options, max_dim, idx, rem - 1, &next, chosen) {
                return true;
            }
            chosen.pop();
        }
        false
    }
    let mut chosen = Vec::with_capacity(count as usize);
    if !dfs(options, &max_dim, 0, count, need, &mut chosen) {
        return None;
    }
    let mut grouped = BTreeMap::<usize, u32>::new();
    for idx in chosen {
        *grouped.entry(idx).or_default() += 1;
    }
    Some(grouped.into_iter().collect())
}

/// Exact packing check for overlapping building pairs: find `count` `PairOption`s from `options`
/// whose componentwise 3-zone counts cover `need` (`3 * dim` flattened).
fn pack_pair_options(options: &[PairOption], count: u32, need: &[u32], dim: usize) -> Option<Vec<(usize, u32)>> {
    if count == 0 {
        return need.iter().all(|&d| d == 0).then_some(Vec::new());
    }
    if options.is_empty() || dim == 0 {
        return None;
    }
    if need.iter().all(|&d| d == 0) {
        return Some(vec![(0, count)]);
    }
    let flat_len = 3 * dim;
    let covers_need = |o: &PairOption, req: &[u32]| -> bool {
        for z in 0..3 {
            for t in 0..dim {
                if o.counts[z].get(t).copied().unwrap_or(0) < req[z * dim + t] {
                    return false;
                }
            }
        }
        true
    };
    if count == 1 {
        return options.iter().position(|o| covers_need(o, need)).map(|idx| vec![(idx, 1)]);
    }
    // Keep only options making positive progress on at least one needed slot,
    // ordered by total clipped progress descending so DFS finds a packing immediately.
    let mut useful: Vec<(usize, u32)> = options.iter().enumerate().filter_map(|(idx, o)| {
        let mut score = 0u32;
        for z in 0..3 {
            for t in 0..dim {
                let req = need[z * dim + t];
                if req > 0 {
                    score += o.counts[z].get(t).copied().unwrap_or(0).min(req);
                }
            }
        }
        (score > 0).then_some((idx, score))
    }).collect();
    if useful.is_empty() {
        return None;
    }
    useful.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    let cand_indices: Vec<usize> = useful.into_iter().map(|(idx, _)| idx).collect();
    let mut max_dim = vec![0u32; flat_len];
    for &idx in &cand_indices {
        let o = &options[idx];
        for z in 0..3 {
            for t in 0..dim {
                let c = o.counts[z].get(t).copied().unwrap_or(0);
                if c > max_dim[z * dim + t] {
                    max_dim[z * dim + t] = c;
                }
            }
        }
    }
    fn dfs(
        options: &[PairOption],
        cand: &[usize],
        max_dim: &[u32],
        dim: usize,
        start: usize,
        rem: u32,
        need: &[u32],
        chosen: &mut Vec<usize>,
        budget: &mut usize,
    ) -> bool {
        if need.iter().all(|&d| d == 0) {
            for _ in 0..rem {
                chosen.push(cand[0]);
            }
            return true;
        }
        if rem == 0 || *budget == 0 {
            return false;
        }
        *budget -= 1;
        for i in 0..need.len() {
            if need[i] > rem.saturating_mul(max_dim[i]) {
                return false;
            }
        }
        if rem == 1 {
            for &idx in &cand[start..] {
                let o = &options[idx];
                let mut ok = true;
                for z in 0..3 {
                    for t in 0..dim {
                        if o.counts[z].get(t).copied().unwrap_or(0) < need[z * dim + t] {
                            ok = false;
                            break;
                        }
                    }
                    if !ok { break; }
                }
                if ok {
                    chosen.push(idx);
                    return true;
                }
            }
            return false;
        }
        let mut next = vec![0u32; need.len()];
        for pos in start..cand.len() {
            let idx = cand[pos];
            let o = &options[idx];
            let mut progress = false;
            for z in 0..3 {
                for t in 0..dim {
                    let i = z * dim + t;
                    let c = o.counts[z].get(t).copied().unwrap_or(0);
                    if need[i] > 0 && c > 0 { progress = true; }
                    next[i] = need[i].saturating_sub(c);
                }
            }
            if !progress { continue; }
            chosen.push(idx);
            if dfs(options, cand, max_dim, dim, pos, rem - 1, &next, chosen, budget) {
                return true;
            }
            chosen.pop();
            if *budget == 0 { return false; }
        }
        false
    }
    let mut chosen = Vec::with_capacity(count as usize);
    let mut budget = 50_000usize;
    if !dfs(options, &cand_indices, &max_dim, dim, 0, count, need, &mut chosen, &mut budget) {
        return None;
    }
    let mut grouped = BTreeMap::<usize, u32>::new();
    for idx in chosen {
        *grouped.entry(idx).or_default() += 1;
    }
    Some(grouped.into_iter().collect())
}

/// Reconstructs exact `ExactPair` and `ExactEnvironment` choices for all active
/// `VarKind::EnvironmentPairRelaxed` and `VarKind::EnvironmentRelaxed` variables in `values`.
/// Returns `None` if any active relaxed group lands on a convex-hull gap point that cannot
/// be packed into exact physical placements covering all plot demand.
fn reconstruct_relaxed_climate(model: &Model<'_>, values: &[f64]) -> Option<(Vec<ExactPair>, Vec<ExactEnvironment>)> {
    let has_relaxed_env = model.kinds.iter().zip(values).any(|(k, &v)| {
        matches!(k, VarKind::EnvironmentRelaxed { .. }) && v > 0.5
    });
    let has_relaxed_pair = model.kinds.iter().zip(values).any(|(k, &v)| {
        matches!(k, VarKind::EnvironmentPairRelaxed { .. }) && v > 0.5
    });
    if !has_relaxed_env && !has_relaxed_pair {
        return Some((Vec::new(), Vec::new()));
    }
    let mut demand = BTreeMap::<(u64, &str), f64>::new();
    let mut pooled_or_dispatched = std::collections::HashSet::<(&str, &str)>::new();
    for kind in &model.kinds {
        match kind {
            VarKind::ContinuousSite { recipe, .. } | VarKind::PooledUnits(recipe) => {
                pooled_or_dispatched.insert((&recipe.facility, crate::models::base_item_name(&recipe.name)));
            }
            _ => {}
        }
    }
    for (idx, (kind, &v)) in model.kinds.iter().zip(values).enumerate() {
        if v <= 1e-7 { continue; }
        let recipe = match kind {
            VarKind::Units(r) if model.integer[idx] => Some(*r),
            VarKind::Units(r) if !pooled_or_dispatched.contains(&(&r.facility, crate::models::base_item_name(&r.name))) => Some(*r),
            VarKind::ContinuousSite { recipe, .. } | VarKind::PooledUnits(recipe) => Some(*recipe),
            _ => None,
        };
        if let Some(recipe) = recipe {
            if let Some(env) = recipe.environment.as_deref() {
                if let Some(fp) = facility_footprint(&recipe.facility).map(f64::to_bits) {
                    let count = if model.integer[idx] { v.round() } else { v };
                    *demand.entry((fp, env)).or_default() += count;
                }
            }
        }
    }
    // Subtract coverage already supplied by exact single-building or pair variables.
    for (kind, &v) in model.kinds.iter().zip(values) {
        if v <= 0.5 { continue; }
        let mult = v.round();
        match kind {
            VarKind::Environment { mode, types, option, .. } => {
                for (t, &fac) in types.iter().enumerate() {
                    if option.counts[t] > 0 {
                        if let Some(fp) = facility_footprint(fac).map(f64::to_bits) {
                            if let Some(rem) = demand.get_mut(&(fp, *mode)) {
                                *rem = (*rem - mult * f64::from(option.counts[t])).max(0.0);
                            }
                        }
                    }
                }
            }
            VarKind::EnvironmentPair { modes, types, option, .. } => {
                let middle = crate::coverage::mode_temperature(modes.0)
                    .zip(crate::coverage::mode_temperature(modes.1))
                    .and_then(|(a, b)| temperature_mode(a + b));
                let zone_modes = [Some(modes.0), middle, Some(modes.1)];
                for (z, zmode) in zone_modes.into_iter().enumerate() {
                    let Some(mode) = zmode else { continue };
                    for (t, &fac) in types.iter().enumerate() {
                        if option.counts[z][t] > 0 {
                            if let Some(fp) = facility_footprint(fac).map(f64::to_bits) {
                                if let Some(rem) = demand.get_mut(&(fp, mode)) {
                                    *rem = (*rem - mult * f64::from(option.counts[z][t])).max(0.0);
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let mut out_pairs = Vec::new();
    if has_relaxed_pair {
        // Collect pair_alloc values keyed by (buildings, modes, zone_idx, facility).
        let mut alloc_vals = BTreeMap::<((&str, &str), (&str, &str), usize, &str), f64>::new();
        for (kind, &v) in model.kinds.iter().zip(values) {
            if let VarKind::EnvironmentPairAlloc { buildings, modes, zone, facility } = kind {
                if v > 1e-7 {
                    *alloc_vals.entry((*buildings, *modes, *zone as usize, *facility)).or_default() += v;
                }
            }
        }
        // Track which (fp, mode) keys also have active single-building relaxed coverage,
        // so fractional pair allocations can fall back to floor when single buildings absorb the rest.
        let mut single_relaxed_modes = std::collections::BTreeSet::<&str>::new();
        for (kind, &v) in model.kinds.iter().zip(values) {
            if let VarKind::EnvironmentRelaxed { mode, .. } = kind {
                if v > 0.5 {
                    single_relaxed_modes.insert(*mode);
                }
            }
        }
        for (kind, &v) in model.kinds.iter().zip(values) {
            let VarKind::EnvironmentPairRelaxed { buildings, modes, types } = kind else { continue };
            if v <= 0.5 { continue; }
            let count = v.round() as u32;
            let dim = types.len();
            let middle = mode_temperature(modes.0)
                .zip(mode_temperature(modes.1))
                .and_then(|(a, b)| temperature_mode(a + b));
            let zone_modes = [Some(modes.0), middle, Some(modes.1)];
            let mut raw = vec![0.0_f64; 3 * dim];
            let mut need = vec![0u32; 3 * dim];
            let mut frac_slots = Vec::new();
            for z in 0..3 {
                let Some(zmode) = zone_modes[z] else { continue };
                for (t, &fac) in types.iter().enumerate() {
                    let a = alloc_vals.get(&(*buildings, *modes, z, fac)).copied().unwrap_or(0.0);
                    let fp = facility_footprint(fac).map(f64::to_bits).unwrap_or(0);
                    let rem = demand.get(&(fp, zmode)).copied().unwrap_or(0.0);
                    let eff = a.min(rem);
                    raw[z * dim + t] = eff;
                    let c = if eff <= 1e-6 { 0 } else { (eff - 1e-6).ceil() as u32 };
                    need[z * dim + t] = c;
                    if c > 0 && (eff - eff.floor()) > 1e-5 && (eff.ceil() - eff) > 1e-5 && single_relaxed_modes.contains(zmode) {
                        frac_slots.push((z * dim + t, eff.ceil() - eff));
                    }
                }
            }
            let options = pair_options_over_offsets(PairSizes::of(buildings.0, buildings.1), types);
            let mut packed = pack_pair_options(&options, count, &need, dim);
            if packed.is_none() && !frac_slots.is_empty() {
                // Sort fractional slots by largest upward rounding gap and try flooring them
                // one by one (the single-building reconstruction below verifies total demand).
                frac_slots.sort_by(|a, b| b.1.total_cmp(&a.1));
                let mut trial = need.clone();
                for &(slot, _) in &frac_slots {
                    if trial[slot] > 0 {
                        trial[slot] -= 1;
                        if let Some(p) = pack_pair_options(&options, count, &trial, dim) {
                            packed = Some(p);
                            break;
                        }
                    }
                }
            }
            if packed.is_none() && count == 1 {
                // Offload demand on modes that also have active single-building relaxed coverage:
                // require exact satisfaction only on modes with NO single-building fallback,
                // and pick the PairOption covering the most total remaining demand.
                let mut strict_need = vec![0u32; 3 * dim];
                for z in 0..3 {
                    let Some(zmode) = zone_modes[z] else { continue };
                    if !single_relaxed_modes.contains(zmode) {
                        for t in 0..dim {
                            strict_need[z * dim + t] = need[z * dim + t];
                        }
                    }
                }
                let mut best_opt: Option<(usize, u32)> = None;
                for (opt_idx, o) in options.iter().enumerate() {
                    let mut ok = true;
                    let mut covered = 0u32;
                    for z in 0..3 {
                        for t in 0..dim {
                            let c = o.counts[z].get(t).copied().unwrap_or(0);
                            if c < strict_need[z * dim + t] {
                                ok = false;
                                break;
                            }
                            covered += c.min(need[z * dim + t]);
                        }
                        if !ok { break; }
                    }
                    if ok && best_opt.is_none_or(|(_, s)| covered > s) {
                        best_opt = Some((opt_idx, covered));
                    }
                }
                if let Some((opt_idx, _)) = best_opt {
                    packed = Some(vec![(opt_idx, 1)]);
                }
            }
            let packed = packed?;
            for (opt_idx, mult) in packed {
                let option = &options[opt_idx];
                for (z, zmode) in zone_modes.into_iter().enumerate() {
                    let Some(mode) = zmode else { continue };
                    for (t, &fac) in types.iter().enumerate() {
                        if option.counts[z][t] > 0 {
                            if let Some(fp) = facility_footprint(fac).map(f64::to_bits) {
                                if let Some(rem) = demand.get_mut(&(fp, mode)) {
                                    *rem = (*rem - f64::from(mult) * f64::from(option.counts[z][t])).max(0.0);
                                }
                            }
                        }
                    }
                }
                let covers = |z: Zone| {
                    types.iter().zip(&option.counts[z as usize])
                        .filter(|(_, c)| **c > 0)
                        .map(|(t, c)| ((*t).to_string(), *c))
                        .collect()
                };
                out_pairs.push(ExactPair {
                    buildings: (buildings.0.to_string(), buildings.1.to_string()),
                    modes: (modes.0.to_string(), modes.1.to_string()),
                    offset: option.offset,
                    count: mult,
                    zone_modes: [
                        Some(modes.0.to_string()),
                        middle.map(str::to_string),
                        Some(modes.1.to_string()),
                    ],
                    zone_covers: [covers(Zone::First), covers(Zone::Both), covers(Zone::Second)],
                });
            }
        }
    }

    let mut out_envs = Vec::new();
    for (kind, &v) in model.kinds.iter().zip(values) {
        let VarKind::EnvironmentRelaxed { building, mode, types } = kind else { continue };
        if v <= 0.5 { continue; }
        let count = v.round() as u32;
        let need: Vec<u32> = types.iter().map(|&fac| {
            let fp = facility_footprint(fac).map(f64::to_bits).unwrap_or(0);
            let raw = demand.get(&(fp, *mode)).copied().unwrap_or(0.0);
            if raw <= 1e-6 { 0 } else { (raw - 1e-6).ceil() as u32 }
        }).collect();
        let options = single_building_options(building_size(building), types);
        let packed = pack_single_options(&options, count, &need)?;
        for (opt_idx, mult) in packed {
            let option = &options[opt_idx];
            for (t, &fac) in types.iter().enumerate() {
                if option.counts[t] > 0 {
                    if let Some(fp) = facility_footprint(fac).map(f64::to_bits) {
                        if let Some(rem) = demand.get_mut(&(fp, *mode)) {
                            *rem = (*rem - f64::from(mult) * f64::from(option.counts[t])).max(0.0);
                        }
                    }
                }
            }
            out_envs.push(ExactEnvironment {
                building: (*building).to_string(),
                mode: (*mode).to_string(),
                count: mult,
                covers: types.iter().zip(&option.counts)
                    .filter(|(_, c)| **c > 0)
                    .map(|(t, c)| ((*t).to_string(), *c))
                    .collect(),
                option: option.clone(),
            });
        }
    }
    if demand.values().any(|&rem| rem > 1e-5) {
        return None;
    }
    Some((out_pairs, out_envs))
}

/// Environment buildings and the modes each can run.
pub(crate) const ENVIRONMENT_BUILDINGS: &[(&str, &[&str])] = &[
    ("Heat Furnace", &["Warm", "Scorching"]),
    ("Cooling Unit", &["Cool", "Freeze"]),
    ("Sunlamp", &["Adequate"]),
];

/// Two environment buildings placed to overlap, and what their three zones cover.
#[derive(Debug, Clone)]
pub struct ExactPair {
    /// The two buildings, e.g. `("Cooling Unit", "Heat Furnace")`.
    pub buildings: (String, String),
    /// What each is set to, e.g. `("Freeze", "Warm")`.
    pub modes: (String, String),
    /// Where the second building sits relative to the first.
    pub offset: Offset,
    /// How many pairs like this the plan uses.
    pub count: u32,
    /// The mode each zone reads as: the first building's, the two added, then the second's.
    pub zone_modes: [Option<String>; 3],
    /// Plots covered per zone, as `(facility, count)`.
    pub zone_covers: [Vec<(String, u32)>; 3],
}

/// How an environment building is set up in an exact plan.
#[derive(Debug, Clone)]
pub struct ExactEnvironment {
    pub building: String,
    pub mode: String,
    /// How many of the owned buildings run this mode and coverage mix.
    pub count: u32,
    /// Facilities covered per building, e.g. `[("Farmland", 16)]`.
    pub covers: Vec<(String, u32)>,
    pub option: CoverageOption,
}

/// The result of [`solve_exact`].
#[derive(Debug, Clone)]
pub struct ExactPlan {
    /// Coins (or other target currency) per second.
    pub rate_per_second: f64,
    /// The goal's value: the same as `rate_per_second` when earning, otherwise the most of a
    /// byproduct per second or the level-up pace.
    pub objective: f64,
    /// No plan can earn more than this: the same as `rate_per_second` once proven optimal.
    pub upper_bound: f64,
    /// `true` if the search finished, so `rate_per_second` is the best possible.
    pub proven_optimal: bool,
    /// Relaxations solved during the search.
    pub nodes: u32,
    /// Batches/sec of each recipe that runs.
    pub recipe_rates: BTreeMap<String, f64>,
    /// Whole units set to each recipe that runs.
    pub units: BTreeMap<String, u32>,
    pub continuous_sites: BTreeMap<String, u32>,
    /// Units/sec sold of each item.
    pub sold: BTreeMap<String, f64>,
    pub environment: Vec<ExactEnvironment>,
    /// Overlapping pairs of environment buildings (see [`ExactPair`]).
    pub pairs: Vec<ExactPair>,
    /// Level-ups per day, for a level-up goal (see [`PACE_UNIT`]).
    pub pace: Option<f64>,
    /// When planning with the player's roster, `(building, member, share of its day)` for each
    /// environment building kind a member staffs (see [`crate::models::Crew`]).
    pub staffing: Vec<(String, usize, f64)>,
    /// Crop work assigned to each roster member under a headcount limit.
    pub crop_staffing: Vec<(String, u32, usize, f64)>,
    pub work_routes: Vec<WorkRoute>,
    pub work_posts: Vec<(String, usize, f64)>,
    /// Member and walking days/day.
    pub movement_staffing: Vec<(usize, f64)>,
    /// Hauling days/day assigned to each roster member, sharing its production capacity.
    pub hauling_staffing: Vec<(usize, f64)>,
    pub hauling_routes: Vec<(String, usize, f64)>,
    /// Recipe variant, site group and occupied units (time shares for turn recipes).
    pub fixed_sites: Vec<(String, usize, f64)>,
}

#[derive(Debug, Clone)]
pub struct WorkRoute {
    pub recipe: String,
    pub member: usize,
    pub crop: Option<(String, u32)>,
    pub mobile: bool,
    pub rate: f64,
}

/// What a plan optimizes.
#[derive(Debug, Clone, Copy)]
pub enum Goal<'a> {
    /// The most currency per second while making at least each `(byproduct, per second)` floor
    /// (e.g. `("Wood Blocks", 1.2)`), for "prioritize byproducts".
    Earn { floors: &'a [(String, f64)] },
    /// Grow as many seasonal crops as possible, then diversify ordinary crops at the owned levels.
    CropVariety { seasonal_only: bool },
    /// Maximize a currency or byproduct while preserving planting coverage and earlier priorities.
    EarnWithCropVariety { minimum: u32, seasonal_only: bool, floors: &'a [(String, f64)] },
    /// The most of one byproduct per second (e.g. `"Wood Blocks"`), ignoring currency: how high
    /// that byproduct's floor can go.
    MostOf(&'a str),
    /// The soonest RV level-up: the most level-ups per day (see [`PACE_UNIT`]).
    LevelUp(&'a LevelUp),
    /// The most of `target` per second, a currency other than coins (season points), while
    /// keeping up at least `pace` level-ups per day, which coins still pay for: during a season,
    /// the fastest level-up with as much of the season as it leaves room for.
    MostWhileLevelingUp(&'a LevelUp, f64, &'a str),
    /// The most currency per second while keeping up at least `pace` level-ups per day and each
    /// `(currency, per second)` floor (the season points the solve above found): the fastest
    /// level-up, earning as much as it leaves room for.
    EarnWhileLevelingUp(&'a LevelUp, f64, &'a [(String, f64)]),
    /// With the pace, coins per second and floors all kept, the most extra of what the level-up
    /// costs (each as a share of its cost): spare Bench and Kiln time processes whatever the
    /// level-up doesn't need yet, instead of leaving it raw.
    StockUp(&'a LevelUp, f64, f64, &'a [(String, f64)]),
    /// Maximize productive material work, independent of the worker's speed, or keep its maximum.
    MaterialWork { base: &'a Goal<'a>, minimum: Option<f64> },
    /// Balanced net production of the outstanding RV materials, keeping the main priorities.
    UpgradeMaterials { base: &'a Goal<'a>, level_up: &'a LevelUp, minimum: Option<f64> },
    /// Optimize the RV pace, or preserve it while pursuing a later priority.
    LevelUpPriority { base: &'a Goal<'a>, level_up: &'a LevelUp, minimum: Option<f64> },
}

impl Goal<'_> {
    /// The `(byproduct or currency, per second)` floors a plan for this goal has to keep.
    fn floors(&self) -> &[(String, f64)] {
        match self {
            Goal::Earn { floors } | Goal::EarnWithCropVariety { floors, .. } | Goal::EarnWhileLevelingUp(.., floors)
            | Goal::StockUp(.., floors) => floors,
            Goal::MaterialWork { base, .. } | Goal::UpgradeMaterials { base, .. }
            | Goal::LevelUpPriority { base, .. } => base.floors(),
            Goal::CropVariety { .. } | Goal::MostOf(_) | Goal::LevelUp(_) | Goal::MostWhileLevelingUp(..) => &[],
        }
    }
}

/// What an RV level-up costs and what's already in stock, as `(item, amount)` with `"coins"` for
/// coins, e.g. cost `[("coins", 69000.0), ("rough_lumber", 290.0), ("coarse_sifted_ore", 360.0)]`.
/// Stock can hold anything, including Wood Blocks and Mineral Sand (`wood_block`, `mineral_sand`)
/// or a lower tier the Bench or Kiln can still turn into what's needed.
#[derive(Debug, Clone, Default, serde::Deserialize)]
pub struct LevelUp {
    pub cost: Vec<(String, f64)>,
    #[serde(default)]
    pub stock: Vec<(String, f64)>,
    #[serde(default)]
    pub future_stock: Vec<(String, f64)>,
    #[serde(default)]
    pub no_sell_stock: bool,
    #[serde(default)]
    pub fixed_pace: Option<f64>,
}

impl LevelUp {
    fn amount(list: &[(String, f64)], name: &str) -> f64 {
        list.iter().filter(|(n, _)| n == name).map(|(_, a)| a).sum()
    }

    /// Whether the stock already covers the whole cost.
    pub fn ready(&self) -> bool {
        self.fixed_pace.is_none()
            && self.cost.iter().all(|(name, amount)| Self::amount(&self.stock, name) >= *amount)
    }
}

/// Seconds per unit of pace: a pace of 1 is one level-up per day. Keeps the pace variable near 1
/// rather than near 1e-6, where a solver's absolute tolerances would swamp it.
pub const PACE_UNIT: f64 = 86_400.0;

/// The weight of coins per second in the level-up stock solve, whose goal is extra level-up items:
/// enough to sell what would otherwise be left over, nowhere near enough to trade an item for.
const STOCK_UP_COIN_WEIGHT: f64 = 1e-6;

/// The highest pace the model allows (a level-up every second), so a level-up the stock already
/// covers doesn't leave the model unbounded.
const MAX_PACE: f64 = PACE_UNIT;

/// Every byproduct any recipe makes (e.g. `"Wood Blocks"`, `"Mineral Sand"`), sorted.
pub fn byproducts(items: &[ProductionItem]) -> Vec<String> {
    let mut names: Vec<String> = items.iter().filter_map(|i| i.byproduct.as_ref().map(|(r, _)| r.clone())).collect();
    names.sort_unstable();
    names.dedup();
    names
}

pub fn is_upgrade_material(recipe: &ProductionItem) -> bool {
    recipe.sell_currency == "none"
}

/// One recipe occupies its own physical building, including upgrade-material chains.
/// Retain the shared-unit machinery for compatibility, but do not enable automatic recipe changes.
pub fn takes_turns(recipe: &ProductionItem) -> bool {
    const SHARE_RECIPE_BUILDINGS: bool = false;
    SHARE_RECIPE_BUILDINGS && is_upgrade_material(recipe)
}

fn processes_upgrade_materials(recipe: &ProductionItem) -> bool {
    is_upgrade_material(recipe) && matches!(recipe.facility.as_str(), "Woodworking Bench" | "Chimney Kiln")
}

/// The item a recipe makes: a quick variant makes the regular item, and an uncovered crop (see
/// [`crate::models::add_uncovered_variants`]) makes the same crop, just slower.
pub(crate) fn made_item<'a>(name: &'a str, all: &HashMap<&str, &ProductionItem>) -> &'a str {
    let name = crate::models::base_item_name(name);
    match name.strip_prefix("quick_") {
        Some(base) if all.contains_key(base) => base,
        _ => name,
    }
}

/// What a model variable stands for.
enum VarKind<'a> {
    Rate(&'a ProductionItem),
    Units(&'a ProductionItem),
    /// Shared whole-building reservation across crew variants under `relax_crew_units`.
    PooledUnits(&'a ProductionItem),
    Sold(&'a str),
    Pace,
    MaterialPace,
    CropVariety,
    LowerLevelPlots,
    UnavailableCrop,
    PoweredUnits,
    PowerGenerators,
    /// Auxiliary variable, including scope-local availability and site reservations.
    Extra,
    /// Made beyond what the level-up needs, of one of its costs.
    ExtraStock,
    Environment { building: &'a str, mode: &'a str, types: Vec<&'a str>, option: CoverageOption },
    /// Convex-hull aggregate over single-building coverage options for one `(building, mode)`.
    /// Reconstructed into exact `CoverageOption`s in `plan_from_values` (falling back if unpackable).
    EnvironmentRelaxed { building: &'a str, mode: &'a str, types: Vec<&'a str> },
    /// Continuous coverage allocation for one footprint inside an `EnvironmentRelaxed` group.
    EnvironmentAlloc { building: &'a str, mode: &'a str, facility: &'a str },
    /// Two buildings placed to overlap, covering three zones at once.
    EnvironmentPair {
        buildings: (&'a str, &'a str),
        modes: (&'a str, &'a str),
        types: Vec<&'a str>,
        option: PairOption,
    },
    /// Relaxed aggregate over all overlapping-pair options for a building/mode pair.
    /// Reconstructed into exact `PairOption`s in `plan_from_values` (falling back if unpackable).
    EnvironmentPairRelaxed {
        buildings: (&'a str, &'a str),
        modes: (&'a str, &'a str),
        types: Vec<&'a str>,
    },
    /// Continuous coverage allocation for one `(zone, footprint)` inside an `EnvironmentPairRelaxed`.
    EnvironmentPairAlloc {
        buildings: (&'a str, &'a str),
        modes: (&'a str, &'a str),
        zone: Zone,
        facility: &'a str,
    },
    /// How much of a roster member's day goes to staffing environment buildings of one kind
    /// (see [`crate::models::Crew`]).
    Staff { building: String, member: usize },
    CropStaff { facility: Option<String>, ability: String, level: u32, member: usize },
    WorkPost { station: String, member: usize },
    WorkRoute { recipe: &'a ProductionItem, member: usize, crop: Option<(String, u32)>, mobile: bool, seconds: f64, travel: f64 },
    ActiveAniimo { member: usize },
    HaulingStaff { recipe: &'a ProductionItem, member: usize, seconds: f64 },
    HaulingLevel { recipe: &'a ProductionItem, level: u32, seconds: f64 },
    HaulingCommonLevel { level: u32 },
    HaulingPoolMember { level: u32, member: usize },
    FixedSite { recipe: &'a ProductionItem, group: usize },
    FixedTurnUnits { group: usize, electric: bool },
    ContinuousSite { key: String, recipe: &'a ProductionItem },
}

/// One linear constraint: `(variable, coefficient)` terms, comparison, right-hand side.
#[path = "always_running.rs"]
mod always_running;

type Constraint = (Vec<(usize, f64)>, ComparisonOp, f64);

struct DispatchedWorkRoute<'a> {
    recipe: &'a ProductionItem,
    rate: usize,
    member: usize,
    crop: Option<(String, u32)>,
    share: f64,
    seconds: f64,
    travel: f64,
}

struct DispatchedHauling<'a> {
    recipe: &'a ProductionItem,
    rate: usize,
    member: usize,
    share: f64,
    seconds: f64,
}

/// The mixed-integer program, kept independent of any one `microlp` solve so every node of the
/// search can rebuild its relaxation with its own bounds.
struct Model<'a> {
    objective: Vec<f64>,
    /// Actual production or upgrade progress before staffing preferences are applied.
    primary_objective: Vec<(usize, f64)>,
    /// Currency per second per unit of each variable, whatever the objective is.
    earnings: Vec<f64>,
    bounds: Vec<(f64, f64)>,
    integer: Vec<bool>,
    /// Branching order for whole-unit variables, lowest first: environment buildings, then
    /// gatherers, then processors.
    priority: Vec<u8>,
    kinds: Vec<VarKind<'a>>,
    constraints: Vec<Constraint>,
    /// (Sale column, balance row) for realizing sales in a previously saved solution.
    sale_balances: Vec<(usize, usize)>,
    staffing_pools: Vec<StaffingPool>,
    /// `(variable, weight)` for the tie-break in the objective (see [`BUILDING_TIE_BREAK`]),
    /// so a solve's objective can be given back without it.
    tiebreak: Vec<(usize, f64)>,
    dispatched_work_routes: Vec<DispatchedWorkRoute<'a>>,
    dispatched_hauling: Vec<DispatchedHauling<'a>>,
    pooled_hauling_common: Vec<(&'a ProductionItem, usize, f64)>,
    pooled_hauling_direct: Vec<(&'a ProductionItem, usize, u32, f64)>,
}

/// What each environment building a plan sets up costs in the objective: far too little to give
/// up anything real for (0.036 coins an hour), but enough that of plans that are otherwise equal,
/// the one with the fewest buildings wins. Each building in use needs an Aniimo, and otherwise
/// the solver is free to spread three plots over two Heat Furnaces that one would cover.
const BUILDING_TIE_BREAK: f64 = 1e-5;
const LOWER_LEVEL_PLOT_TIE_BREAK: f64 = 1e-6;

impl<'a> Model<'a> {
    fn finish_objective(mut self) -> Self {
        self.primary_objective = self.objective.iter().copied().enumerate()
            .filter(|(_, coefficient)| *coefficient != 0.0).collect();
        let mut merged = BTreeMap::<usize, f64>::new();
        for &(v, weight) in &self.tiebreak {
            *merged.entry(v).or_default() += weight;
        }
        self.tiebreak = merged.into_iter().filter(|&(_, w)| w != 0.0).collect();
        for &(v, weight) in &self.tiebreak {
            self.objective[v] -= weight;
        }
        self
    }

    fn add(&mut self, objective: f64, bounds: (f64, f64), integer: bool, kind: VarKind<'a>) -> usize {
        self.objective.push(objective);
        self.bounds.push(bounds);
        self.integer.push(integer);
        self.priority.push(match &kind {
            VarKind::Environment { .. }
            | VarKind::EnvironmentRelaxed { .. }
            | VarKind::EnvironmentPair { .. }
            | VarKind::EnvironmentPairRelaxed { .. } => 0,
            VarKind::Units(recipe) if recipe.raw_materials.is_none() => 1,
            _ => 2,
        });
        self.kinds.push(kind);
        self.objective.len() - 1
    }

    fn constrain(&mut self, terms: Vec<(usize, f64)>, op: ComparisonOp, rhs: f64) {
        // One term per variable: `microlp` rejects a constraint naming the same variable twice
        // (a recipe that uses an item twice, or makes and uses the same item).
        let mut merged: BTreeMap<usize, f64> = BTreeMap::new();
        for (v, c) in terms {
            *merged.entry(v).or_default() += c;
        }
        self.constraints.push((merged.into_iter().filter(|&(_, c)| c != 0.0).collect(), op, rhs));
    }

    /// Sell everything left by today's recipes and reservations, even when the current
    /// objective values another priority. Existing surplus inventory is available to use,
    /// but the shift need not sell it to account for today's output.
    fn item_balance(&mut self, mut terms: Vec<(usize, f64)>, income: f64, no_sell_stock: bool) {
        let Some(&(sold, _)) = terms.iter().find(|&&(v, _)| matches!(self.kinds[v], VarKind::Sold(_))) else {
            self.constrain(terms, ComparisonOp::Ge, -income);
            return;
        };
        if no_sell_stock && terms.iter().any(|&(v, c)| matches!(self.kinds[v], VarKind::Pace) && c > 0.0) {
            let sell_cap: Vec<_> = terms.iter().copied()
                .filter(|&(v, c)| matches!(self.kinds[v], VarKind::Sold(_)) || (matches!(self.kinds[v], VarKind::Rate(_)) && c > 0.0))
                .collect();
            self.constrain(sell_cap, ComparisonOp::Ge, -income);
        }
        let mut op = ComparisonOp::Eq;
        if let Some(stock) = terms.iter().position(|&(v, c)| matches!(self.kinds[v], VarKind::Pace) && c > 0.0) {
            self.constrain(terms.clone(), ComparisonOp::Ge, -income);
            terms.swap_remove(stock);
            op = ComparisonOp::Le;
        }
        self.sale_balances.push((sold, self.constraints.len()));
        self.constrain(terms, op, -income);
    }

    /// Solves the relaxation with `bounds`: its objective and variable values, or `None` if
    /// infeasible.
    fn relax(&self, bounds: &[(f64, f64)]) -> Option<(f64, Vec<f64>)> {
        let mut problem = Problem::new(OptimizationDirection::Maximize);
        let vars: Vec<microlp::Variable> =
            self.objective.iter().zip(bounds).map(|(&c, &b)| problem.add_var(c, b)).collect();
        for (terms, op, rhs) in &self.constraints {
            let expr: Vec<(microlp::Variable, f64)> = terms.iter().map(|&(v, c)| (vars[v], c)).collect();
            problem.add_constraint(&expr, *op, *rhs);
        }
        let solution = problem.solve().ok()?;
        Some((solution.objective(), vars.iter().map(|v| solution[*v]).collect()))
    }
}

/// The daily season currency budget, if set, and each season crop's seed cost per batch against
/// its rate in `rates` (see [`crate::models::SeasonTerms::currency_per_day`]).
fn season_budget<T: Copy>(rates: &[(&ProductionItem, T)]) -> Option<(f64, Vec<(T, f64)>)> {
    let mut budget = None;
    let mut spent = Vec::new();
    for &(recipe, rate) in rates {
        let Some(terms) = recipe.season.filter(|s| s.seed_cost > 0.0) else { continue };
        if let Some(limit) = terms.currency_per_day {
            budget = Some(limit);
            spent.push((rate, terms.seed_cost));
        }
    }
    budget.map(|b| (b, spent))
}

fn is_season_crop(recipe: &ProductionItem, crop: &str) -> bool {
    recipe.season.is_some()
        && matches!(recipe.facility.as_str(), "Farmland" | "Woodland")
        && crate::models::base_item_name(&recipe.name) == crop
}

fn crop_work<'a, T: Copy>(
    rates: &[(&ProductionItem, T)],
    steps: &'a crate::models::GrowerSteps,
    crew: &crate::models::Crew,
) -> BTreeMap<(&'a str, u32), Vec<(T, f64)>> {
    let mut work = BTreeMap::<_, Vec<_>>::new();
    for &(recipe, rate) in rates {
        let waters = (0..crew.members.len())
            .any(|m| crew.can_work_crop_step(m, &recipe.facility, true, "Water", 1));
        for job in steps.get(&recipe.name) {
            if job.step == "Watering" && !waters {
                continue;
            }
            let time = crate::models::Worker::new(job.min_level, false).seconds_for(job.workload, job.min_level, true);
            work.entry((job.ability.as_str(), job.min_level)).or_default().push((rate, time));
        }
    }
    work
}

fn crop_work_locked<'a, T: Copy>(
    rates: &[(&'a ProductionItem, T)],
    steps: &'a crate::models::GrowerSteps,
    crew: &crate::models::Crew,
) -> BTreeMap<(&'a str, bool, &'a str, u32), Vec<(T, f64)>> {
    let mut work = BTreeMap::<_, Vec<_>>::new();
    for &(recipe, rate) in rates {
        let waters = (0..crew.members.len())
            .any(|m| crew.can_work_crop_step(m, &recipe.facility, true, "Water", 1));
        for job in steps.get(&recipe.name) {
            let is_watering = job.step == "Watering";
            if is_watering && !waters {
                continue;
            }
            let time = crate::models::Worker::new(job.min_level, false).seconds_for(job.workload, job.min_level, true);
            work.entry((recipe.facility.as_str(), is_watering, job.ability.as_str(), job.min_level))
                .or_default()
                .push((rate, time));
        }
    }
    work
}

pub(crate) fn work_station(recipe: &ProductionItem) -> String {
    if takes_turns(recipe) { format!("facility:{}", recipe.facility) } else { format!("recipe:{}", recipe.name) }
}

fn work_spec(recipe: &ProductionItem, crop: Option<&(String, u32)>, member: usize,
    counts: &FacilityCounts) -> Option<(f64, u32)> {
    let crew = counts.crew()?;
    match crop {
        None if recipe.crew == Some(member) && !crew.residents.contains(&recipe.facility) => Some((recipe.production_time, 1)),
        Some((ability, level)) => {
            let jobs: Vec<_> = counts.grower_steps()?.get(&recipe.name).iter()
                .filter(|j| j.ability == *ability && j.min_level == *level).collect();
            if jobs.is_empty() { return None; }
            if !jobs.iter().all(|j| crew.can_work_crop_step(member, &recipe.facility, j.step == "Watering", ability, *level)) {
                return None;
            }
            let worker = crate::models::Worker::new(crew.members[member].level(ability), false);
            Some((jobs.iter().map(|j| worker.seconds_for(j.workload, *level, true)).sum(), jobs.len() as u32))
        }
        _ => None,
    }
}

fn work_groups(recipe: &ProductionItem, counts: &FacilityCounts) -> Vec<Option<(String, u32)>> {
    let Some(crew) = counts.crew() else { return Vec::new() };
    if recipe.crew.is_some() {
        return if crew.residents.contains(&recipe.facility) { Vec::new() } else { vec![None] };
    }
    let Some(steps) = counts.grower_steps() else { return Vec::new() };
    let waters = (0..crew.members.len())
        .any(|m| crew.can_work_crop_step(m, &recipe.facility, true, "Water", 1));
    steps.get(&recipe.name).iter()
        .filter(|j| j.step != "Watering" || waters)
        .map(|j| Some((j.ability.clone(), j.min_level))).collect::<std::collections::BTreeSet<_>>().into_iter().collect()
}

// Each worker can have one workplace with local visits. Other visits pay walking time.
// Both kinds of work use their actual duration and share the worker's day.
fn add_movement_work<'a>(model: &mut Model<'a>, rates: &[(&'a ProductionItem, usize)],
    units: &[(&'a ProductionItem, usize)], counts: &FacilityCounts, busy: &mut [Vec<(usize, f64)>],
    anchored: &mut [Vec<(usize, f64)>]) {
    let crew = counts.crew().unwrap();
    let mut posts = BTreeMap::<(String, usize), usize>::new();
    let mut local_work = BTreeMap::<usize, Vec<(usize, f64)>>::new();
    let mut turn_posts = BTreeMap::<String, Vec<(usize, f64)>>::new();
    for (&(recipe, rate), &(_, unit)) in rates.iter().zip(units) {
        for crop in work_groups(recipe, counts) {
            let ability = crop.as_ref().map_or("Production", |(ability, _)| ability.as_str());
            let policy = counts.dispatch(recipe, ability);
            if let Some(policy) = policy.filter(|_| counts.compact_dispatch()) {
                let mut assigned = Vec::new();
                let mut total_share = 0.0;
                for member in 0..crew.members.len() {
                    let Some((seconds, visits)) = work_spec(recipe, crop.as_ref(), member, counts) else { continue };
                    let Some(entry) = policy.iter().find(|entry| entry.member == member) else { continue };
                    let share = if crop.is_some() { entry.share } else { 1.0 };
                    if crop.is_some() { total_share += entry.share; }
                    if share <= 0.0 { continue; }
                    let travel = entry.travel_seconds * visits as f64;
                    assigned.push((member, share, seconds, travel));
                }
                let feasible = if crop.is_some() {
                    !assigned.is_empty() && (total_share - 1.0).abs() <= 1e-6
                } else {
                    !assigned.is_empty()
                };
                if !feasible {
                    model.constrain(vec![(rate, 1.0)], ComparisonOp::Eq, 0.0);
                } else {
                    for (member, share, seconds, travel) in assigned {
                        let time = share * (seconds + travel);
                        busy[member].push((rate, time));
                        model.tiebreak.push((rate, 1e-8 * time));
                        model.dispatched_work_routes.push(DispatchedWorkRoute {
                            recipe, rate, member, crop: crop.clone(), share, seconds, travel,
                        });
                    }
                }
                continue;
            }
            let mut demand = vec![(rate, -1.0)];
            let mut projected = false;
            for member in 0..crew.members.len() {
                let Some((seconds, visits)) = work_spec(recipe, crop.as_ref(), member, counts) else { continue };
                if let Some(policy) = policy {
                    let Some(entry) = policy.iter().find(|entry| entry.member == member) else { continue };
                    let travel = entry.travel_seconds * visits as f64;
                    let allocation = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::WorkRoute {
                        recipe, member, crop: crop.clone(), mobile: true, seconds, travel });
                    demand.push((allocation, 1.0));
                    busy[member].push((allocation, seconds + travel));
                    // For a sole recipient the batch balance below already fixes its share.
                    if crop.is_some() && !(counts.recipe_switching_relaxation() && policy.len() == 1 && entry.share == 1.0) {
                        model.constrain(vec![(allocation, 1.0), (rate, -entry.share)], ComparisonOp::Eq, 0.0);
                    }
                    continue;
                }
                let mobile_travel = counts.member_movement_seconds(member) * visits as f64;
                // Under always_running, skip dedicated WorkPost integers when mobile work is
                // strictly dominated (zero travel, or a crop where one mobile visit + work uses
                // less than a full plot cycle so anchoring a whole Aniimo per plot can never win).
                if counts.always_running()
                    && (mobile_travel <= 0.0 || (crop.is_some() && seconds + mobile_travel < recipe.production_time))
                {
                    let allocation = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::WorkRoute {
                        recipe, member, crop: crop.clone(), mobile: true, seconds, travel: mobile_travel });
                    demand.push((allocation, 1.0));
                    busy[member].push((allocation, seconds + mobile_travel));
                    continue;
                }
                if counts.relax_work_posts()
                    && crop.is_none()
                    && !takes_turns(recipe)
                    && !counts.takes_turns(recipe)
                    && seconds > 0.0
                {
                    // Exact Fourier-Motzkin projection for single-member by_worker recipes:
                    // post = local * seconds, mobile = rate - local >= 0, and local * seconds <= rate * production_time <= unit.
                    let ub = (counts.get_count(&recipe.facility).min(crew.members[member].count) as f64) / seconds;
                    let local = model.add(0.0, (0.0, ub), false, VarKind::Extra);
                    model.constrain(vec![(local, 1.0), (rate, -1.0)], ComparisonOp::Le, 0.0);
                    anchored[member].push((local, seconds));
                    busy[member].push((rate, seconds + mobile_travel));
                    busy[member].push((local, -mobile_travel));
                    model.tiebreak.push((local, 1e-9 * seconds));
                    model.tiebreak.push((rate, 1e-8 * (seconds + mobile_travel)));
                    model.tiebreak.push((local, -1e-8 * mobile_travel));
                    projected = true;
                    continue;
                }
                let key = (work_station(recipe), member);
                let post = *posts.entry(key.clone()).or_insert_with(|| {
                    let post = model.add(0.0, (0.0, counts.get_count(&recipe.facility).min(crew.members[member].count) as f64),
                        !counts.relax_work_posts(),
                        VarKind::WorkPost { station: key.0.clone(), member });
                    anchored[member].push((post, 1.0));
                    if counts.takes_turns(recipe) { turn_posts.entry(recipe.facility.clone()).or_default().push((post, 1.0)); }
                    else { model.constrain(vec![(post, 1.0), (unit, -1.0)], ComparisonOp::Le, 0.0); }
                    post
                });
                for mobile in [false, true] {
                    let travel = if mobile { mobile_travel } else { 0.0 };
                    let allocation = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::WorkRoute {
                        recipe, member, crop: crop.clone(), mobile, seconds, travel });
                    demand.push((allocation, 1.0));
                    busy[member].push((allocation, seconds + travel));
                    if !mobile {
                        local_work.entry(post).or_default().push((allocation, seconds));
                        if crop.is_some() {
                            model.constrain(vec![(allocation, recipe.production_time), (post, -1.0)], ComparisonOp::Le, 0.0);
                        }
                    }
                }
            }
            if !projected {
                model.constrain(demand, ComparisonOp::Eq, 0.0);
            }
        }
    }
    for (post, mut terms) in local_work { terms.push((post, -1.0)); model.constrain(terms, ComparisonOp::Le, 0.0); }
    for (facility, terms) in turn_posts { model.constrain(terms, ComparisonOp::Le, counts.get_count(&facility) as f64); }
    for &post in posts.values() {
        model.tiebreak.push((post, 1e-9));
    }
    for terms in busy.iter() { for &(v, time) in terms {
        if matches!(model.kinds[v], VarKind::WorkRoute { .. }) {
            let weight = 1e-8 * time;
            model.tiebreak.push((v, weight));
        }
    } }
}

fn check_movement(plan: &ExactPlan, all: &HashMap<&str, &ProductionItem>, counts: &FacilityCounts,
    busy: &mut [f64], anchored: &mut [f64]) -> Result<(), String> {
    const EPS: f64 = 1e-5;
    let mut posts = BTreeMap::<(&str, usize), f64>::new();
    for (station, member, count) in &plan.work_posts {
        if *member >= busy.len() || !count.is_finite() || *count < 0.0 || (count - count.round()).abs() > EPS {
            return Err("invalid dedicated worker count".into());
        }
        *posts.entry((station.as_str(), *member)).or_default() += count;
        anchored[*member] += count;
    }
    let mut covered = BTreeMap::<(&str, Option<(String, u32)>), f64>::new();
    let mut dispatched = BTreeMap::<(&str, Option<(String, u32)>, usize), f64>::new();
    let mut local_used = BTreeMap::<(String, usize), f64>::new();
    let mut local_groups = BTreeMap::<(String, usize, Option<(String, u32)>), f64>::new();
    for route in &plan.work_routes {
        let recipe = all.get(route.recipe.as_str()).ok_or("unknown workplace recipe")?;
        let (seconds, visits) = work_spec(recipe, route.crop.as_ref(), route.member, counts).ok_or("invalid workplace assignment")?;
        if !work_groups(recipe, counts).contains(&route.crop) || !route.rate.is_finite() || route.rate < 0.0 {
            return Err("invalid workplace rate".into());
        }
        *covered.entry((&route.recipe, route.crop.clone())).or_default() += route.rate;
        let ability = route.crop.as_ref().map_or("Production", |(ability, _)| ability.as_str());
        if let Some(policy) = counts.dispatch(recipe, ability) {
            if !route.mobile || !policy.iter().any(|entry| entry.member == route.member) {
                return Err("dispatch policy bypassed by workplace assignment".into());
            }
            *dispatched.entry((&route.recipe, route.crop.clone(), route.member)).or_default() += route.rate;
        }
        let travel = if route.mobile { visits as f64 * counts.request_travel(recipe, ability, route.member) } else { 0.0 };
        busy[route.member] += route.rate * (seconds + travel);
        if !route.mobile {
            *local_used.entry((work_station(recipe), route.member)).or_default() += route.rate * seconds;
            *local_groups.entry((work_station(recipe), route.member, route.crop.clone())).or_default() += route.rate;
        }
    }
    for (name, rate) in &plan.recipe_rates {
        for group in work_groups(all[name.as_str()], counts) {
            if let Some((ability, _)) = &group {
                if let Some(policy) = counts.dispatch(all[name.as_str()], ability) {
                    for entry in policy {
                        let assigned = dispatched.get(&(name.as_str(), group.clone(), entry.member)).copied().unwrap_or(0.0);
                        if (assigned - rate * entry.share).abs() > EPS { return Err("crop dispatch share mismatch".into()); }
                    }
                }
            }
            if (covered.get(&(name.as_str(), group)).copied().unwrap_or(0.0) - rate).abs() > EPS {
                return Err(format!("unassigned production or crop visits for {name}"));
            }
        }
    }
    for ((name, _), rate) in &covered {
        if !plan.recipe_rates.contains_key(*name) && *rate > EPS { return Err("visits assigned to an idle recipe".into()); }
    }
    let mut turn_posts = BTreeMap::<&str, f64>::new();
    for ((station, member), count) in &posts {
        if station.starts_with("facility:") {
            let facility = station.trim_start_matches("facility:");
            *turn_posts.entry(facility).or_default() += count;
        } else {
            let name = station.strip_prefix("recipe:").ok_or("invalid workplace")?;
            if !all.contains_key(name) || *count > plan.units.get(name).copied().unwrap_or(0) as f64 + EPS {
                return Err("dedicated workers exceed physical workplaces".into());
            }
        }
        if local_used.get(&(station.to_string(), *member)).copied().unwrap_or(0.0) > count + EPS {
            return Err("dedicated worker is overloaded".into());
        }
    }
    for ((station, member), work) in &local_used {
        if *work > posts.get(&(station.as_str(), *member)).copied().unwrap_or(0.0) + EPS {
            return Err("local work has no dedicated worker".into());
        }
    }
    for ((station, member, group), rate) in local_groups {
        if group.is_some() {
            let recipe = all[station.trim_start_matches("recipe:")];
            if rate * recipe.production_time > posts.get(&(station.as_str(), member)).copied().unwrap_or(0.0) + EPS {
                return Err("dedicated crop worker visits multiple plots".into());
            }
        }
    }
    for (facility, count) in turn_posts {
        if count > counts.get_count(facility) as f64 + EPS { return Err("too many dedicated turn-facility workers".into()); }
    }
    Ok(())
}

/// Builds the model for `items` (production times already set for the Aniimo working them).
fn fixed_site_accepts(recipe: &ProductionItem, all: &HashMap<&str, &ProductionItem>,
    group: &crate::models::FixedSiteGroup) -> bool {
    if recipe.facility != group.facility || recipe.facility_level > group.level {
        return false;
    }
    if electric_level(&recipe.name).is_some_and(|level| !group.powered || group.level != level) {
        return false;
    }
    match recipe.environment.as_deref() {
        Some("Adequate") => group.lit,
        Some(mode) => group.temperature.as_deref() == Some(mode),
        None if recipe.name.contains(crate::models::UNCOVERED_SUFFIX) =>
            all.get(crate::models::base_item_name(&recipe.name)).is_some_and(|base| {
                // The uncovered rates in the catalog are measured at neutral temperature.
                base.environment.is_some() && group.temperature.is_none()
            }),
        None => true,
    }
}

fn add_fixed_sites<'a>(model: &mut Model<'a>, all: &HashMap<&str, &ProductionItem>,
    rates: &[(&'a ProductionItem, usize)], units: &[(&'a ProductionItem, usize)],
    groups: &[crate::models::FixedSiteGroup], counts: &FacilityCounts) {
    let mut dedicated = vec![Vec::new(); groups.len()];
    let mut turns = BTreeMap::<(usize, bool), Vec<(usize, f64)>>::new();
    let mut dispatch = BTreeMap::<(usize, String), Vec<(usize, f64)>>::new();
    for (&(recipe, rate), &(_, unit)) in rates.iter().zip(units) {
        let shares = counts.takes_turns(recipe) || counts.dispatch_production(recipe);
        let mut assigned = vec![(unit, -1.0)];
        if shares {
            model.constrain(vec![(rate, recipe.production_time), (unit, -1.0)], ComparisonOp::Eq, 0.0);
        }
        for (group, site) in groups.iter().enumerate().filter(|(_, site)| fixed_site_accepts(recipe, all, site)) {
            let place = model.add(0.0, (0.0, site.count as f64), !shares, VarKind::FixedSite { recipe, group });
            assigned.push((place, 1.0));
            if counts.dispatch_production(recipe) {
                dispatch.entry((group, crate::models::base_item_name(&recipe.name).into())).or_default().push((place, 1.0));
            } else if shares {
                turns.entry((group, electric_level(&recipe.name).is_some())).or_default().push((place, 1.0));
            } else {
                dedicated[group].push((place, 1.0));
            }
        }
        model.constrain(assigned, ComparisonOp::Eq, 0.0);
    }
    for ((group, electric), mut terms) in turns {
        let reserved = model.add(0.0, (0.0, groups[group].count as f64), true, VarKind::FixedTurnUnits { group, electric });
        terms.push((reserved, -1.0));
        model.constrain(terms, ComparisonOp::Le, 0.0);
        dedicated[group].push((reserved, 1.0));
    }
    for ((group, _), mut terms) in dispatch {
        let reserved = model.add(0.0, (0.0, groups[group].count as f64), true, VarKind::Extra);
        terms.push((reserved, -1.0));
        model.constrain(terms, ComparisonOp::Le, 0.0);
        dedicated[group].push((reserved, 1.0));
    }
    for (site, terms) in groups.iter().zip(dedicated).filter(|(_, terms)| !terms.is_empty()) {
        model.constrain(terms, ComparisonOp::Le, site.count as f64);
    }
}

struct StageModel<'a> {
    model: Model<'a>,
    item_balances: BTreeMap<String, (Vec<(usize, f64)>, Option<Vec<(usize, f64)>>)>,
    coin_terms: Vec<(usize, f64)>,
    quest_income: BTreeMap<String, f64>,
    expense_per_sec: f64,
}

fn build_model<'a>(
    items: &'a [ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
) -> Model<'a> {
    build_model_inner(items, currency, facility_counts, module_levels, goal, false).model
}

fn build_model_inner<'a>(
    items: &'a [ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
    coupled: bool,
) -> StageModel<'a> {
    let mut goal = goal;
    let mut material_work = None;
    let mut material_stock = None;
    let mut level_up_priority = None;
    loop {
        match goal {
            Goal::MaterialWork { base, minimum } => { material_work = Some(minimum); goal = *base; }
            Goal::UpgradeMaterials { base, level_up, minimum } => { material_stock = Some((level_up, minimum)); goal = *base; }
            Goal::LevelUpPriority { base, level_up, minimum } => { level_up_priority = Some((level_up, minimum)); goal = *base; }
            _ => break,
        }
    }
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let fixed = facility_counts.fixed_homeland();
    let eligible_raw: Vec<&ProductionItem> = items
        .iter()
        .filter(|item| {
            facility_counts.get_count(&item.facility) > 0
                && facility_counts.can_produce(&item.facility, item.facility_level)
                && item.module_requirement.as_ref().is_none_or(|(m, l)| module_levels.can_use(m, *l))
                && item.production_time > 0.0
                && fixed.is_none_or(|layout| layout.groups.iter().any(|site| fixed_site_accepts(item, &all, site)))
        })
        .collect();
    let crop_variety_goal = matches!(goal, Goal::CropVariety { .. } | Goal::EarnWithCropVariety { .. });
    let eligible_recipes: Vec<&ProductionItem> = if crop_variety_goal {
        eligible_raw
    } else {
        eligible_raw.iter().copied().filter(|item| {
            // Slower perfumer variants only help when work-conservation (`always_running`)
            // forces a recipe to throttle; when `always_running` is disabled (or in a
            // production-only bound with `prune_slower_electric` for recipes outside scope),
            // the faster perfumer strictly dominates in both capacity and tie-break weight.
            if (!facility_counts.always_running()
                || (facility_counts.prune_slower_electric() && !facility_counts.checks_continuous_recipe(&item.name)))
                && crate::power::electric_level(&item.name).is_none()
                && item.crew.is_none()
            {
                if let Some((base, _)) = crate::models::perfumer_variant(&item.name) {
                    if eligible_raw.iter().any(|fast| {
                        fast.name == base
                            && !facility_counts.checks_continuous_recipe(&fast.name)
                            && fast.facility == item.facility
                            && fast.crew == item.crew
                            && fast.environment == item.environment
                            && fast.raw_materials == item.raw_materials
                            && fast.byproduct == item.byproduct
                            && fast.facility_level <= item.facility_level
                            && fast.module_requirement == item.module_requirement
                            && fast.sell_currency == item.sell_currency
                            && fast.sell_value >= item.sell_value - 1e-9
                            && fast.yield_amount >= item.yield_amount
                            && fast.cost.unwrap_or(0.0) <= item.cost.unwrap_or(0.0) + 1e-9
                            && fast.production_time < item.production_time - 1e-9
                            && facility_counts.includes_candidate_recipe(&fast.name)
                            && facility_counts.recipe_site_limit(fast) >= facility_counts.recipe_site_limit(item)
                    }) {
                        return false;
                    }
                }
            }
            // In Best mode (no crew limits) without `always_running` throttling on this
            // recipe, an electric variant that is no faster than the normal variant uses
            // extra power and a tighter facility-level tier for zero economic gain.
            if facility_counts.prune_slower_electric()
                && facility_counts.crew().is_none()
                && crate::power::electric_level(&item.name).is_some()
                && !(facility_counts.always_running() && facility_counts.checks_continuous_recipe(&item.name))
                && !facility_counts.takes_turns(item)
            {
                let base = crate::models::base_item_name(&item.name);
                if eligible_raw.iter().any(|fast| {
                    crate::power::electric_level(&fast.name).is_none()
                        && crate::models::base_item_name(&fast.name) == base
                        && !(facility_counts.always_running() && facility_counts.checks_continuous_recipe(&fast.name))
                        && fast.facility == item.facility
                        && fast.crew == item.crew
                        && fast.environment == item.environment
                        && fast.raw_materials == item.raw_materials
                        && fast.byproduct == item.byproduct
                        && fast.facility_level <= item.facility_level
                        && fast.module_requirement == item.module_requirement
                        && fast.sell_currency == item.sell_currency
                        && fast.sell_value >= item.sell_value - 1e-9
                        && fast.yield_amount >= item.yield_amount
                        && fast.cost.unwrap_or(0.0) <= item.cost.unwrap_or(0.0) + 1e-9
                        && fast.production_time <= item.production_time + 1e-9
                        && facility_counts.includes_candidate_recipe(&fast.name)
                        && facility_counts.recipe_site_limit(fast) >= facility_counts.recipe_site_limit(item)
                }) {
                    return false;
                }
            }
            if item.name.starts_with("quick_") || crate::power::electric_level(&item.name).is_some() {
                return true;
            }
            let base = crate::models::base_item_name(&item.name);
            let quick_name = format!("quick_{base}");
            !eligible_raw.iter().any(|q| {
                q.name.strip_prefix("quick_").is_some_and(|rest| crate::models::base_item_name(rest) == base || q.name == quick_name)
                    && q.facility == item.facility
                    && q.crew == item.crew
                    && q.environment == item.environment
                    && q.raw_materials == item.raw_materials
                    && q.byproduct == item.byproduct
                    && q.facility_level <= item.facility_level
                    && q.module_requirement == item.module_requirement
                    && q.sell_currency == item.sell_currency
                    && q.sell_value >= item.sell_value - 1e-9
                    && q.season.as_ref().map(|s| s.seed_cost.to_bits()) == item.season.as_ref().map(|s| s.seed_cost.to_bits())
                    && q.yield_amount >= item.yield_amount
                    && q.cost.unwrap_or(0.0) <= item.cost.unwrap_or(0.0) + 1e-9
                    && q.production_time < item.production_time - 1e-9
                    && facility_counts.includes_candidate_recipe(&q.name)
                    && facility_counts.recipe_site_limit(q) >= facility_counts.recipe_site_limit(item)
            })
        }).collect()
    };
    let mut model = Model {
        objective: Vec::new(),
        primary_objective: Vec::new(),
        earnings: Vec::new(),
        bounds: Vec::new(),
        integer: Vec::new(),
        priority: Vec::new(),
        kinds: Vec::new(),
        constraints: Vec::new(),
        sale_balances: Vec::new(),
        staffing_pools: Vec::new(),
        tiebreak: Vec::new(),
        dispatched_work_routes: Vec::new(),
        dispatched_hauling: Vec::new(),
        pooled_hauling_common: Vec::new(),
        pooled_hauling_direct: Vec::new(),
    };

    // Seeds are paid in coins, so they only come off a coin total.
    let seed_cost = |recipe: &ProductionItem| if currency == "coins" { recipe.cost.unwrap_or(0.0) } else { 0.0 };

    // Recipe rates and units.
    let mut rate_of: Vec<(&ProductionItem, usize)> = Vec::new();
    let mut units_of: Vec<(&ProductionItem, usize)> = Vec::new();
    let is_relaxed_crew_pool = |recipe: &ProductionItem| -> bool {
        facility_counts.relax_crew_units()
            && recipe.crew.is_some()
            && !facility_counts.takes_turns(recipe)
            && !facility_counts.dispatch_production(recipe)
            && !(facility_counts.always_running() && facility_counts.checks_continuous_recipe(&recipe.name))
            && !facility_counts.season_crop_minimums().contains_key(crate::models::base_item_name(&recipe.name))
    };
    for &recipe in eligible_recipes.iter().filter(|recipe| facility_counts.includes_candidate_recipe(&recipe.name)) {
        // Dispatch gives an unassigned processor zero batches. Its staffed
        // variant, deliveries and routes therefore cannot run on this map.
        if let (Some(member), Some(policy)) = (recipe.crew, facility_counts.dispatch(recipe, "Production")) {
            if (facility_counts.compact_dispatch() || facility_counts.recipe_switching_relaxation())
                && !policy.iter().any(|assignment| assignment.member == member && assignment.share > 0.0) {
                continue;
            }
        }
        let rate = model.add(-seed_cost(recipe), (0.0, f64::INFINITY), false, VarKind::Rate(recipe));
        let max = facility_counts.recipe_site_limit(recipe) as f64;
        let dispatched = facility_counts.dispatch_production(recipe);
        let crew_pooled = is_relaxed_crew_pool(recipe);
        let units = model.add(
            0.0,
            (0.0, max),
            !facility_counts.takes_turns(recipe) && !dispatched && !crew_pooled,
            VarKind::Units(recipe),
        );
        model.constrain(vec![(rate, recipe.production_time), (units, -1.0)],
            if dispatched || crew_pooled { ComparisonOp::Eq } else { ComparisonOp::Le }, 0.0);
        rate_of.push((recipe, rate));
        units_of.push((recipe, units));
    }
    if let Some(fixed) = fixed {
        add_fixed_sites(&mut model, &all, &rate_of, &units_of, &fixed.groups, facility_counts);
    }
    // One physical reservation for a recipe, shared by its dispatched worker
    // variants (or relaxed crew-unit pool). Different recipes retain separate
    // whole-building reservations.
    let mut physical_units = Vec::new();
    let mut dispatch_units = BTreeMap::<(&str, &str, Option<u32>, bool), Vec<(&ProductionItem, usize)>>::new();
    for &(recipe, unit) in &units_of {
        if facility_counts.dispatch_production(recipe) {
            dispatch_units.entry((&recipe.facility, crate::models::base_item_name(&recipe.name), None, true)).or_default().push((recipe, unit));
        } else if is_relaxed_crew_pool(recipe) {
            dispatch_units.entry((&recipe.facility, crate::models::base_item_name(&recipe.name), electric_level(&recipe.name), false)).or_default().push((recipe, unit));
        } else { physical_units.push((recipe, unit)); }
    }
    for (&(_, _, _, dispatched), variants) in &dispatch_units {
        let recipe = variants[0].0;
        let kind = if dispatched && facility_counts.always_running() {
            VarKind::ContinuousSite { key: format!("{}|{}", recipe.facility, crate::models::base_item_name(&recipe.name)), recipe }
        } else if !dispatched {
            VarKind::PooledUnits(recipe)
        } else { VarKind::Extra };
        let limit = if dispatched {
            facility_counts.recipe_site_limit(recipe)
        } else {
            variants.iter()
                .map(|&(r, _)| facility_counts.recipe_site_limit(r))
                .sum::<u32>()
                .min(facility_counts.get_count(&recipe.facility))
        };
        let reserved = model.add(0.0, (0.0, limit as f64), true, kind);
        let mut terms: Vec<_> = variants.iter().map(|(_, unit)| (*unit, 1.0)).collect();
        terms.push((reserved, -1.0));
        model.constrain(terms, ComparisonOp::Le, 0.0);
        physical_units.push((recipe, reserved));
    }
    // The season currency the player can spend on seeds a day.
    if let Some((budget, spent)) = season_budget(&rate_of) {
        model.constrain(spent.into_iter().map(|(v, cost)| (v, cost * PACE_UNIT)).collect(), ComparisonOp::Le, budget);
    }
    for (crop, &minimum) in facility_counts.season_crop_minimums() {
        let mut growing = Vec::new();
        for (&(recipe, rate), &(_, units)) in rate_of.iter().zip(&units_of) {
            if is_season_crop(recipe, crop) {
                // A tight seed budget can slow a crop down. Each assigned plot still has to
                // grow at least one batch a day, or one natural cycle if that takes longer.
                model.constrain(vec![(rate, recipe.production_time.max(PACE_UNIT)), (units, -1.0)], ComparisonOp::Ge, 0.0);
                growing.push((units, 1.0));
            }
        }
        if growing.is_empty() {
            let unavailable = model.add(0.0, (0.0, 0.0), false, VarKind::UnavailableCrop);
            growing.push((unavailable, 1.0));
        }
        model.constrain(growing, ComparisonOp::Ge, minimum as f64);
    }

    // Item balances: made >= used + sold.
    let mut balance: BTreeMap<&str, Vec<(usize, f64)>> = BTreeMap::new();
    let mut made_only: BTreeMap<&str, Vec<(usize, f64)>> = BTreeMap::new();
    for &(recipe, rate) in &rate_of {
        let out_item = made_item(&recipe.name, &all);
        balance.entry(out_item).or_default().push((rate, recipe.yield_amount as f64));
        if coupled {
            made_only.entry(out_item).or_default().push((rate, recipe.yield_amount as f64));
        }
        if let Some((resource, amount)) = &recipe.byproduct {
            if let Some(item) = byproduct_item(resource) {
                balance.entry(item).or_default().push((rate, *amount as f64));
                if coupled {
                    made_only.entry(item).or_default().push((rate, *amount as f64));
                }
            }
        }
        if let (Some(inputs), Some(amounts)) = (&recipe.raw_materials, &recipe.required_amount) {
            for (input, &amount) in inputs.iter().zip(amounts) {
                balance.entry(input.as_str()).or_default().push((rate, -(amount as f64)));
            }
        }
    }
    if coupled {
        for name in facility_counts.quest_income().keys() {
            balance.entry(name.as_str()).or_default();
        }
    }
    let production_balance = balance.clone();
    // A floor naming a currency ("aniimo_exp", "aniipods") keeps a plan making that much of it
    // while it earns `currency`; those items need sell variables too, worth nothing here. So does
    // the season's points a level-up plan makes the most of while coins pay for the level-up.
    let mut floor_currencies: Vec<&str> = goal.floors().iter().map(|(name, _)| name.as_str()).collect();
    if coupled || level_up_priority.is_some() || facility_counts.daily_coin_expense() > 0.0 {
        floor_currencies.push("coins");
    }
    if let Goal::MostWhileLevelingUp(_, _, target) = goal {
        floor_currencies.push(target);
    }
    let mut sold_of: Vec<(usize, &ProductionItem)> = Vec::new();
    let mut sold_var_for: BTreeMap<&str, usize> = BTreeMap::new();
    for (&item_name, terms) in &mut balance {
        if let Some(&item) = all.get(item_name) {
            if item.earns(currency) > 0.0 || floor_currencies.iter().any(|&c| item.earns(c) > 0.0) {
                let sold = model.add(item.earns(currency), (0.0, f64::INFINITY), false, VarKind::Sold(item.name.as_str()));
                sold_of.push((sold, item));
                sold_var_for.insert(item_name, sold);
                terms.push((sold, -1.0));
            }
        }
    }
    // Every variable added from here on earns nothing.
    model.earnings = model.objective.clone();
    // A level-up: stock and cost per unit of pace, in coins and in every item they name.
    let level_up = if coupled {
        None
    } else {
        match goal {
            Goal::LevelUp(level_up) => Some((level_up, 0.0)),
            // Slack of 0.01% (about 9 seconds a day): `pace` is another solve's maximum, and the pace
            // terms are small enough that a tighter floor sits inside the solver's tolerances.
            Goal::MostWhileLevelingUp(level_up, pace, _)
            | Goal::EarnWhileLevelingUp(level_up, pace, _)
            | Goal::StockUp(level_up, pace, ..) => Some((level_up, pace * (1.0 - 1e-4))),
            _ => level_up_priority.map(|(level_up, minimum)| (level_up, minimum.unwrap_or(0.0) * (1.0 - 1e-4))),
        }
    };
    let expense_per_sec = facility_counts.daily_coin_expense() / PACE_UNIT;
    let coin_terms = || -> Vec<(usize, f64)> {
        sold_of.iter()
            .filter_map(|&(v, item)| (item.earns("coins") > 0.0).then_some((v, item.earns("coins"))))
            .chain(rate_of.iter().filter_map(|&(recipe, v)| recipe.cost.filter(|&cost| cost > 0.0).map(|cost| (v, -cost))))
            .collect()
    };
    let coupled_coin_terms = if coupled { coin_terms() } else { Vec::new() };
    if let Some((level_up, min_pace)) = level_up {
        let pace_bounds = if let Some(fp) = level_up.fixed_pace {
            (fp, fp)
        } else {
            (min_pace.min(MAX_PACE), MAX_PACE)
        };
        let pace = model.add(0.0, pace_bounds, false, VarKind::Pace);
        let per_pace = |name: &str| (LevelUp::amount(&level_up.stock, name) - LevelUp::amount(&level_up.cost, name)) / PACE_UNIT;
        let coin_terms = coin_terms();
        let mut earned = coin_terms.clone();
        earned.push((pace, per_pace("coins")));
        model.constrain(earned, ComparisonOp::Ge, expense_per_sec);
        if let Goal::StockUp(_, _, coins, _) = goal {
            // Slack of 0.1%: `coins` is another solve's maximum, and a tighter floor can leave no
            // whole-unit plan the independent re-check accepts (seen at RV 9 and 14).
            model.constrain(coin_terms, ComparisonOp::Ge, coins - 1e-3 * coins.abs());
        }
        for (name, _) in level_up.cost.iter().chain(&level_up.stock).chain(&level_up.future_stock) {
            if name != "coins" {
                balance.entry(name.as_str()).or_default();
            }
        }
        for (&name, terms) in &mut balance {
            let net = per_pace(name);
            if net != 0.0 {
                terms.push((pace, net));
            }
        }
        match goal {
            Goal::LevelUp(_) => {
                model.objective.iter_mut().for_each(|c| *c = 0.0);
                model.objective[pace] = 1.0;
            }
            Goal::MostWhileLevelingUp(_, _, target) => {
                // Coins still have to cover the level-up (above); what's left goes to `target`.
                model.objective.iter_mut().for_each(|c| *c = 0.0);
                for &(sold, item) in &sold_of {
                    model.objective[sold] = item.earns(target);
                }
            }
            Goal::StockUp(..) => {
                // Coins only break ties, so anything spare (clay a Mine makes beyond what's used,
                // say) still sells instead of piling up; far too little to cost a level-up item.
                for (c, &earned) in model.objective.iter_mut().zip(&model.earnings) {
                    *c = earned * STOCK_UP_COIN_WEIGHT;
                }
                let mut seen_extra = std::collections::HashSet::new();
                for (name, need) in level_up.cost.iter().chain(&level_up.future_stock) {
                    if *need <= 0.0 || !seen_extra.insert(name.as_str()) {
                        continue;
                    }
                    if let Some(terms) = balance.get_mut(name.as_str()) {
                        // Per day, as a share of the cost: comparable across costs.
                        let extra = model.add(PACE_UNIT / need, (0.0, f64::INFINITY), false, VarKind::ExtraStock);
                        terms.push((extra, -1.0));
                    }
                }
            }
            _ => {}
        }
        if level_up_priority.is_some_and(|(_, minimum)| minimum.is_none()) {
            model.objective.fill(0.0);
            model.objective[pace] = 1.0;
        }
    } else if !coupled && expense_per_sec > 0.0 {
        model.constrain(coin_terms(), ComparisonOp::Ge, expense_per_sec);
    }
    let mut material_requirements = BTreeMap::new();
    if let Some((level_up, _)) = material_stock.filter(|_| !coupled && !matches!(goal, Goal::CropVariety { .. })) {
        for (name, need) in &level_up.cost {
            let remaining = need - LevelUp::amount(&level_up.stock, name);
            if name != currency && remaining > 0.0 {
                balance.entry(name.as_str()).or_default();
                let required = material_requirements.entry(name.as_str()).or_insert(0.0_f64);
                *required = required.max(remaining);
            }
        }
    }
    for name in facility_counts.quest_income().keys() {
        balance.entry(name.as_str()).or_default();
    }
    let no_sell_stock = level_up.is_some_and(|(lu, _)| lu.no_sell_stock);
    let mut material_balances = Vec::new();
    let mut coupled_item_balances = BTreeMap::new();
    if coupled {
        for (name, terms) in balance {
            let sell_cap = sold_var_for.get(name).map(|&sold| {
                let mut cap = made_only.remove(name).unwrap_or_default();
                cap.push((sold, -1.0));
                cap
            });
            coupled_item_balances.insert(name.to_string(), (terms, sell_cap));
        }
    } else {
        for (name, terms) in balance {
            let income = facility_counts.quest_income().get(name).copied().unwrap_or(0.0);
            if let Some(&remaining) = material_requirements.get(name) {
                // Defer this balance until the material pace column exists, so sales are
                // determined after reserving the upgrade's outstanding materials.
                material_balances.push((terms, remaining, income));
            } else {
                model.item_balance(terms, income, no_sell_stock);
            }
        }
    }

    // Owned units per facility, by level: a recipe needing level L can only use units at L or
    // above, and higher-level units can run lower-level recipes too.
    let mut by_facility: BTreeMap<&str, Vec<(u32, usize)>> = BTreeMap::new();
    let mut powered: BTreeMap<(&str, u32), Vec<(usize, bool)>> = BTreeMap::new();
    let mut generator_count = None;
    let mut roster_power_draw = None;
    for &(recipe, units) in &physical_units {
        if let Some(level) = electric_level(&recipe.name) {
            powered.entry((recipe.facility.as_str(), level)).or_default().push((units, facility_counts.takes_turns(recipe)));
            if facility_counts.takes_turns(recipe) {
                continue;
            }
        }
        by_facility.entry(recipe.facility.as_str()).or_default().push((recipe.facility_level, units));
    }
    if let Some(power) = facility_counts.power() {
        let mut draw = Vec::new();
        for ((facility, level), vars) in powered {
            let owned: u32 = facility_counts.tiers(facility).iter().filter(|(_, l)| *l == level).map(|(n, _)| n).sum();
            let mut exact_tier: Vec<_> = vars.iter().filter(|(_, turns)| !turns).map(|&(v, _)| (v, 1.0)).collect();
            let mut shared: Vec<_> = vars.iter().filter(|(_, turns)| *turns).map(|&(v, _)| (v, 1.0)).collect();
            if !shared.is_empty() {
                // An electric unit can take turns between electric formulas only.
                let reserved = model.add(0.0, (0.0, owned as f64), true, VarKind::PoweredUnits);
                shared.push((reserved, -1.0));
                model.constrain(shared, ComparisonOp::Le, 0.0);
                by_facility.entry(facility).or_default().push((level, reserved));
                exact_tier.push((reserved, 1.0));
            }
            let watts = watts_per_level(facility) as f64 * level as f64 * power.grid.percent as f64 / 100.0;
            draw.extend(exact_tier.iter().map(|&(v, _)| (v, watts)));
            model.constrain(exact_tier, ComparisonOp::Le, owned as f64);
        }
        if !draw.is_empty() {
            model.constrain(draw.clone(), ComparisonOp::Le, power.grid.watts as f64);
            let generators = model.add(0.0, (0.0, power.generator_limit() as f64), true, VarKind::PowerGenerators);
            if power.automatic.is_some() && facility_counts.crew().is_some() {
                roster_power_draw = Some(draw);
            } else {
                draw.push((generators, -power.max_generator_output()));
                model.constrain(draw, ComparisonOp::Le, 0.0);
            }
            generator_count = Some(generators);
        }
    }
    for (&facility, entries) in &by_facility {
        let mut levels: Vec<u32> = entries.iter().map(|(l, _)| *l).collect();
        levels.sort_unstable();
        levels.dedup();
        for level in levels {
            let terms: Vec<(usize, f64)> = entries.iter().filter(|(l, _)| *l >= level).map(|(_, v)| (*v, 1.0)).collect();
            model.constrain(terms, ComparisonOp::Le, facility_counts.capacity_at_level(facility, level) as f64);
        }
    }

    // Growing environments: plots of a crop needing environment E at facility F must be covered.
    // Facilities with the same square footprint (e.g. 5x5 Starfall Hammock and Tidewhisper
    // Sandcastle) are geometrically interchangeable inside a climate zone, so group demand and
    // coverage by `(footprint, environment)`.
    let footprint_key = |facility: &str| facility_footprint(facility).map(f64::to_bits);
    let mut needs_cover: BTreeMap<(u64, &str), Vec<usize>> = BTreeMap::new();
    for &(recipe, units) in &physical_units {
        if let Some(environment) = recipe.environment.as_deref() {
            if let Some(size_bits) = footprint_key(&recipe.facility) {
                needs_cover.entry((size_bits, environment)).or_default().push(units);
            }
        }
    }
    // Coverage geometry is catalogued by facility types. Removing a crop with
    // zero rate must not introduce an arrangement missing from the full model.
    let mut facility_demand_limit = BTreeMap::new();
    for recipe in &eligible_recipes {
        if let Some(environment) = recipe.environment.as_deref().filter(|_| footprint_key(&recipe.facility).is_some()) {
            let eligible = facility_counts.capacity_at_level(&recipe.facility, recipe.facility_level);
            let limit = facility_demand_limit.entry((recipe.facility.as_str(), environment)).or_insert(0);
            *limit = eligible.max(*limit);
        }
    }
    let mut demand_limit: BTreeMap<(u64, &str), u32> = BTreeMap::new();
    for (&(facility, environment), &limit) in &facility_demand_limit {
        let size_bits = footprint_key(facility).unwrap();
        let total = demand_limit.entry((size_bits, environment)).or_insert(0);
        *total = total.saturating_add(limit);
    }
    let mut cover_terms: BTreeMap<(u64, &str), Vec<(usize, f64)>> = BTreeMap::new();
    // Every building a variable uses, so no plan sets out more than are owned.
    let mut usage: BTreeMap<&str, Vec<(usize, f64)>> = BTreeMap::new();
    // A single selected physical layout can cover at most every eligible plot
    // owned. Fractional arrangements in the diagnostic relaxation may use a
    // fraction of a larger layout, so retain its original capacity there.
    let relaxed = coverage_relaxed();
    let keep_full_climate_catalogue = facility_counts.is_restricted_to_checked_recipes();
    let useful_limit = |facility: &str, mode: &str| {
        let Some(fp) = footprint_key(facility) else { return 0 };
        if !keep_full_climate_catalogue && !needs_cover.contains_key(&(fp, mode)) {
            return 0;
        }
        match demand_limit.get(&(fp, mode)) {
            Some(_) if relaxed => u32::MAX,
            Some(&limit) => limit,
            None => 0,
        }
    };
    // One representative facility per distinct footprint wanting a given mode, largest footprint
    // first (see `single_building_options`).
    let types_for = |modes: &[&str]| -> Vec<&str> {
        let mut by_size: BTreeMap<u64, &str> = BTreeMap::new();
        for &(facility, env) in facility_demand_limit.keys() {
            if !modes.contains(&env) {
                continue;
            }
            let size_bits = footprint_key(facility).unwrap();
            by_size.entry(size_bits).and_modify(|rep| {
                if facility < *rep {
                    *rep = facility;
                }
            }).or_insert(facility);
        }
        let mut types: Vec<&str> = by_size.into_values().collect();
        types.sort_by(|a, b| {
            let (fa, fb) = (facility_footprint(a).unwrap_or(0.0), facility_footprint(b).unwrap_or(0.0));
            fb.partial_cmp(&fa).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(b))
        });
        types
    };
    for &(building, modes) in ENVIRONMENT_BUILDINGS.iter().filter(|_| fixed.is_none()) {
        let owned = facility_counts.get_count(building);
        if owned == 0 {
            continue;
        }
        for &mode in modes {
            let types = types_for(&[mode]);
            if types.is_empty() {
                continue;
            }
            let limits: Vec<_> = types.iter().map(|&f| useful_limit(f,mode)).collect();
            if limits.iter().all(|&l| l == 0) {
                continue;
            }
            let options = useful_coverage(single_building_options(building_size(building), &types), |o| {
                o.counts.iter().zip(&limits).map(|(n,cap)| (*n).min(*cap)).collect()
            });
            if facility_counts.relax_env_coverage() && !coverage_relaxed() && options.len() > 1 && (types.len() == 2 || types.len() == 3) {
                let kind = VarKind::EnvironmentRelaxed { building, mode, types: types.clone() };
                let count = model.add(0.0, (0.0, owned as f64), true, kind);
                usage.entry(building).or_default().push((count, 1.0));
                let mut allocs = vec![None; types.len()];
                for (t, &facility) in types.iter().enumerate() {
                    let max_t = options.iter().map(|o| o.counts[t].min(limits[t])).max().unwrap_or(0);
                    if max_t == 0 { continue; }
                    let alloc = model.add(
                        0.0,
                        (0.0, max_t.saturating_mul(owned) as f64),
                        false,
                        VarKind::EnvironmentAlloc { building, mode, facility },
                    );
                    model.constrain(vec![(alloc, 1.0), (count, -(max_t as f64))], ComparisonOp::Le, 0.0);
                    cover_terms.entry((footprint_key(facility).unwrap(), mode)).or_default().push((alloc, 1.0));
                    allocs[t] = Some(alloc);
                }
                for (coeffs, rhs) in single_coverage_facets(&options, &limits) {
                    let mut terms: Vec<(usize, f64)> = allocs.iter().enumerate()
                        .filter_map(|(t, a)| a.filter(|_| coeffs[t] > 0.0).map(|v| (v, coeffs[t])))
                        .collect();
                    if terms.len() > 1 {
                        terms.push((count, -rhs));
                        model.constrain(terms, ComparisonOp::Le, 0.0);
                    }
                }
            } else {
                for option in options {
                    let counts = option.counts.clone();
                    let kind = VarKind::Environment { building, mode, types: types.clone(), option };
                    let count = model.add(0.0, (0.0, owned as f64), !coverage_relaxed(), kind);
                    usage.entry(building).or_default().push((count, 1.0));
                    for (t, &facility) in types.iter().enumerate() {
                        let covered = counts[t].min(limits[t]);
                        if covered > 0 {
                            cover_terms.entry((footprint_key(facility).unwrap(), mode)).or_default().push((count, covered as f64));
                        }
                    }
                }
            }
        }
    }
    // Two buildings placed to overlap: where both reach, their temperatures add, giving a third
    // zone. Only worth a variable when that zone is a mode some crop actually wants and neither
    // building already provides it on its own.
    for (i, &(first, first_modes)) in ENVIRONMENT_BUILDINGS.iter().enumerate().take(if OVERLAP_ZONES && fixed.is_none() { usize::MAX } else { 0 }) {
        for &(second, second_modes) in &ENVIRONMENT_BUILDINGS[i..] {
            let (owned_first, owned_second) = (facility_counts.get_count(first), facility_counts.get_count(second));
            let most = if first == second { owned_first / 2 } else { owned_first.min(owned_second) };
            if most == 0 {
                continue;
            }
            for &mode_a in first_modes {
                for &mode_b in second_modes {
                    let (Some(a), Some(b)) = (mode_temperature(mode_a), mode_temperature(mode_b)) else {
                        continue; // the Sunlamp's Adequate is off the temperature line
                    };
                    let Some(middle) = temperature_mode(a + b) else { continue };
                    // A pair earns its place only by covering three temperatures from two
                    // buildings. Set both the same and the outer zones agree, so the pair offers
                    // the same two modes two separate buildings do, over less ground; likewise
                    // when the shared zone reads as one of the buildings' own settings.
                    if mode_a == mode_b
                        || middle == mode_a
                        || middle == mode_b
                        || !(if keep_full_climate_catalogue {
                            demand_limit.keys().any(|(_, e)| *e == middle)
                        } else {
                            needs_cover.keys().any(|(_, e)| *e == middle)
                        })
                    {
                        continue;
                    }
                    let types = types_for(&[mode_a, mode_b, middle]);
                    if types.is_empty() {
                        continue;
                    }
                    let zones = [(Zone::First, mode_a), (Zone::Both, middle), (Zone::Second, mode_b)];
                    let limits: Vec<_> = zones.iter().flat_map(|&(_,mode)|
                        types.iter().map(move |&f| useful_limit(f,mode))).collect();
                    if limits.iter().all(|&l| l == 0) {
                        continue;
                    }
                    let options = useful_coverage(pair_options_over_offsets(PairSizes::of(first, second), &types), |o| {
                        o.counts.iter().flatten().zip(&limits).map(|(n,cap)| (*n).min(*cap)).collect()
                    });
                    if facility_counts.relax_pair_coverage() && options.len() > 1 {
                        let areas: Vec<f64> = types.iter().map(|&f| facility_footprint(f).unwrap_or(1.0)).collect();
                        let kind = VarKind::EnvironmentPairRelaxed { buildings: (first, second), modes: (mode_a, mode_b), types: types.clone() };
                        let pair = model.add(0.0, (0.0, most as f64), !coverage_relaxed(), kind);
                        usage.entry(first).or_default().push((pair, 1.0));
                        usage.entry(second).or_default().push((pair, 1.0));
                        let track_pair_alloc = facility_counts.relax_env_coverage();
                        let mut allocs = [vec![None; types.len()], vec![None; types.len()], vec![None; types.len()]];
                        for (zone, mode) in zones {
                            let z = zone as usize;
                            for (t, &facility) in types.iter().enumerate() {
                                let cap = limits[z * types.len() + t];
                                let max_zt = options.iter().map(|o| o.counts[z][t].min(cap)).max().unwrap_or(0);
                                if max_zt == 0 { continue; }
                                let alloc_kind = if track_pair_alloc {
                                    VarKind::EnvironmentPairAlloc { buildings: (first, second), modes: (mode_a, mode_b), zone, facility }
                                } else {
                                    VarKind::Extra
                                };
                                let alloc = model.add(0.0, (0.0, max_zt.saturating_mul(most) as f64), false, alloc_kind);
                                model.constrain(vec![(alloc, 1.0), (pair, -(max_zt as f64))], ComparisonOp::Le, 0.0);
                                cover_terms.entry((footprint_key(facility).unwrap(), mode)).or_default().push((alloc, 1.0));
                                allocs[z][t] = Some(alloc);
                            }
                        }
                        if track_pair_alloc {
                            let mut add_weighted_zone_cut = |weights: [f64; 3]| {
                                let mut terms: Vec<(usize, f64)> = Vec::new();
                                for z in 0..3 {
                                    if weights[z] <= 0.0 { continue; }
                                    for (t, a) in allocs[z].iter().enumerate() {
                                        if let Some(v) = *a {
                                            terms.push((v, weights[z] * areas[t]));
                                        }
                                    }
                                }
                                if terms.len() > 1 {
                                    let max_w = options.iter().map(|o| {
                                        (0..3).filter(|&z| weights[z] > 0.0).map(|z| {
                                            weights[z] * types.iter().enumerate().map(|(t, _)| {
                                                let cap = limits[z * types.len() + t];
                                                areas[t] * o.counts[z][t].min(cap) as f64
                                            }).sum::<f64>()
                                        }).sum::<f64>()
                                    }).fold(0.0_f64, f64::max);
                                    terms.push((pair, -max_w));
                                    model.constrain(terms, ComparisonOp::Le, 0.0);
                                }
                            };
                            for w in [
                                [1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0],
                                [1.0, 1.0, 0.0], [0.0, 1.0, 1.0], [1.0, 0.0, 1.0],
                                [1.0, 1.0, 1.0],
                            ] {
                                add_weighted_zone_cut(w);
                            }
                            for (t, _) in types.iter().enumerate() {
                                let mut terms: Vec<(usize, f64)> = (0..3)
                                    .filter_map(|z| allocs[z][t].map(|v| (v, 1.0)))
                                    .collect();
                                if terms.len() > 1 {
                                    let max_type = options.iter().map(|o| {
                                        (0..3).map(|z| o.counts[z][t].min(limits[z * types.len() + t])).sum::<u32>()
                                    }).max().unwrap_or(0);
                                    terms.push((pair, -(max_type as f64)));
                                    model.constrain(terms, ComparisonOp::Le, 0.0);
                                }
                            }
                        } else {
                            for (zone, _) in zones {
                                let z = zone as usize;
                                let mut terms: Vec<(usize, f64)> = allocs[z].iter().enumerate()
                                    .filter_map(|(t, a)| a.map(|v| (v, areas[t]))).collect();
                                if terms.len() > 1 {
                                    let max_zone_area = options.iter().map(|o| {
                                        types.iter().enumerate().map(|(t, _)| {
                                            let cap = limits[z * types.len() + t];
                                            areas[t] * o.counts[z][t].min(cap) as f64
                                        }).sum::<f64>()
                                    }).fold(0.0_f64, f64::max);
                                    terms.push((pair, -max_zone_area));
                                    model.constrain(terms, ComparisonOp::Le, 0.0);
                                }
                            }
                            for (t, _) in types.iter().enumerate() {
                                let mut terms: Vec<(usize, f64)> = (0..3).filter_map(|z| allocs[z][t].map(|v| (v, 1.0))).collect();
                                if terms.len() > 1 {
                                    let max_type = options.iter().map(|o| {
                                        (0..3).map(|z| o.counts[z][t].min(limits[z * types.len() + t])).sum::<u32>()
                                    }).max().unwrap_or(0);
                                    terms.push((pair, -(max_type as f64)));
                                    model.constrain(terms, ComparisonOp::Le, 0.0);
                                }
                            }
                            let mut total_terms: Vec<(usize, f64)> = Vec::new();
                            for zone_allocs in &allocs {
                                for (t, a) in zone_allocs.iter().enumerate() {
                                    if let Some(v) = *a {
                                        total_terms.push((v, areas[t]));
                                    }
                                }
                            }
                            if total_terms.len() > 1 {
                                let max_total_area = options.iter().map(|o| {
                                    (0..3).map(|z| types.iter().enumerate().map(|(t, _)| {
                                        let cap = limits[z * types.len() + t];
                                        areas[t] * o.counts[z][t].min(cap) as f64
                                    }).sum::<f64>()).sum::<f64>()
                                }).fold(0.0_f64, f64::max);
                                total_terms.push((pair, -max_total_area));
                                model.constrain(total_terms, ComparisonOp::Le, 0.0);
                            }
                        }
                    } else {
                        for option in options {
                            let counts = option.counts.clone();
                            let kind = VarKind::EnvironmentPair {
                                buildings: (first, second),
                                modes: (mode_a, mode_b),
                                types: types.clone(),
                                option,
                            };
                            let count = model.add(0.0, (0.0, most as f64), !coverage_relaxed(), kind);
                            usage.entry(first).or_default().push((count, 1.0));
                            usage.entry(second).or_default().push((count, 1.0));
                            for (zone, mode) in zones {
                                for (t, &facility) in types.iter().enumerate() {
                                    let covered = counts[zone as usize][t].min(limits[zone as usize * types.len()+t]);
                                    if covered > 0 {
                                        cover_terms.entry((footprint_key(facility).unwrap(), mode)).or_default().push((count, covered as f64));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    for (building, terms) in usage {
        model.constrain(terms, ComparisonOp::Le, facility_counts.get_count(building) as f64);
    }
    for (key, plots) in needs_cover.iter().filter(|_| fixed.is_none()) {
        let mut terms: Vec<(usize, f64)> = plots.iter().map(|v| (*v, 1.0)).collect();
        for &(count, covered) in cover_terms.get(key).map(Vec::as_slice).unwrap_or(&[]) {
            terms.push((count, -covered));
        }
        model.constrain(terms, ComparisonOp::Le, 0.0);
    }
    // Byproducts: made per batch of any recipe that yields one.
    let byproduct_terms = |resource: &str| -> Vec<(usize, f64)> {
        rate_of
            .iter()
            .filter_map(|&(recipe, rate)| match &recipe.byproduct {
                Some((r, amount)) if r == resource => Some((rate, *amount as f64)),
                _ => None,
            })
            .collect()
    };
    for (resource, floor) in goal.floors() {
        if *floor <= 0.0 {
            continue;
        }
        let byproduct = byproduct_terms(resource);
        if !byproduct.is_empty() {
            // A hair of slack: the floor is another solve's exact maximum.
            model.constrain(byproduct, ComparisonOp::Ge, floor * (1.0 - 1e-6));
            continue;
        }
        // Otherwise it's a currency: everything sold for it, at its value, less seed costs
        // for coins (seeds are paid in coins).
        let mut sold: Vec<(usize, f64)> =
            sold_of.iter().filter(|(_, item)| item.earns(resource) > 0.0).map(|&(v, item)| (v, item.earns(resource))).collect();
        if resource == "coins" {
            sold.extend(rate_of.iter().filter(|(r, _)| r.cost.unwrap_or(0.0) > 0.0).map(|&(r, v)| (v, -r.cost.unwrap_or(0.0))));
        }
        if !sold.is_empty() {
            model.constrain(sold, ComparisonOp::Ge, floor * (1.0 - 1e-4));
        }
    }
    match goal {
        Goal::Earn { .. } | Goal::EarnWithCropVariety { .. } => {
            // Maximizing a byproduct (Wood Blocks, Mineral Sand) rather than a currency.
            let byproduct = byproduct_terms(currency);
            if !byproduct.is_empty() {
                model.objective.iter_mut().for_each(|c| *c = 0.0);
                for (v, amount) in byproduct {
                    model.objective[v] += amount;
                }
            }
        }
        Goal::MostOf(resource) => {
            model.objective.iter_mut().for_each(|c| *c = 0.0);
            for (v, amount) in byproduct_terms(resource) {
                model.objective[v] += amount;
            }
        }
        Goal::CropVariety { .. } | Goal::LevelUp(_) | Goal::MostWhileLevelingUp(..) | Goal::EarnWhileLevelingUp(..)
        | Goal::StockUp(..) | Goal::MaterialWork { .. } | Goal::UpgradeMaterials { .. } | Goal::LevelUpPriority { .. } => {}
    }
    // With the player's own Aniimo (see `Crew`), each member's day covers everything it works:
    // a recipe's time per batch at its rate, or at a facility it lives in, the whole day per unit.
    // Every environment building in use is staffed all day by a member with its ability.
    let mut reserve_work = Vec::new();
    let mut worker_busy = Vec::new();
    if let Some(crew) = facility_counts.crew() {
        let mut busy: Vec<Vec<(usize, f64)>> = vec![Vec::new(); crew.members.len()];
        let mut anchored = vec![Vec::new(); crew.members.len()];
        for (&(recipe, rate), &(_, units)) in rate_of.iter().zip(&units_of) {
            let Some(member) = recipe.crew.filter(|&m| m < busy.len()) else { continue };
            if crew.residents.contains(&recipe.facility) {
                busy[member].push((units, 1.0));
                anchored[member].push((units, 1.0));
            } else if !facility_counts.uses_work_routes() {
                busy[member].push((rate, recipe.production_time));
            }
        }
        // The environment buildings of each kind the plan sets up; a pair counts each of its two.
        let mut set_up: BTreeMap<String, BTreeMap<usize, f64>> = BTreeMap::new();
        // Strong climate modes require level 2, independently for each half of a pair.
        let mut strong_climate: BTreeMap<String, Vec<(usize, f64)>> = BTreeMap::new();
        for (v, kind) in model.kinds.iter().enumerate() {
            let modes = match kind {
                VarKind::Environment { building, mode, .. }
                | VarKind::EnvironmentRelaxed { building, mode, .. } => vec![(building, mode)],
                VarKind::EnvironmentPair { buildings: (a, b), modes: (ma, mb), .. }
                | VarKind::EnvironmentPairRelaxed { buildings: (a, b), modes: (ma, mb), .. } => vec![(a, ma), (b, mb)],
                _ => Vec::new(),
            };
            for (building, mode) in modes {
                if matches!(*mode, "Scorching" | "Freeze") {
                    strong_climate.entry(building.to_string()).or_default().push((v, -1.0));
                }
            }
            let named: Vec<&str> = match kind {
                VarKind::Environment { building, .. }
                | VarKind::EnvironmentRelaxed { building, .. } => vec![building],
                VarKind::EnvironmentPair { buildings: (a, b), .. }
                | VarKind::EnvironmentPairRelaxed { buildings: (a, b), .. } => vec![a, b],
                _ => continue,
            };
            for building in named {
                *set_up.entry(building.to_string()).or_default().entry(v).or_default() += 1.0;
            }
        }
        if let Some(generators) = generator_count {
            set_up.entry(GENERATOR.into()).or_default().insert(generators, 1.0);
        }
        if let Some(fixed) = fixed {
            for building in fixed.climate.keys() {
                set_up.entry(building.clone()).or_default();
            }
        }
        for (building, used) in set_up {
            // A building with no ability listed needs no Aniimo (as `check_plan` takes it).
            let ability = if building == GENERATOR { Some("Lightning") } else { crew.environment.get(&building).map(String::as_str) };
            let Some(ability) = ability else { continue };
            let mut strong_staffed = strong_climate.remove(&building).unwrap_or_default();
            let needs_strong = !strong_staffed.is_empty();
            let mut staffed: Vec<(usize, f64)> = used.into_iter().map(|(v, n)| (v, -n)).collect();
            let mut eligible = crew.members.iter().enumerate()
                .filter(|(member, aniimo)| crew.can_work_at(*member, &building, ability, 1) &&
                    (building != GENERATOR || facility_counts.power().is_some_and(|p| p.generator_output(aniimo.level(ability)) > 0.0)))
                .peekable();
            while let Some((member, aniimo)) = eligible.next() {
                let maximum = if building == GENERATOR {
                    aniimo.count.min(facility_counts.power().unwrap().generator_limit())
                }
                    else { aniimo.count.min(facility_counts.get_count(&building)) };
                // The last climate pool's count is fixed to an integer by the equality:
                // the buildings and every other pool's dedicated assignments are whole.
                let integer = building == GENERATOR || eligible.peek().is_some();
                let staff = model.add(0.0, (0.0, maximum as f64), integer, VarKind::Staff { building: building.clone(), member });
                staffed.push((staff, 1.0));
                if needs_strong && crew.can_work_at(member, &building, ability, 2) { strong_staffed.push((staff, 1.0)); }
                busy[member].push((staff, 1.0));
                anchored[member].push((staff, 1.0));
                if building == GENERATOR {
                    if let Some(draw) = &mut roster_power_draw {
                        draw.push((staff, -facility_counts.power().unwrap().generator_output(aniimo.level("Lightning"))));
                    }
                }
            }
            let already_active = fixed.and_then(|layout| layout.climate.get(&building)).copied().unwrap_or(0);
            if staffed.is_empty() && already_active > 0 {
                let absent = model.add(0.0, (0.0, 0.0), false, VarKind::UnavailableCrop);
                staffed.push((absent, 1.0));
            }
            model.constrain(staffed, ComparisonOp::Eq, already_active as f64);
            if needs_strong { model.constrain(strong_staffed, ComparisonOp::Ge, 0.0); }
        }
        if let Some(draw) = roster_power_draw {
            model.constrain(draw, ComparisonOp::Le, 0.0);
        }
        let team_limit = facility_counts.power().and_then(|power| power.grid.max_aniimo.map(|n| (power, n)));
        // Processor policies split original non-electric batch demand across the
        // actual-speed crew variants, rather than creating extra tasks.
        let mut production_groups = BTreeMap::<String, Vec<(&ProductionItem, usize)>>::new();
        for &(recipe, rate) in &rate_of {
            if recipe.crew.is_some() && facility_counts.dispatch(recipe, "Production").is_some() {
                production_groups.entry(format!("{}|{}", recipe.facility, crate::models::base_item_name(&recipe.name)))
                    .or_default().push((recipe, rate));
            }
        }
        for group in production_groups.values() {
            let policy = facility_counts.dispatch(group[0].0, "Production").unwrap();
            if !(facility_counts.compact_dispatch() || facility_counts.recipe_switching_relaxation()) {
                for member in 0..crew.members.len() {
                    let share = policy.iter().find(|e| e.member == member).map_or(0.0, |e| e.share);
                    let terms: Vec<_> = group.iter().filter_map(|(r, rate)| {
                        let coeff = if r.crew == Some(member) { 1.0 - share } else { -share };
                        (coeff != 0.0).then_some((*rate, coeff))
                    }).collect();
                    if !terms.is_empty() { model.constrain(terms, ComparisonOp::Eq, 0.0); }
                }
                continue;
            }
            for assignment in policy {
                let terms: Vec<_> = group.iter().filter_map(|(r, rate)| {
                    let share = if r.crew == Some(assignment.member) { 1.0 - assignment.share } else { -assignment.share };
                    (share != 0.0).then_some((*rate, share))
                }).collect();
                if !terms.is_empty() { model.constrain(terms, ComparisonOp::Eq, 0.0); }
            }
        }
        if facility_counts.uses_work_routes() {
            add_movement_work(&mut model, &rate_of, &units_of, facility_counts, &mut busy, &mut anchored);
        } else if let Some(steps) = facility_counts.grower_steps() {
            let has_locks = crew.members.iter().any(|m| !m.locked_facilities.is_empty());
            if has_locks {
                for ((facility, is_watering, ability, level), mut needs) in crop_work_locked(&rate_of, steps, crew) {
                    for (member, aniimo) in crew.members.iter().enumerate()
                        .filter(|(member, _)| crew.can_work_crop_step(*member, facility, is_watering, ability, level))
                    {
                        let staff = model.add(0.0, (0.0, aniimo.count as f64), false,
                            VarKind::CropStaff { facility: Some(facility.to_string()), ability: ability.to_string(), level, member });
                        let speed = crate::models::Worker::new(aniimo.level(ability), false).speed(level, true);
                        needs.push((staff, -speed));
                        busy[member].push((staff, 1.0));
                    }
                    model.constrain(needs, ComparisonOp::Eq, 0.0);
                }
            } else {
                for ((ability, level), mut needs) in crop_work(&rate_of, steps, crew) {
                    for (member, aniimo) in crew.members.iter().enumerate().filter(|(member, _)| crew.can_work(*member, ability, level)) {
                        let staff = model.add(0.0, (0.0, aniimo.count as f64), false,
                            VarKind::CropStaff { facility: None, ability: ability.to_string(), level, member });
                        let speed = crate::models::Worker::new(aniimo.level(ability), false).speed(level, true);
                        needs.push((staff, -speed));
                        busy[member].push((staff, 1.0));
                    }
                    model.constrain(needs, ComparisonOp::Eq, 0.0);
                }
            }
        }
        let mut haulers_by_level = BTreeMap::<u32, Vec<usize>>::new();
        for (member, m) in crew.members.iter().enumerate() {
            if crew.can_work_at(member, "Hauling", "Hauling", 1) {
                let lv = m.level("Hauling").clamp(1, 4);
                haulers_by_level.entry(lv).or_default().push(member);
            }
        }
        let total_haulers: usize = haulers_by_level.values().map(Vec::len).sum();
        let active_haul_levels: Vec<u32> = haulers_by_level.keys().copied().collect();
        let use_pooled_hauling = total_haulers > active_haul_levels.len();
        let mut pool_level_demand = BTreeMap::<u32, Vec<(usize, f64)>>::new();
        let mut common_haul_demand = Vec::<(usize, f64)>::new();

        for &(recipe, rate) in &rate_of {
            if !facility_counts.needs_hauling(recipe) { continue; }
            let policy = facility_counts.dispatch(recipe, "Hauling");
            if let Some(policy) = policy.filter(|_| facility_counts.compact_dispatch()) {
                let mut assigned = Vec::new();
                let mut total_share = 0.0;
                for (member, _) in crew.members.iter().enumerate().filter(|(member, _)| crew.can_work_at(*member, "Hauling", "Hauling", 1)) {
                    let share = policy.iter().find(|e| e.member == member).map_or(0.0, |e| e.share);
                    if share <= 0.0 { continue; }
                    total_share += share;
                    let seconds = facility_counts.hauling_seconds_for_member(recipe, member);
                    assigned.push((member, share, seconds));
                }
                if assigned.is_empty() || (total_share - 1.0).abs() > 1e-6 {
                    model.constrain(vec![(rate, 1.0)], ComparisonOp::Eq, 0.0);
                } else {
                    for (member, share, seconds) in assigned {
                        busy[member].push((rate, share * seconds));
                        model.dispatched_hauling.push(DispatchedHauling { recipe, rate, member, share, seconds });
                    }
                }
                continue;
            }
            // When no per-recipe dispatch policy distinguishes haulers of the same level,
            // aggregate hauling by level (and across levels when travel time is identical).
            // This is mathematically equivalent to per-(recipe, member) variables while
            // eliminating O(recipes * haulers) columns.
            if policy.is_none() && use_pooled_hauling {
                if active_haul_levels.is_empty() {
                    model.constrain(vec![(rate, 1.0)], ComparisonOp::Eq, 0.0);
                    continue;
                }
                if active_haul_levels.len() == 1 {
                    let lv = active_haul_levels[0];
                    let seconds = facility_counts.hauling_seconds_for(recipe, lv);
                    if seconds > 0.0 {
                        pool_level_demand.entry(lv).or_default().push((rate, seconds));
                    }
                    model.pooled_hauling_direct.push((recipe, rate, lv, seconds));
                    continue;
                }
                let first_sec = facility_counts.hauling_seconds_for(recipe, active_haul_levels[0]);
                let all_same = active_haul_levels[1..].iter().all(|&lv| {
                    (facility_counts.hauling_seconds_for(recipe, lv) - first_sec).abs() <= 1e-12
                });
                if all_same {
                    if first_sec > 0.0 {
                        common_haul_demand.push((rate, first_sec));
                    }
                    model.pooled_hauling_common.push((recipe, rate, first_sec));
                    continue;
                }
                let mut deliveries = vec![(rate, -1.0)];
                for &lv in &active_haul_levels {
                    let seconds = facility_counts.hauling_seconds_for(recipe, lv);
                    let staff = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::HaulingLevel { recipe, level: lv, seconds });
                    deliveries.push((staff, 1.0));
                    if seconds > 0.0 {
                        pool_level_demand.entry(lv).or_default().push((staff, seconds));
                    }
                }
                model.constrain(deliveries, ComparisonOp::Eq, 0.0);
                continue;
            }
            let mut deliveries = vec![(rate, -1.0)];
            for (member, _) in crew.members.iter().enumerate().filter(|(member, _)| crew.can_work_at(*member, "Hauling", "Hauling", 1)) {
                let share = policy.map(|entries| entries.iter().find(|e| e.member == member).map_or(0.0, |e| e.share));
                if share == Some(0.0) { continue; }
                let seconds = facility_counts.hauling_seconds_for_member(recipe, member);
                let staff = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::HaulingStaff { recipe, member, seconds });
                if let Some(share) = share {
                    if !(facility_counts.recipe_switching_relaxation() && share == 1.0 && policy.is_some_and(|entries| entries.len() == 1)) {
                        model.constrain(vec![(staff, 1.0), (rate, -share)], ComparisonOp::Eq, 0.0);
                    }
                }
                deliveries.push((staff, 1.0));
                busy[member].push((staff, seconds));
            }
            model.constrain(deliveries, ComparisonOp::Eq, 0.0);
        }
        if !common_haul_demand.is_empty() {
            for &lv in &active_haul_levels {
                let share = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::HaulingCommonLevel { level: lv });
                common_haul_demand.push((share, -1.0));
                pool_level_demand.entry(lv).or_default().push((share, 1.0));
            }
            model.constrain(common_haul_demand, ComparisonOp::Eq, 0.0);
        }
        for (lv, mut terms) in pool_level_demand {
            if terms.is_empty() { continue; }
            for &member in &haulers_by_level[&lv] {
                let staff = model.add(0.0, (0.0, f64::INFINITY), false, VarKind::HaulingPoolMember { level: lv, member });
                terms.push((staff, -1.0));
                busy[member].push((staff, 1.0));
            }
            model.constrain(terms, ComparisonOp::Eq, 0.0);
        }
        for terms in &mut busy {
            let mut merged = BTreeMap::<usize, f64>::new();
            for &(v, c) in terms.iter() {
                *merged.entry(v).or_default() += c;
            }
            *terms = merged.into_iter().filter(|&(_, c)| c != 0.0).collect();
        }
        if let Some(first) = crew.assumed_from {
            reserve_work.extend(busy.iter().skip(first).flatten().copied());
        }
        worker_busy = busy.clone();
        if facility_counts.always_running() {
            let owned = crew.assumed_from.unwrap_or(crew.members.len());
            let mut crop_cols: Vec<Vec<usize>> = busy.iter().map(|work| {
                work.iter().filter_map(|&(v, _)| matches!(model.kinds[v],
                    VarKind::CropStaff { .. } | VarKind::WorkRoute { crop: Some(_), .. }).then_some(v)).collect()
            }).collect();
            for d in &model.dispatched_work_routes {
                if d.crop.is_some() { crop_cols[d.member].push(d.rate); }
            }
            for cols in &mut crop_cols { cols.sort_unstable(); cols.dedup(); }
            model.staffing_pools = busy.iter().zip(&anchored).zip(crop_cols).enumerate().map(|(member, ((work, posts), crop))| StaffingPool {
                crop,
                work: work.clone(), anchors: posts.iter().map(|&(v, _)| v).collect(),
                reserve: member >= owned, active: None,
            }).collect();
        }
        if let Some((_, limit)) = team_limit {
            let mut active = Vec::new();
            for (member, mut terms) in busy.into_iter().enumerate().filter(|(_, terms)| !terms.is_empty()) {
                let count = model.add(0.0, (0.0, crew.members[member].count as f64), true, VarKind::ActiveAniimo { member });
                if let Some(pool) = model.staffing_pools.get_mut(member) { pool.active = Some(count); }
                terms.push((count, -1.0));
                model.constrain(terms, ComparisonOp::Le, 0.0);
                if !anchored[member].is_empty() {
                    anchored[member].push((count, -1.0));
                    model.constrain(std::mem::take(&mut anchored[member]), ComparisonOp::Le, 0.0);
                }
                active.push((count, 1.0));
            }
            if !active.is_empty() {
                model.constrain(active, ComparisonOp::Le, limit as f64);
            }
            for (&(recipe, _), &(_, units)) in rate_of.iter().zip(&units_of) {
                let Some(member) = recipe.crew else { continue };
                if !model.integer[units] || crew.members.get(member).is_none_or(|m| m.count != 1) { continue; }
                let max_sites = model.bounds[units].1;
                if !max_sites.is_finite() || max_sites <= 0.0 { continue; }
                if let Some(active_var) = model.staffing_pools.get(member).and_then(|p| p.active) {
                    model.constrain(vec![(units, 1.0), (active_var, -max_sites)], ComparisonOp::Le, 0.0);
                }
            }
        } else {
            for (member, terms) in busy.into_iter().enumerate() {
                if !terms.is_empty() {
                    model.constrain(terms, ComparisonOp::Le, crew.members[member].count as f64);
                }
                if !anchored[member].is_empty() {
                    model.constrain(std::mem::take(&mut anchored[member]), ComparisonOp::Le, crew.members[member].count as f64);
                }
            }
        }
        // Symmetry breaking for functionally identical owned roster cards (e.g., two species
        // with identical abilities, relevant personalities, family, count and travel cost).
        if fixed.is_none() {
            let owned = crew.assumed_from.unwrap_or(crew.members.len());
            let relevant_traits: std::collections::BTreeSet<&str> = crew.personalities.values().map(String::as_str).collect();
            let mut identical = BTreeMap::<_, Vec<usize>>::new();
            for member in 0..owned {
                let m = &crew.members[member];
                if m.count == 0 || worker_busy[member].is_empty() { continue; }
                let mut traits: Vec<&str> = m.personalities.iter()
                    .map(String::as_str)
                    .filter(|t| relevant_traits.contains(t))
                    .collect();
                traits.sort_unstable();
                traits.dedup();
                let travel_bits = facility_counts.member_movement_seconds(member).to_bits();
                let dispatch_sig = facility_counts.member_dispatch_sig(member);
                identical.entry((&m.abilities, m.family.as_deref(), traits, travel_bits, m.count, dispatch_sig))
                    .or_default().push(member);
            }
            for group in identical.into_values() {
                for pair in group.windows(2) {
                    let (a, b) = (pair[0], pair[1]);
                    if let (Some(pa), Some(pb)) = (
                        model.staffing_pools.get(a).and_then(|p| p.active),
                        model.staffing_pools.get(b).and_then(|p| p.active),
                    ) {
                        model.constrain(vec![(pa, 1.0), (pb, -1.0)], ComparisonOp::Ge, 0.0);
                    }
                    let mut diff = BTreeMap::<usize, f64>::new();
                    for &(v, c) in &worker_busy[a] { *diff.entry(v).or_default() += c; }
                    for &(v, c) in &worker_busy[b] { *diff.entry(v).or_default() -= c; }
                    let terms: Vec<_> = diff.into_iter().filter(|&(_, c)| c.abs() > 1e-12).collect();
                    if !terms.is_empty() {
                        model.constrain(terms, ComparisonOp::Ge, 0.0);
                    }
                }
            }
        }
    }
    if facility_counts.always_running() {
        always_running::constrain(&mut model, &rate_of, &physical_units, &production_balance, &worker_busy, facility_counts);
    }
    match goal {
        Goal::CropVariety { seasonal_only } => {
            add_crop_variety(&mut model, &all, facility_counts, &rate_of, &units_of, seasonal_only, None);
            return StageModel {
                model: model.finish_objective(),
                item_balances: coupled_item_balances,
                coin_terms: coupled_coin_terms,
                quest_income: facility_counts.quest_income().iter().map(|(k, v)| (k.clone(), *v)).collect(),
                expense_per_sec,
            };
        }
        Goal::EarnWithCropVariety { minimum, seasonal_only, .. } => {
            add_crop_variety(&mut model, &all, facility_counts, &rate_of, &units_of, seasonal_only, Some(minimum));
        }
        _ => {}
    }
    if let Some((_, minimum)) = material_stock {
        // Append after all existing variables: the currency solution remains a usable prefix.
        let pace = model.add(0.0, (minimum.unwrap_or(0.0) * (1.0 - 1e-4), MAX_PACE), false, VarKind::MaterialPace);
        for (mut terms, remaining, income) in material_balances {
            terms.push((pace, -remaining / PACE_UNIT));
            model.item_balance(terms, income, no_sell_stock);
        }
        if minimum.is_none() {
            model.objective.fill(0.0);
            model.objective[pace] = 1.0;
        }
    }
    if let Some(minimum) = material_work {
        let work = rate_of.iter().filter(|(recipe, _)| processes_upgrade_materials(recipe))
            // The same batch must earn the same score for a fast owned worker, a slow
            // reserve or E-mode. Busy seconds would reward deliberately slower staffing.
            .map(|(recipe, rate)| (*rate, recipe.workload.unwrap_or(recipe.production_time)));
        if let Some(minimum) = minimum {
            model.constrain(work.collect(), ComparisonOp::Ge, (minimum - 1e-6).max(0.0));
        } else {
            model.objective.fill(0.0);
            for (rate, time) in work {
                model.objective[rate] = time;
            }
        }
    }
    // Prefer the listed crew when it can sustain the same output.
    // Static climate posts (Heat Furnace, Cooling Unit, Sunlamp) gain no speed
    // or personality bonus from higher-level owned Aniimo, so give them a lower
    // reserve tiebreak than production/workshop reserve work.
    for (variable, time) in reserve_work {
        // At this final stage all main priorities and the RV material pace are already
        // constrained. Keep the preference above the external solver's absolute MIP gap.
        let climate_staff = matches!(&model.kinds[variable], VarKind::Staff { building, .. } if building != crate::power::GENERATOR);
        let factor = if climate_staff { 0.25 } else { 1.0 };
        let weight = if material_work.is_some() { 1e-4 } else { 1e-6 } * time * factor;
        model.tiebreak.push((variable, weight));
    }
    if let Some(crew) = facility_counts.crew() {
        let owned = crew.assumed_from.unwrap_or(crew.members.len());
        let mut specialists = HashMap::<&str, std::collections::BTreeSet<u32>>::new();
        let mut narrowest = HashMap::<(&str, u32), usize>::new();
        let skill_count = |m: &crate::models::RosterAniimo| m.abilities.values().filter(|&&l| l > 0).count();
        for member in &crew.members[..owned] {
            if member.count == 0 { continue; }
            let n_skills = skill_count(member);
            for (ability, &level) in &member.abilities {
                if level == 0 { continue; }
                let entry = narrowest.entry((ability.as_str(), level)).or_insert(usize::MAX);
                *entry = (*entry).min(n_skills);
                if member.level("Hauling") == 0 {
                    specialists.entry(ability.as_str()).or_default().insert(level);
                }
            }
        }
        let crop_penalty = |member: usize, ability: &str, seconds: f64| -> f64 {
            if member >= owned { return 0.0; }
            let m = &crew.members[member];
            let level = m.level(ability);
            let mut weight = 0.0;
            if m.level("Hauling") > 0
                && specialists.get(ability).is_some_and(|levels| levels.contains(&level))
            {
                weight += 4e-5 * seconds;
            }
            if let Some(&min_skills) = narrowest.get(&(ability, level)) {
                let extra = skill_count(m).saturating_sub(min_skills);
                if extra > 0 {
                    weight += 2e-6 * (extra as f64) * seconds;
                }
            }
            weight
        };
        for (variable, kind) in model.kinds.iter().enumerate() {
            let (member, ability, seconds) = match kind {
                VarKind::WorkRoute { member, crop: Some((ability, _)), seconds, .. } => (*member, ability.as_str(), *seconds),
                VarKind::CropStaff { member, ability, .. } => (*member, ability.as_str(), 1.0),
                _ => continue,
            };
            let weight = crop_penalty(member, ability, seconds);
            if weight > 0.0 {
                model.tiebreak.push((variable, weight));
            }
        }
        for d in &model.dispatched_work_routes {
            let Some((ability, _)) = &d.crop else { continue };
            let weight = crop_penalty(d.member, ability.as_str(), d.share * d.seconds);
            if weight > 0.0 {
                model.tiebreak.push((d.rate, weight));
            }
        }
    }
    let compare_power_staff = generator_count.is_some() && facility_counts.crew().is_none();
    // On equal output, compare normal work saved with the full shifts of the generators.
    // Keep this above the solver's default absolute MIP gap and well below production.
    const POWER_STAFF_TIE_BREAK: f64 = 4e-6;
    for &(recipe, rate) in &rate_of {
        if compare_power_staff && recipe.workload.is_some()
            && electric_level(&recipe.name).is_none()
        {
            let weight = POWER_STAFF_TIE_BREAK * recipe.production_time;
            model.tiebreak.push((rate, weight));
        } else if !compare_power_staff && electric_level(&recipe.name).is_some() {
            let weight = 1e-6 * recipe.production_time;
            model.tiebreak.push((rate, -weight));
        }
    }
    // Of plans otherwise equal, the fewest environment buildings: a pair is two, with a small
    // preference for standalone buildings over an overlapping pair and for weak modes over strong.
    for v in 0..model.kinds.len() {
        let weight = match model.kinds[v] {
            VarKind::Environment { mode, .. } | VarKind::EnvironmentRelaxed { mode, .. } => {
                BUILDING_TIE_BREAK * if matches!(mode, "Scorching" | "Freeze") { 1.01 } else { 1.0 }
            }
            VarKind::EnvironmentPair { .. } => 2.05 * BUILDING_TIE_BREAK,
            VarKind::EnvironmentPairRelaxed { .. } => 2.1 * BUILDING_TIE_BREAK,
            VarKind::LowerLevelPlots => LOWER_LEVEL_PLOT_TIE_BREAK,
            VarKind::PowerGenerators if compare_power_staff => POWER_STAFF_TIE_BREAK + 1e-7,
            VarKind::PowerGenerators => 1e-7,
            _ => continue,
        };
        model.tiebreak.push((v, weight));
    }
    StageModel {
        model: model.finish_objective(),
        item_balances: coupled_item_balances,
        coin_terms: coupled_coin_terms,
        quest_income: facility_counts.quest_income().iter().map(|(k, v)| (k.clone(), *v)).collect(),
        expense_per_sec,
    }
}

fn count_crop(model: &mut Model, mut harvest: Vec<(usize, f64)>) -> usize {
    let present = model.add(0.0, (0.0, 1.0), true, VarKind::CropVariety);
    // Count only crops producing at least a batch per day (or per natural cycle if slower).
    harvest.push((present, -1.0));
    model.constrain(harvest, ComparisonOp::Ge, 0.0);
    present
}

fn add_crop_variety(
    model: &mut Model,
    all: &HashMap<&str, &ProductionItem>,
    counts: &FacilityCounts,
    rates: &[(&ProductionItem, usize)],
    units: &[(&ProductionItem, usize)],
    seasonal_only: bool,
    minimum: Option<u32>,
) {
    let maximize = minimum.is_none();
    if maximize {
        model.objective.fill(0.0);
    }
    let mut by_resource = BTreeMap::<&str, Vec<(usize, f64)>>::new();
    for facility in ["Farmland", "Woodland"].into_iter().filter(|_| !seasonal_only) {
        let tiers = counts.tiers(facility);
        let mut plots_by_level = BTreeMap::<u32, Vec<(usize, f64)>>::new();
        for &(recipe, unit) in units {
            if recipe.facility == facility && recipe.season.is_none() {
                plots_by_level.entry(recipe.facility_level).or_default().push((unit, 1.0));
            }
        }
        for (level, mut plots) in plots_by_level {
            let owned: u32 = tiers.iter().filter(|(_, l)| *l == level).map(|(count, _)| count).sum();
            if !maximize && tiers.iter().any(|&(count, l)| l > level && count > 0) {
                // Prefer matching plots when the net earnings tie. A lower-level crop can
                // still win with a better sale price or by feeding a profitable recipe.
                let lower = model.add(0.0, (0.0, counts.get_count(facility) as f64), false, VarKind::LowerLevelPlots);
                plots.push((lower, -1.0));
                model.constrain(plots, ComparisonOp::Le, owned as f64);
            }
            if owned == 0 {
                continue;
            }
            let mut resources = BTreeMap::<&str, Vec<(usize, f64)>>::new();
            for &(recipe, rate) in rates.iter().filter(|(r, _)| r.facility == facility && r.facility_level == level && r.season.is_none()) {
                // Quick, uncovered and crew variants of the same resource count once.
                resources.entry(made_item(&recipe.name, all)).or_default().push((rate, recipe.production_time.max(PACE_UNIT)));
            }
            let mut matching_plots = Vec::new();
            for (resource, harvest) in resources {
                let present = count_crop(model, harvest);
                matching_plots.push((present, 1.0));
                by_resource.entry(resource).or_default().push((present, 1.0));
            }
            model.constrain(matching_plots, ComparisonOp::Le, owned as f64);
        }
    }
    // Seasonal crop levels are minimums. Prefer one more event crop over any number of
    // ordinary crops when land, the required environment, or the seed budget is limited.
    let seasonal_weight = (by_resource.len() + 1) as f64;
    let mut seasonal = BTreeMap::<&str, Vec<(usize, f64)>>::new();
    for &(recipe, rate) in rates {
        if recipe.season.is_some() && matches!(recipe.facility.as_str(), "Farmland" | "Woodland") {
            seasonal.entry(made_item(&recipe.name, all)).or_default().push((rate, recipe.production_time.max(PACE_UNIT)));
        }
    }
    let mut covered = Vec::new();
    for harvest in seasonal.into_values() {
        covered.push((count_crop(model, harvest), seasonal_weight));
    }
    for mut matches in by_resource.into_values() {
        let resource = if matches.len() == 1 {
            matches[0].0
        } else {
            // A regular crop and its quick variant may be unlocked at different owned levels.
            let resource = model.add(0.0, (0.0, 1.0), true, VarKind::CropVariety);
            matches.push((resource, -1.0));
            model.constrain(matches, ComparisonOp::Ge, 0.0);
            resource
        };
        covered.push((resource, 1.0));
    }
    match minimum {
        None => {
            for (resource, weight) in covered {
                model.objective[resource] = weight;
            }
        }
        Some(minimum) if minimum > 0 => model.constrain(covered, ComparisonOp::Ge, minimum as f64),
        Some(_) => {}
    }
}

const INTEGRAL: f64 = 1e-6;

fn is_integral(value: f64) -> bool {
    (value - value.round()).abs() <= INTEGRAL
}

/// An open node of the search: its relaxation's bound and the bounds that define it.
struct Node {
    bound: f64,
    depth: u32,
    bounds: Vec<(f64, f64)>,
    values: Vec<f64>,
}

impl PartialEq for Node {
    fn eq(&self, other: &Self) -> bool {
        self.bound == other.bound && self.depth == other.depth
    }
}
impl Eq for Node {}
impl PartialOrd for Node {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Node {
    /// Highest bound first; deeper first among equal bounds, to reach whole-unit plans sooner.
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.bound.partial_cmp(&other.bound).unwrap_or(std::cmp::Ordering::Equal).then(self.depth.cmp(&other.depth))
    }
}

/// Finds the best plan for `items` (production times already set for the Aniimo working them)
/// with the owned `facility_counts` and `module_levels`, earning `currency`. `time_limit` bounds
/// the search; `None` runs until optimality is proven.
pub fn solve_exact(
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
    time_limit: Option<Duration>,
    start: Option<&crate::models::ProductionPlan>,
) -> Option<ExactPlan> {
    let model = build_model(items, currency, facility_counts, module_levels, goal);
    let began = Instant::now();
    let out_of_time = || time_limit.is_some_and(|limit| began.elapsed() >= limit);
    let mut nodes = 0u32;

    let (root_bound, root_values) = model.relax(&model.bounds)?;
    nodes += 1;
    if std::env::var("EXACT_DEBUG").is_ok() {
        for (i, kind) in model.kinds.iter().enumerate() {
            let v = root_values[i];
            if model.integer[i] && !is_integral(v) {
                let label = match kind {
                    VarKind::Units(r) => format!("units {} ({})", r.name, r.facility),
                    VarKind::Environment { building, mode, option, .. } => format!("env {building} {mode} {:?}", option.counts),
                    VarKind::EnvironmentRelaxed { building, mode, .. } => format!("env_relax {building} {mode}"),
                    VarKind::EnvironmentPair { buildings, modes, option, .. } => {
                        format!("env pair {}+{} {}+{} at {}", buildings.0, buildings.1, modes.0, modes.1, option.offset)
                    }
                    _ => String::new(),
                };
                eprintln!("  fractional {v:.3} {label}");
            }
        }
    }
    let mut best: Option<(f64, Vec<f64>)> = None;
    // A plan only counts as better if it beats the best by more than rounding noise.
    let beats = |value: f64, best: &Option<(f64, Vec<f64>)>| {
        best.as_ref().is_none_or(|(b, _)| value > b + 1e-9 * b.abs().max(1.0))
    };

    // Rounds every whole-unit variable down (always still feasible: fewer units and less
    // coverage never break a limit) and re-solves the rates.
    let round_down = |values: &[f64], bounds: &[(f64, f64)]| -> Option<(f64, Vec<f64>)> {
        let fixed: Vec<(f64, f64)> = values
            .iter()
            .zip(bounds)
            .zip(&model.integer)
            .map(|((&v, &b), &int)| if int { let f = (v + INTEGRAL).floor().max(b.0).min(b.1); (f, f) } else { b })
            .collect();
        model.relax(&fixed)
    };

    // Dives from the root: repeatedly fixes the whole-unit variable closest to a whole number and
    // re-solves, which usually lands on a good plan quickly.
    let dive = |mut values: Vec<f64>, mut bounds: Vec<(f64, f64)>, nodes: &mut u32| -> Option<(f64, Vec<f64>)> {
        loop {
            let pick = (0..values.len())
                .filter(|&i| model.integer[i] && !is_integral(values[i]))
                .min_by(|&a, &b| {
                    let da = (values[a] - values[a].round()).abs();
                    let db = (values[b] - values[b].round()).abs();
                    da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
                });
            let Some(i) = pick else {
                let objective: f64 = values.iter().zip(&model.objective).map(|(v, c)| v * c).sum();
                return Some((objective, values));
            };
            let target = values[i].round().max(bounds[i].0).min(bounds[i].1);
            bounds[i] = (target, target);
            *nodes += 1;
            match model.relax(&bounds) {
                Some((_, v)) => values = v,
                None => return None,
            }
        }
    };

    let from_start = start.and_then(|plan| {
        nodes += 1;
        model.relax(&start_bounds(&model, plan)?)
    });
    for candidate in [from_start, round_down(&root_values, &model.bounds), dive(root_values.clone(), model.bounds.clone(), &mut nodes)]
        .into_iter()
        .flatten()
    {
        if beats(candidate.0, &best) {
            best = Some(candidate);
        }
    }

    let mut open: BinaryHeap<Node> = BinaryHeap::new();
    open.push(Node { bound: root_bound, depth: 0, bounds: model.bounds.clone(), values: root_values });
    let mut proven = true;
    while let Some(node) = open.pop() {
        if !beats(node.bound, &best) {
            // Best bound first: nothing left can beat the best plan.
            open.clear();
            break;
        }
        if out_of_time() {
            open.push(node);
            proven = false;
            break;
        }
        // Branch on the most fractional whole-unit variable of the most structural kind.
        let pick = (0..node.values.len()).filter(|&i| model.integer[i] && !is_integral(node.values[i])).min_by(|&a, &b| {
            let fa = (node.values[a] - node.values[a].floor() - 0.5).abs();
            let fb = (node.values[b] - node.values[b].floor() - 0.5).abs();
            model.priority[a].cmp(&model.priority[b]).then(fa.partial_cmp(&fb).unwrap_or(std::cmp::Ordering::Equal))
        });
        let Some(i) = pick else {
            // Whole units throughout: a plan.
            if beats(node.bound, &best) {
                best = Some((node.bound, node.values));
            }
            continue;
        };
        let value = node.values[i];
        for (lo, hi) in [(value.ceil(), node.bounds[i].1), (node.bounds[i].0, value.floor())] {
            if lo > hi {
                continue;
            }
            let mut bounds = node.bounds.clone();
            bounds[i] = (lo, hi);
            nodes += 1;
            let Some((bound, values)) = model.relax(&bounds) else { continue };
            if !beats(bound, &best) {
                continue;
            }
            // Cheap plan from every child: its rounded-down version.
            if let Some(candidate) = round_down(&values, &bounds) {
                if beats(candidate.0, &best) {
                    best = Some(candidate);
                }
            }
            open.push(Node { bound, depth: node.depth + 1, bounds, values });
        }
    }

    let (value, values) = best?;
    let upper_bound = if proven { value } else { open.iter().map(|n| n.bound).fold(value, f64::max) };
    Some(plan_from(&model, upper_bound.max(value), proven && open.is_empty(), nodes, &values))
}

/// Bounds that fix every whole-unit variable to what `plan` (from the heuristic planner) uses, so
/// solving them gives that plan's units with the best rates for them: a strong first plan to beat.
/// `None` if the plan uses a recipe or coverage the model doesn't have.
fn start_bounds(model: &Model, plan: &crate::models::ProductionPlan) -> Option<Vec<(f64, f64)>> {
    let mut units: HashMap<&str, u32> = HashMap::new();
    for step in &plan.coin_items {
        if let (crate::models::PlanStepStatus::Producing, Some(item)) = (&step.status, &step.item_name) {
            *units.entry(item.as_str()).or_default() += step.facility_count;
        }
    }
    let mut bounds = model.bounds.clone();
    let mut used: HashMap<&str, u32> = HashMap::new();
    for (i, kind) in model.kinds.iter().enumerate() {
        if let VarKind::Units(recipe) = kind {
            let count = units.get(recipe.name.as_str()).copied().unwrap_or(0);
            used.insert(recipe.name.as_str(), count);
            bounds[i] = (count as f64, count as f64);
        } else if let VarKind::Environment { .. }
            | VarKind::EnvironmentRelaxed { .. }
            | VarKind::EnvironmentPair { .. }
            | VarKind::EnvironmentPairRelaxed { .. } = kind
        {
            bounds[i] = (0.0, 0.0);
        }
    }
    if units.keys().any(|name| !used.contains_key(name)) {
        return None;
    }
    // Each group of environment buildings gets the smallest coverage mix holding what it covers.
    for assignment in &plan.environment_assignments {
        if assignment.units == 0 {
            continue;
        }
        let mut per_size: HashMap<u64, u32> = HashMap::new();
        for (facility, total) in &assignment.covered {
            let size_bits = facility_footprint(facility)?.to_bits();
            *per_size.entry(size_bits).or_default() += *total;
        }
        let mut choice: Option<(usize, u32)> = None;
        for (i, kind) in model.kinds.iter().enumerate() {
            if let VarKind::EnvironmentRelaxed { building, mode, .. } = kind {
                if *building == assignment.building && *mode == assignment.mode {
                    choice = Some((i, 0));
                    break;
                }
                continue;
            }
            let VarKind::Environment { building, mode, types, option } = kind else { continue };
            if *building != assignment.building || *mode != assignment.mode {
                continue;
            }
            let holds = per_size.iter().all(|(&size_bits, total)| {
                let per_building = total.div_ceil(assignment.units);
                types
                    .iter()
                    .position(|t| facility_footprint(t).map(f64::to_bits) == Some(size_bits))
                    .is_some_and(|t| option.counts[t] >= per_building)
            });
            let size: u32 = option.counts.iter().sum();
            if holds && choice.is_none_or(|(_, best)| size < best) {
                choice = Some((i, size));
            }
        }
        let (i, _) = choice?;
        let count = bounds[i].0 + assignment.units as f64;
        bounds[i] = (count, count);
    }
    Some(bounds)
}

/// Solves only the continuous relaxation: the most any plan could earn.
pub fn solve_relaxed(
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
) -> Option<f64> {
    let model = build_model(items, currency, facility_counts, module_levels, Goal::Earn { floors: &[] });
    model.relax(&model.bounds).map(|(value, _)| value)
}

fn plan_from(model: &Model, upper_bound: f64, proven_optimal: bool, nodes: u32, values: &[f64]) -> ExactPlan {
    let mut recipe_rates = BTreeMap::new();
    let mut units = BTreeMap::new();
    let mut continuous_sites = BTreeMap::new();
    let mut sold = BTreeMap::new();
    let mut environment = Vec::new();
    let mut pairs: Vec<ExactPair> = Vec::new();
    let mut pace = None;
    let mut staffing = Vec::new();
    let mut crop_staffing = Vec::new();
    let mut hauling_staffing = BTreeMap::<usize, f64>::new();
    let mut hauling_routes = Vec::new();
    let mut pool_member_loads = BTreeMap::<u32, Vec<(usize, f64)>>::new();
    let mut common_level_loads = BTreeMap::<u32, f64>::new();
    let mut level_recipe_rates = BTreeMap::<u32, Vec<(&ProductionItem, f64)>>::new();
    let mut fixed_sites = Vec::new();
    let mut work_routes = Vec::new();
    let mut work_posts = Vec::new();
    let mut local_used = BTreeMap::<(String, usize), f64>::new();
    let mut travel = BTreeMap::<usize, f64>::new();
    for (index, (kind, &v)) in model.kinds.iter().zip(values).enumerate() {
        match kind {
            VarKind::ContinuousSite { key, .. } if v > 0.5 => { continuous_sites.insert(key.clone(), v.round() as u32); },
            VarKind::Pace => pace = Some(v),
            VarKind::Staff { building, member } if v > 1e-9 => staffing.push((building.clone(), *member, v)),
            VarKind::CropStaff { ability, level, member, .. } if v > 1e-9 => {
                if let Some(entry) = crop_staffing.iter_mut().find(|(a, l, m, _)| a == ability && *l == *level && *m == *member) {
                    entry.3 += v;
                } else {
                    crop_staffing.push((ability.clone(), *level, *member, v));
                }
            }
            VarKind::HaulingStaff { recipe, member, seconds } if v > 1e-9 => {
                *hauling_staffing.entry(*member).or_default() += v * seconds;
                hauling_routes.push((recipe.name.clone(), *member, v));
            }
            VarKind::HaulingLevel { recipe, level, .. } if v > 1e-9 => {
                level_recipe_rates.entry(*level).or_default().push((*recipe, v));
            }
            VarKind::HaulingCommonLevel { level } if v > 1e-9 => {
                *common_level_loads.entry(*level).or_default() += v;
            }
            VarKind::HaulingPoolMember { level, member } if v > 1e-9 => {
                *hauling_staffing.entry(*member).or_default() += v;
                pool_member_loads.entry(*level).or_default().push((*member, v));
            }
            VarKind::WorkPost { station, member } if v > 1e-9 => work_posts.push((station.clone(), *member, v)),
            VarKind::WorkRoute { recipe, member, crop, mobile, seconds, travel: walking } if v > 1e-9 => {
                work_routes.push(WorkRoute { recipe: recipe.name.clone(), member: *member, crop: crop.clone(), mobile: *mobile, rate: v });
                if let Some((ability, level)) = crop { crop_staffing.push((ability.clone(), *level, *member, v * seconds)); }
                if *mobile { *travel.entry(*member).or_default() += v * walking; }
                else { *local_used.entry((work_station(recipe), *member)).or_default() += v * seconds; }
            }
            VarKind::Rate(recipe) if v > 1e-9 => {
                recipe_rates.insert(recipe.name.clone(), v);
            }
            VarKind::FixedSite { recipe, group } if v > 1e-9 => {
                fixed_sites.push((recipe.name.clone(), *group, v));
            }
            VarKind::Units(recipe) if !model.integer[index] && v > 1e-9 => {
                // The units it runs on at least part of the time.
                units.insert(recipe.name.clone(), ((v - 1e-6).ceil().max(1.0)) as u32);
            }
            VarKind::Units(recipe) if v > 0.5 => {
                units.insert(recipe.name.clone(), v.round() as u32);
            }
            VarKind::Sold(name) if v > 1e-9 => {
                sold.insert(name.to_string(), v);
            }
            VarKind::EnvironmentPair { buildings, modes, types, option } if v > 0.5 => {
                let middle = crate::coverage::mode_temperature(modes.0)
                    .zip(crate::coverage::mode_temperature(modes.1))
                    .and_then(|(a, b)| temperature_mode(a + b));
                let covers = |zone: Zone| -> Vec<(String, u32)> {
                    types
                        .iter()
                        .enumerate()
                        .filter(|(t, _)| option.counts[zone as usize][*t] > 0)
                        .map(|(t, facility)| (facility.to_string(), option.counts[zone as usize][t]))
                        .collect()
                };
                pairs.push(ExactPair {
                    buildings: (buildings.0.to_string(), buildings.1.to_string()),
                    modes: (modes.0.to_string(), modes.1.to_string()),
                    offset: option.offset,
                    count: v.round() as u32,
                    zone_modes: [
                        Some(modes.0.to_string()),
                        middle.map(str::to_string),
                        Some(modes.1.to_string()),
                    ],
                    zone_covers: [covers(Zone::First), covers(Zone::Both), covers(Zone::Second)],
                });
            }
            VarKind::Environment { building, mode, types, option } if v > 0.5 => environment.push(ExactEnvironment {
                building: building.to_string(),
                mode: mode.to_string(),
                count: v.round() as u32,
                covers: types.iter().zip(&option.counts).filter(|(_, c)| **c > 0).map(|(t, c)| (t.to_string(), *c)).collect(),
                option: option.clone(),
            }),
            _ => {}
        }
    }
    if let Some((reconstructed_pairs, reconstructed_envs)) = reconstruct_relaxed_climate(model, values) {
        pairs.extend(reconstructed_pairs);
        environment.extend(reconstructed_envs);
    }
    for d in &model.dispatched_hauling {
        let v = values[d.rate] * d.share;
        if v > 1e-9 {
            *hauling_staffing.entry(d.member).or_default() += v * d.seconds;
            hauling_routes.push((d.recipe.name.clone(), d.member, v));
        }
    }
    for &(recipe, rate_var, level, _) in &model.pooled_hauling_direct {
        let v = values[rate_var];
        if v > 1e-9 {
            level_recipe_rates.entry(level).or_default().push((recipe, v));
        }
    }
    let total_common_haul: f64 = common_level_loads.values().sum();
    if total_common_haul > 1e-9 {
        for &(recipe, rate_var, _) in &model.pooled_hauling_common {
            let v = values[rate_var];
            if v > 1e-9 {
                for (&lv, &lv_load) in &common_level_loads {
                    level_recipe_rates.entry(lv).or_default().push((recipe, v * (lv_load / total_common_haul)));
                }
            }
        }
    }
    for (lv, recipes) in level_recipe_rates {
        if let Some(members) = pool_member_loads.get(&lv) {
            let total_lv: f64 = members.iter().map(|(_, load)| *load).sum();
            if total_lv > 1e-9 {
                for (recipe, rate) in recipes {
                    for &(member, m_load) in members {
                        hauling_routes.push((recipe.name.clone(), member, rate * (m_load / total_lv)));
                    }
                }
            }
        }
    }
    for d in &model.dispatched_work_routes {
        let v = values[d.rate] * d.share;
        if v > 1e-9 {
            work_routes.push(WorkRoute {
                recipe: d.recipe.name.clone(),
                member: d.member,
                crop: d.crop.clone(),
                mobile: true,
                rate: v,
            });
            if let Some((ability, level)) = &d.crop {
                crop_staffing.push((ability.clone(), *level, d.member, v * d.seconds));
            }
            *travel.entry(d.member).or_default() += v * d.travel;
        }
    }
    // Units set to a recipe that doesn't run are just idle.
    units.retain(|name, _| recipe_rates.contains_key(name));
    fixed_sites.retain(|(name, ..)| recipe_rates.contains_key(name));
    // A feasible external solution may reserve an unused dedicated post, especially when
    // a later objective replaces its staffing tie-break. Idle machines are omitted above;
    // omit posts with no local work too, rather than inventing a worker at a missing machine.
    work_posts.retain(|(station, member, _)| local_used.get(&(station.clone(), *member)).copied().unwrap_or(0.0) > 0.0);
    // A switching recipe can occupy 1.3 site-days while the solver reserves
    // three whole posts. Its two physical sites suffice for the assigned
    // visits. Leave the routes intact for the independent workload check.
    for (station, _, posts) in &mut work_posts {
        if let Some(sites) = station.strip_prefix("recipe:").and_then(|name| units.get(name)) {
            *posts = posts.min(f64::from(*sites));
        }
    }
    let rate_per_second = model.earnings.iter().zip(values).map(|(c, v)| c * v).sum();
    let movement_staffing = travel.into_iter().filter(|(_, seconds)| *seconds > 1e-9).collect();
    ExactPlan {
        rate_per_second,
        continuous_sites,
        objective: model.primary_objective.iter().map(|&(v, coefficient)| coefficient * values[v]).sum(),
        upper_bound,
        proven_optimal,
        nodes,
        recipe_rates,
        units,
        sold,
        environment,
        pairs,
        pace,
        staffing,
        crop_staffing,
        work_routes,
        work_posts,
        movement_staffing,
        hauling_staffing: hauling_staffing.into_iter().collect(),
        hauling_routes,
        fixed_sites,
    }
}

/// Re-checks an [`ExactPlan`] from scratch, independently of the solver: whole units, owned units
/// per facility and level, item balances, environment coverage and, for a level-up, its pace,
/// then recomputes its earnings. Returns the recomputed coins/sec, or what's wrong.
pub fn check_plan(
    plan: &ExactPlan,
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    level_up: Option<&LevelUp>,
) -> Result<f64, String> {
    check_plan_with_workload(plan, items, currency, facility_counts, module_levels, level_up)
        .map(|(earned, _)| earned)
}

/// Consolidate lightly loaded reserve workers by sending one worker between workplaces
/// when walking fits in fewer shifts. Keep the same production, crop and delivery rates.
pub fn consolidate_reserve_workplaces(
    plan: &ExactPlan,
    workload: &[f64],
    items: &[ProductionItem],
    counts: &FacilityCounts,
) -> Option<ExactPlan> {
    let crew = counts.crew()?;
    let first = crew.assumed_from?;
    if !plan.work_posts.iter().any(|(_, member, _)| *member >= first) { return None; }

    let items: HashMap<_, _> = items.iter().map(|item| (item.name.as_str(), item)).collect();
    let mut dedicated = vec![0.0_f64; crew.members.len()];
    let mut local_posts = dedicated.clone();
    let mut walking = dedicated.clone();
    let mut busy = workload.to_vec();
    for &(_, member, share) in &plan.staffing {
        dedicated[member] += share;
    }
    for (name, &units) in &plan.units {
        let item = items[name.as_str()];
        if let Some(member) = item.crew.filter(|_| crew.residents.contains(&item.facility)) {
            dedicated[member] += units as f64;
        }
    }
    for &(_, member, count) in &plan.work_posts { local_posts[member] += count; }
    for &(member, share) in &plan.hauling_staffing { busy[member] += share; }
    for route in plan.work_routes.iter().filter(|r| !r.mobile && r.member >= first) {
        let item = items[route.recipe.as_str()];
        let (_, visits) = work_spec(item, route.crop.as_ref(), route.member, counts)?;
        walking[route.member] += route.rate * visits as f64 * counts.member_movement_seconds(route.member);
    }
    let move_between = |member: usize| {
        let whole_shifts = |time: f64| (time - 1e-6).ceil();
        let at_posts = dedicated[member] + local_posts[member];
        member >= first && local_posts[member] > 0.0
            && dedicated[member].max(whole_shifts(busy[member] + walking[member]))
                < at_posts.max(whole_shifts(busy[member]))
    };
    if !(first..crew.members.len()).any(move_between) { return None; }
    let mut candidate = plan.clone();
    candidate.work_posts.retain(|(_, member, _)| !move_between(*member));
    for route in &mut candidate.work_routes {
        if move_between(route.member) { route.mobile = true; }
    }
    let mut travel: BTreeMap<_, _> = plan.movement_staffing.iter().copied().collect();
    for member in (first..crew.members.len()).filter(|&member| move_between(member)) {
        *travel.entry(member).or_default() += walking[member];
    }
    candidate.movement_staffing = travel.into_iter().collect();
    Some(candidate)
}

/// Give crop work to an idle, focused grower where possible, and prefer more versatile
/// workers for other shifts. Preserve the checked production, sales and recipe times.
pub fn prefer_versatile_crew(
    plan: &mut ExactPlan,
    workload: &mut Vec<f64>,
    items: &[ProductionItem],
    currency: &str,
    counts: &FacilityCounts,
    modules: &ModuleLevels,
    level_up: Option<&LevelUp>,
) {
    let Some(crew) = counts.crew() else { return };
    let owned = crew.assumed_from.unwrap_or(crew.members.len());
    let skills: Vec<_> = crew.members[..owned].iter()
        .map(|worker| worker.abilities.values().filter(|&&level| level > 0).count()).collect();
    let mut farming = vec![false; owned];
    for (_, _, member, share) in &plan.crop_staffing {
        if *member < owned && *share > 1e-9 { farming[*member] = true; }
    }
    let all: HashMap<_, _> = items.iter().map(|item| (item.name.as_str(), item)).collect();
    let external_recipes: std::collections::HashSet<_> = plan.recipe_rates.iter()
        .filter(|&(_, rate)| *rate > 1e-9)
        .map(|(name, _)| all[name.as_str()])
        .filter(|item| item.crew.is_some() && !crew.residents.contains(&item.facility)
            && item.facility != "Farmland" && item.facility != "Woodland")
        .map(|item| (&item.facility, crate::models::base_item_name(&item.name)))
        .collect();
    let mut distractions = vec![std::collections::HashSet::new(); owned];
    for item in items {
        let Some(member) = item.crew.filter(|&member| member < owned) else { continue; };
        let recipe = (&item.facility, crate::models::base_item_name(&item.name));
        if external_recipes.contains(&recipe) { distractions[member].insert(recipe); }
    }
    let mut total = workload.clone();
    for &(member, share) in &plan.hauling_staffing { total[member] += share; }
    for crop_work in [true, false] {
        let rank = |member: usize| {
            if crop_work {
                (distractions[member].len() + usize::from(crew.members[member].level("Hauling") > 0), skills[member])
            } else {
                (0, usize::MAX - skills[member])
            }
        };
        let mut order: Vec<_> = (0..owned).collect();
        order.sort_by_key(|&member| rank(member));
        for &to in &order {
            if total[to] > 1e-9 || crew.members[to].count == 0 { continue; }
            for &from in order.iter().rev() {
                if rank(from) <= rank(to) { break; }
                if farming[from] != crop_work || total[from] <= 1e-6 { continue; }
                let candidate = if crop_work {
                    reassign_crop_work(plan, &all, counts, from, to)
                } else if total[from] <= crew.members[to].count as f64 + 1e-6 {
                    reassign_crew_pool(plan, &all, counts, from, to)
                } else { None };
                let Some(candidate) = candidate else { continue; };
                let Ok((_, checked)) = check_plan_with_workload(&candidate, items, currency, counts, modules, level_up) else { continue; };
                for index in [from, to] {
                    total[index] = checked[index] + candidate.hauling_staffing.iter().filter(|(member, _)| *member == index)
                        .map(|(_, share)| share).sum::<f64>();
                }
                farming[from] = false;
                farming[to] = crop_work;
                *workload = checked;
                *plan = candidate;
                break;
            }
        }
    }
}

// Move crop work on its own so a focused grower can take it over even when the previous
// grower has a separate workshop or delivery job that still needs its abilities.
fn reassign_crop_work(
    plan: &ExactPlan,
    all: &HashMap<&str, &ProductionItem>,
    counts: &FacilityCounts,
    from: usize,
    to: usize,
) -> Option<ExactPlan> {
    let crew = counts.crew()?;
    let mut candidate = plan.clone();
    for (ability, level, member, share) in &mut candidate.crop_staffing {
        if *member != from { continue; }
        let old = crew.members[from].level(ability);
        let new = crew.members[to].level(ability);
        let is_watering = ability == "Water";
        let covers_crop_facilities = ["Farmland", "Woodland"].into_iter().all(|fac| {
            !crew.can_work_crop_step(from, fac, is_watering, ability, *level)
                || crew.can_work_crop_step(to, fac, is_watering, ability, *level)
        });
        if !covers_crop_facilities || !crew.can_work_any_crop(to, ability, *level) || new < old { return None; }
        let speed = |value| crate::models::Worker::new(value, false).speed(*level, true);
        *share *= speed(old) / speed(new);
        *member = to;
    }
    let mut stations = std::collections::HashSet::new();
    let mut moving = 0.0;
    for route in &mut candidate.work_routes {
        if route.member != from || route.crop.is_none() { continue; }
        let recipe = all[route.recipe.as_str()];
        if route.mobile {
            let (_, visits) = work_spec(recipe, route.crop.as_ref(), from, counts)?;
            moving += route.rate * counts.member_movement_seconds(from) * f64::from(visits);
        } else {
            stations.insert(work_station(recipe));
        }
        route.member = to;
    }
    if moving > 0.0 {
        if counts.member_movement_seconds(from) != counts.member_movement_seconds(to) { return None; }
        let (_, travel) = candidate.movement_staffing.iter_mut().find(|(member, _)| *member == from)?;
        *travel = (*travel - moving).max(0.0);
        candidate.movement_staffing.push((to, moving));
    }
    for (station, member, _) in &mut candidate.work_posts {
        if *member == from && stations.contains(station) { *member = to; }
    }
    Some(candidate)
}

/// Exchange a climate shift for faster production, including an existing spare
/// artisan as the production recipient. Keep every batch and validate capacity.
pub fn improve_climate_staffing(
    plan: &mut ExactPlan, workload: &mut Vec<f64>, items: &[ProductionItem],
    currency: &str, counts: &mut FacilityCounts, modules: &ModuleLevels, level_up: Option<&LevelUp>,
) {
    let Some(crew) = counts.crew().cloned() else { return };
    let owned = crew.assumed_from.unwrap_or(crew.members.len());
    let all: HashMap<_, _> = items.iter().map(|r| (r.name.as_str(), r)).collect();
    let score = |p: &ExactPlan, loads: &[f64]| {
        let mut totals = loads.to_vec();
        for &(id, time) in &p.hauling_staffing { totals[id] += time; }
        let mut posts = vec![0.0_f64; totals.len()];
        for (_, id, n) in p.staffing.iter().chain(p.work_posts.iter()) { posts[*id] += n; }
        for (name, n) in &p.units {
            let item = all[name.as_str()];
            if crew.residents.contains(&item.facility) { if let Some(id) = item.crew { posts[id] += *n as f64; } }
        }
        (totals.iter().zip(posts).map(|(x, n)| (x - 1e-6).ceil().max(n).max(0.0) as u32).sum::<u32>(), totals.iter().sum::<f64>())
    };
    let better = |a: (u32, f64), b: (u32, f64)| a.0 < b.0 || (a.0 == b.0 && a.1 < b.1 - 1e-6);
    let posts = plan.staffing.clone();
    for (building, occupant, shifts) in posts {
        if occupant >= owned { continue; }
        let Some(ability) = crew.environment.get(&building) else { continue };
        if building == GENERATOR { continue; }
        for _ in 0..shifts.round() as usize {
            let mut best = None;
            let mut best_score = score(plan, workload);
            for donor in 0..owned {
                if donor == occupant || !crew.can_work_at(donor, &building, ability, 1) { continue; }
                let active: std::collections::HashSet<_> = plan.recipe_rates.iter()
                    .filter(|(name, rate)| **rate > 1e-9 && all[name.as_str()].crew == Some(donor))
                    .map(|(name, _)| format!("{}|{}|Production", all[name.as_str()].facility, crate::models::base_item_name(name))).collect();
                if active.is_empty() { continue; }
                for recipient in 0..owned {
                    if recipient == donor || crew.members[recipient].count == 0 { continue; }
                    let mut candidate_counts = counts.clone();
                    candidate_counts.transfer_production_dispatch(donor, recipient, &active);
                    let Some(mut candidate) = transfer_production(plan, &all, &candidate_counts, donor, recipient) else { continue };
                    let Some(post) = candidate.staffing.iter_mut().find(|(b, id, n)| *b == building && *id == occupant && *n > 0.5) else { continue };
                    post.2 -= 1.0;
                    candidate.staffing.retain(|(_, _, n)| *n > 0.5);
                    if let Some(post) = candidate.staffing.iter_mut().find(|(b, id, _)| *b == building && *id == donor) {
                        post.2 += 1.0;
                    } else { candidate.staffing.push((building.clone(), donor, 1.0)); }
                    let Ok((_, checked)) = check_plan_with_workload(&candidate, items, currency, &candidate_counts, modules, level_up) else { continue };
                    let next_score = score(&candidate, &checked);
                    if better(next_score, best_score) { best_score = next_score; best = Some((candidate, checked, candidate_counts)); }
                }
            }
            let Some((candidate, checked, candidate_counts)) = best else { break };
            *plan = candidate;
            *workload = checked;
            *counts = candidate_counts;
        }
    }
}

fn transfer_production(plan: &ExactPlan, all: &HashMap<&str, &ProductionItem>, counts: &FacilityCounts,
    from: usize, to: usize) -> Option<ExactPlan> {
    let crew = counts.crew()?;
    let mut names = HashMap::new();
    let mut stations = HashMap::new();
    for (name, rate) in &plan.recipe_rates {
        if *rate <= 1e-9 { continue; }
        let original = all[name.as_str()];
        if original.crew != Some(from) { continue; }
        if crew.residents.contains(&original.facility) { return None; }
        let (base, _) = name.rsplit_once(crate::models::CREW_SUFFIX)?;
        let key = format!("{base}{}{to}", crate::models::CREW_SUFFIX);
        let replacement = all.get(key.as_str())?;
        if replacement.production_time > original.production_time + 1e-9 { return None; }
        names.insert(name.as_str(), replacement.name.as_str());
        stations.insert(work_station(original), work_station(replacement));
    }
    if names.is_empty() { return None; }
    let mut candidate = plan.clone();
    for (&old, &new) in &names {
        if let Some(rate) = candidate.recipe_rates.remove(old) { *candidate.recipe_rates.entry(new.into()).or_default() += rate; }
        if let Some(units) = candidate.units.remove(old) { *candidate.units.entry(new.into()).or_default() += units; }
    }
    for (name, _, units) in &mut candidate.fixed_sites {
        if let Some(&new) = names.get(name.as_str()) {
            let old = all[name.as_str()];
            if counts.takes_turns(old) || counts.dispatch_production(old) {
                *units *= all[new].production_time / old.production_time;
            }
            *name = new.into();
        }
    }
    for (name, _, _) in &mut candidate.hauling_routes {
        if let Some(&new) = names.get(name.as_str()) { *name = new.into(); }
    }
    for (station, member, _) in &mut candidate.work_posts {
        if *member == from { if let Some(new) = stations.get(station) { *station = new.clone(); *member = to; } }
    }
    for route in &mut candidate.work_routes {
        if let Some(&new) = names.get(route.recipe.as_str()) {
            if route.member != from || route.crop.is_some() { return None; }
            route.recipe = new.into(); route.member = to;
        }
    }
    if counts.uses_work_routes() {
        let mut walking = BTreeMap::<usize, f64>::new();
        for route in &candidate.work_routes {
            if !route.mobile { continue; }
            let (_, visits) = work_spec(all[route.recipe.as_str()], route.crop.as_ref(), route.member, counts)?;
            *walking.entry(route.member).or_default() += route.rate * visits as f64 * counts.request_travel(
                all[route.recipe.as_str()], route.crop.as_ref().map_or("Production", |(ability, _)| ability.as_str()), route.member);
        }
        candidate.movement_staffing = walking.into_iter().collect();
    }
    Some(candidate)
}

/// Free a better courier from a dedicated climate post when a less capable courier can
/// cover the same shift. Recipe rates, workplace assignments and power stay the same.
pub fn free_better_couriers(
    plan: &mut ExactPlan,
    workload: &mut Vec<f64>,
    items: &[ProductionItem],
    currency: &str,
    counts: &FacilityCounts,
    modules: &ModuleLevels,
    level_up: Option<&LevelUp>,
) {
    let Some(crew) = counts.crew() else { return };
    let owned = crew.assumed_from.unwrap_or(crew.members.len());
    let tier = |member: usize| crew.members[member].level("Hauling").min(4);
    let mut replacements: Vec<_> = (0..owned).collect();
    replacements.sort_by_key(|&member| tier(member));
    let items_by_name: HashMap<_, _> = items.iter().map(|item| (item.name.as_str(), item)).collect();
    let delivery_time = |plan: &ExactPlan, member| plan.hauling_staffing.iter()
        .filter(|&&(id, _)| id == member).map(|&(_, hours)| hours).sum::<f64>();
    let headcount = |load: f64| (load - 1e-6).ceil().max(0.0);

    // Each accepted move lowers the sum of Hauling tiers tied up at climate posts.
    // Try at most one move per initial owned climate post.
    let mut posts: Vec<_> = plan.staffing.iter().filter(|(building, member, _)| {
        *member < owned && tier(*member) > 0 && crew.environment.contains_key(building)
    }).cloned().collect();
    posts.sort_by_key(|&(_, member, _)| std::cmp::Reverse(tier(member)));
    for (building, courier, count) in posts {
        let ability = &crew.environment[&building];
        for _ in 0..count.round() as usize {
            for &replacement in replacements.iter().take_while(|&&id| tier(id) < tier(courier)) {
                if !crew.can_work_at(replacement, &building, ability, 1)
                    || workload[replacement] + 1.0 > crew.members[replacement].count as f64 + 1e-6
                { continue; }

                let mut candidate = plan.clone();
                let Some((_, _, shifts)) = candidate.staffing.iter_mut().find(|(name, id, shifts)| {
                    *name == building && *id == courier && *shifts > 0.5
                }) else { break; };
                *shifts -= 1.0;
                candidate.staffing.retain(|(_, _, shifts)| *shifts > 0.5);
                if let Some((_, _, shifts)) = candidate.staffing.iter_mut().find(|(name, id, _)| {
                    *name == building && *id == replacement
                }) {
                    *shifts += 1.0;
                } else {
                    candidate.staffing.push((building.clone(), replacement, 1.0));
                }

                let old_courier_delivery = delivery_time(plan, courier);
                let old_replacement_delivery = delivery_time(plan, replacement);
                let mut transferred = 0.0;
                for (name, member, rate) in &mut candidate.hauling_routes {
                    if *member != replacement { continue; }
                    if !crew.can_work_at(courier, "Hauling", "Hauling", 1) { transferred = f64::INFINITY; break; }
                    transferred += *rate * counts.hauling_seconds_for_member(items_by_name[name.as_str()], courier);
                    *member = courier;
                }
                let new_courier_delivery = old_courier_delivery + transferred;
                if new_courier_delivery > old_courier_delivery + old_replacement_delivery + 1e-6 { continue; }
                let before = headcount(workload[courier] + old_courier_delivery)
                    + headcount(workload[replacement] + old_replacement_delivery);
                let after = headcount(workload[courier] - 1.0 + new_courier_delivery)
                    + headcount(workload[replacement] + 1.0);
                if after > before { continue; }
                candidate.hauling_staffing.retain(|&(id, _)| id != replacement && id != courier);
                if new_courier_delivery > 0.0 { candidate.hauling_staffing.push((courier, new_courier_delivery)); }
                let Ok((_, checked)) = check_plan_with_workload(&candidate, items, currency, counts, modules, level_up)
                else { continue; };
                *plan = candidate;
                *workload = checked;
                break;
            }
        }
    }
}

fn reassign_crew_pool(
    plan: &ExactPlan,
    all: &HashMap<&str, &ProductionItem>,
    counts: &FacilityCounts,
    from: usize,
    to: usize,
) -> Option<ExactPlan> {
    let crew = counts.crew()?;
    let old = &crew.members[from];
    let new = &crew.members[to];
    let member = |id| if id == from { to } else { id };
    let mut names = HashMap::new();
    for name in plan.recipe_rates.keys() {
        let original = all[name.as_str()];
        if original.crew != Some(from) { continue; }
        let (base, _) = name.rsplit_once(crate::models::CREW_SUFFIX)?;
        let matched = format!("{base}{}{to}", crate::models::CREW_SUFFIX);
        let replacement = all.get(matched.as_str())?;
        if replacement.production_time != original.production_time { return None; }
        names.insert(name.as_str(), replacement.name.as_str());
    }
    for (building, id, _) in &plan.staffing {
        if *id != from { continue; }
        let ability = if building == GENERATOR { "Lightning" } else { crew.environment.get(building)?.as_str() };
        if !crew.can_work_at(to, building, ability, 1) { return None; }
        if building == GENERATOR {
            let power = counts.power()?;
            if power.generator_output(new.level(ability)) < power.generator_output(old.level(ability)) { return None; }
        }
    }
    let mobile = plan.work_routes.iter().any(|route| route.member == from && route.mobile);
    if mobile && counts.member_movement_seconds(to) != counts.member_movement_seconds(from) { return None; }
    let mut candidate = plan.clone();
    let mut delivery = 0.0;
    for (name, id, batches) in &mut candidate.hauling_routes {
        if let Some(&replacement) = names.get(name.as_str()) { *name = replacement.to_owned(); }
        if *id != from { continue; }
        if !crew.can_work_at(to, "Hauling", "Hauling", 1) { return None; }
        let recipe = all[name.as_str()];
        let time = counts.hauling_seconds_for_member(recipe, to);
        if time > counts.hauling_seconds_for_member(recipe, from) { return None; }
        delivery += time * *batches;
        *id = to;
    }
    candidate.hauling_staffing.retain(|(id, _)| *id != from);
    if delivery > 0.0 { candidate.hauling_staffing.push((to, delivery)); }
    for (original, replacement) in &names {
        if let Some(rate) = candidate.recipe_rates.remove(*original) { *candidate.recipe_rates.entry((*replacement).into()).or_default() += rate; }
        if let Some(units) = candidate.units.remove(*original) { *candidate.units.entry((*replacement).into()).or_default() += units; }
    }
    for (name, _, _) in &mut candidate.fixed_sites {
        if let Some(&replacement) = names.get(name.as_str()) { *name = replacement.to_owned(); }
    }
    for (station, id, _) in &mut candidate.work_posts {
        if let Some(replacement) = station.strip_prefix("recipe:").and_then(|name| names.get(name)) {
            *station = format!("recipe:{replacement}");
        }
        *id = member(*id);
    }
    for route in &mut candidate.work_routes {
        if let Some(&replacement) = names.get(route.recipe.as_str()) { route.recipe = replacement.to_owned(); }
        if route.member == from && route.crop.is_some() {
            work_spec(all[route.recipe.as_str()], route.crop.as_ref(), to, counts)?;
        }
        route.member = member(route.member);
    }
    for (ability, level, id, share) in &mut candidate.crop_staffing {
        if *id != from { continue; }
        let is_watering = ability == "Water";
        let covers_crop_facilities = ["Farmland", "Woodland"].into_iter().all(|fac| {
            !crew.can_work_crop_step(from, fac, is_watering, ability, *level)
                || crew.can_work_crop_step(to, fac, is_watering, ability, *level)
        });
        if !covers_crop_facilities || !crew.can_work_any_crop(to, ability, *level) || new.level(ability) < old.level(ability) {
            return None;
        }
        let speed = |value| crate::models::Worker::new(value, false).speed(*level, true);
        *share *= speed(old.level(ability)) / speed(new.level(ability));
        *id = to;
    }
    for (_, id, _) in &mut candidate.staffing { *id = member(*id); }
    for (id, _) in &mut candidate.movement_staffing { *id = member(*id); }
    Some(candidate)
}

/// Consolidate courier-led work onto spare copies of a skill superset. Crop
/// responsiveness is checked separately: universality never wins by making a
/// crop request more likely to find its worker occupied with another task.
pub fn prefer_versatile_couriers(
    plan: &mut ExactPlan, workload: &mut Vec<f64>, items: &[ProductionItem],
    currency: &str, counts: &mut FacilityCounts, modules: &ModuleLevels, level_up: Option<&LevelUp>,
) {
    let Some(crew) = counts.crew().cloned() else { return };
    let owned = crew.assumed_from.unwrap_or(crew.members.len());
    let all: HashMap<_, _> = items.iter().map(|r| (r.name.as_str(), r)).collect();
    let totals = |p: &ExactPlan, busy: &[f64]| {
        let mut result = busy.to_vec();
        for &(id, time) in &p.hauling_staffing { result[id] += time; }
        result
    };
    let copies = |p: &ExactPlan, busy: &[f64]| {
        let mut result: Vec<f64> = busy.iter().map(|n| (n - 1e-6).ceil().max(0.0)).collect();
        let mut posts = vec![0.0; result.len()];
        for (_, id, n) in p.staffing.iter().chain(p.work_posts.iter()) { posts[*id] += n; }
        for (name, n) in &p.units { let r=all[name.as_str()]; if crew.residents.contains(&r.facility) {
            if let Some(id)=r.crew { posts[id] += *n as f64; }
        }}
        for (n, post) in result.iter_mut().zip(posts) { *n = n.max(post); }
        result
    };
    let blocking = |p: &ExactPlan, busy: &[f64], allocated: &[f64], c: &FacilityCounts| {
        let mut result = BTreeMap::<(String, String), f64>::new();
        for r in &p.work_routes {
            let Some((ability, _)) = &r.crop else { continue };
            let item=all[r.recipe.as_str()];
            let Some((seconds, visits))=work_spec(item, r.crop.as_ref(), r.member, c) else { continue };
            let own=r.rate*(seconds+if r.mobile { visits as f64*c.request_travel(item,ability,r.member) } else { 0.0 });
            let blocked=(busy[r.member]-own).max(0.0)/allocated[r.member].max(1.0);
            *result.entry((crate::models::base_item_name(&r.recipe).into(),ability.clone())).or_default() += r.rate*blocked;
        }
        result
    };
    let skills=|id:usize| crew.members[id].abilities.values().filter(|&&level| level>0).count();
    let mut recipients:Vec<_>=(0..owned).collect();
    recipients.sort_by_key(|&id| std::cmp::Reverse(skills(id)));
    for from in 0..owned {
        let before=totals(plan,workload);
        let haul:f64=plan.hauling_staffing.iter().filter(|(id,_)| *id==from).map(|(_,time)|time).sum();
        if haul<=1e-9 || haul<before[from]*0.5 { continue; }
        let before_copies=copies(plan,&before);
        let before_blocking=blocking(plan,&before,&before_copies,counts);
        for &to in &recipients {
            if to==from || skills(to)<=skills(from) || crew.members[to].count==0
                || before[to]+before[from]>crew.members[to].count as f64+1e-6
                || crew.members[from].abilities.iter().any(|(a,&level)| crew.members[to].level(a)<level) { continue; }
            // Legacy inputs may contain only aggregate crop staffing. Without
            // task rates we cannot prove the same crop availability after a merge.
            if !counts.uses_work_routes() && plan.crop_staffing.iter().any(|(_,_,id,n)|
                (*id==from || *id==to) && *n>1e-9) { continue; }
            let Some(mut candidate)=reassign_crew_pool(plan,&all,counts,from,to) else { continue };
            let mut candidate_counts=counts.clone();
            candidate_counts.transfer_worker_dispatch(from,to);
            let mut walking=BTreeMap::<usize,f64>::new();
            for r in &candidate.work_routes { if r.mobile {
                let Some((_,visits))=work_spec(all[r.recipe.as_str()],r.crop.as_ref(),r.member,&candidate_counts) else { continue };
                *walking.entry(r.member).or_default() += r.rate*visits as f64*candidate_counts.request_travel(
                    all[r.recipe.as_str()],r.crop.as_ref().map_or("Production",|(a,_)|a.as_str()),r.member);
            }}
            candidate.movement_staffing=walking.into_iter().collect();
            let mut delivery=BTreeMap::<usize,f64>::new();
            for (name,id,rate) in &candidate.hauling_routes {
                *delivery.entry(*id).or_default() += rate*candidate_counts.hauling_seconds_for_member(all[name.as_str()],*id);
            }
            candidate.hauling_staffing=delivery.into_iter().collect();
            let Ok((_,checked))=check_plan_with_workload(&candidate,items,currency,&candidate_counts,modules,level_up) else { continue };
            let after=totals(&candidate,&checked);let after_copies=copies(&candidate,&after);
            if after.iter().sum::<f64>()>before.iter().sum::<f64>()+1e-6
                || after_copies.iter().sum::<f64>()>before_copies.iter().sum::<f64>() { continue; }
            let after_blocking=blocking(&candidate,&after,&after_copies,&candidate_counts);
            if after_blocking.iter().any(|(key,value)| *value>before_blocking.get(key).copied().unwrap_or(0.0)+1e-9) { continue; }
            *plan=candidate;*workload=checked;*counts=candidate_counts;
            break;
        }
    }
}

/// Also return each roster pool's checked workload before delivery. The map can
/// then add its measured courier assignments without re-counting presentation rows.
pub fn check_plan_with_workload(
    plan: &ExactPlan,
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    level_up: Option<&LevelUp>,
) -> Result<(f64, Vec<f64>), String> {
    const TOLERANCE: f64 = 1e-6;
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let fixed = facility_counts.fixed_homeland();
    if let Some(layout) = fixed {
        let mut assigned = BTreeMap::<&str, f64>::new();
        let mut used = vec![0.0; layout.groups.len()];
        let mut turns = BTreeMap::<(usize, bool), f64>::new();
        let mut dispatch = BTreeMap::<(usize, &str), f64>::new();
        for (name, group, amount) in &plan.fixed_sites {
            let recipe = all.get(name.as_str()).ok_or("Unknown recipe in existing layout")?;
            let site = layout.groups.get(*group).ok_or("Unknown site group in existing layout")?;
            if !amount.is_finite() || *amount <= 0.0 || !fixed_site_accepts(recipe, &all, site) {
                return Err(format!("{name} cannot run at site group {group}"));
            }
            if facility_counts.dispatch_production(recipe) {
                *dispatch.entry((*group, crate::models::base_item_name(name))).or_default() += amount;
            } else if facility_counts.takes_turns(recipe) {
                *turns.entry((*group, electric_level(name).is_some())).or_default() += amount;
            } else {
                if (amount - amount.round()).abs() > TOLERANCE {
                    return Err(format!("{name} needs a whole facility"));
                }
                used[*group] += amount;
            }
            *assigned.entry(name).or_default() += amount;
        }
        for ((group, _), amount) in turns {
            used[group] += (amount - TOLERANCE).ceil().max(0.0);
        }
        for ((group, _), amount) in dispatch { used[group] += (amount - TOLERANCE).ceil().max(0.0); }
        if used.iter().zip(&layout.groups).any(|(&used, site)| used > site.count as f64 + TOLERANCE) {
            return Err("An existing facility was assigned more than once".into());
        }
        for (name, rate) in &plan.recipe_rates {
            let recipe = all.get(name.as_str()).ok_or("Unknown recipe in existing layout")?;
            let required = if facility_counts.takes_turns(recipe) || facility_counts.dispatch_production(recipe) {
                rate * recipe.production_time
            } else {
                plan.units.get(name).copied().unwrap_or(0) as f64
            };
            if (assigned.get(name.as_str()).copied().unwrap_or(0.0) - required).abs() > TOLERANCE {
                return Err(format!("{name} does not fit the existing layout"));
            }
        }
    }
    let mut earned = 0.0;
    let mut coins_earned = 0.0;
    let mut made: HashMap<&str, f64> = HashMap::new();
    let mut produced_only: HashMap<&str, f64> = HashMap::new();
    let mut plots_needing: HashMap<(&str, &str), u32> = HashMap::new();
    // Units in use per facility and level; a recipe taking turns counts only its share of time.
    let mut units_at: HashMap<&str, Vec<(u32, f64)>> = HashMap::new();
    let mut dispatch_units = BTreeMap::<(&str, &str), (&ProductionItem, f64)>::new();
    for (name, &rate) in &plan.recipe_rates {
        let recipe = all.get(name.as_str()).ok_or(format!("unknown recipe {name}"))?;
        if !facility_counts.can_produce(&recipe.facility, recipe.facility_level) {
            return Err(format!("{name} needs {} level {}", recipe.facility, recipe.facility_level));
        }
        if let Some((module, level)) = &recipe.module_requirement {
            if !module_levels.can_use(module, *level) {
                return Err(format!("{name} needs {module} {level}"));
            }
        }
        let units = plan.units.get(name).copied().unwrap_or(0);
        if rate * recipe.production_time > units as f64 + TOLERANCE {
            return Err(format!("{name} runs {rate}/s but has {units} units at {}s each", recipe.production_time));
        }
        let in_use = if facility_counts.takes_turns(recipe) { rate * recipe.production_time } else { units as f64 };
        if facility_counts.dispatch_production(recipe) {
            dispatch_units.entry((&recipe.facility, crate::models::base_item_name(name)))
                .or_insert((recipe, 0.0)).1 += rate * recipe.production_time;
        } else if electric_level(name).is_none() {
            units_at.entry(recipe.facility.as_str()).or_default().push((recipe.facility_level, in_use));
        }
        if let Some(environment) = recipe.environment.as_deref().filter(|_| !facility_counts.dispatch_production(recipe)) {
            *plots_needing.entry((recipe.facility.as_str(), environment)).or_default() += units;
        }
        let yield_amt = rate * recipe.yield_amount as f64;
        let out_item = made_item(&recipe.name, &all);
        *made.entry(out_item).or_default() += yield_amt;
        *produced_only.entry(out_item).or_default() += yield_amt;
        if let Some(item) = recipe.byproduct.as_ref().and_then(|(resource, _)| byproduct_item(resource)) {
            let by_amt = rate * recipe.byproduct.as_ref().map_or(0.0, |(_, a)| *a as f64);
            *made.entry(item).or_default() += by_amt;
            *produced_only.entry(item).or_default() += by_amt;
        }
        if let (Some(inputs), Some(amounts)) = (&recipe.raw_materials, &recipe.required_amount) {
            for (input, &amount) in inputs.iter().zip(amounts) {
                *made.entry(input.as_str()).or_default() -= rate * amount as f64;
            }
        }
        let seed_cost = rate * recipe.cost.unwrap_or(0.0);
        coins_earned -= seed_cost;
        if currency == "coins" {
            earned -= seed_cost;
        }
    }
    for (recipe, time) in dispatch_units.values() {
        let physical = plan.continuous_sites.get(&format!("{}|{}", recipe.facility, crate::models::base_item_name(&recipe.name)))
            .map_or_else(|| (time - TOLERANCE).ceil().max(0.0), |n| *n as f64);
        units_at.entry(&recipe.facility).or_default().push((recipe.facility_level, physical));
        if let Some(environment) = recipe.environment.as_deref() {
            *plots_needing.entry((&recipe.facility, environment)).or_default() += physical as u32;
        }
    }
    let rates: Vec<(&ProductionItem, f64)> = plan.recipe_rates.iter().filter_map(|(n, &r)| Some((*all.get(n.as_str())?, r))).collect();
    let electric = electric_usage(plan, &all, facility_counts);
    let mut required_power = 0.0;
    if !electric.is_empty() {
        let power = facility_counts.power().ok_or("E-mode requires a power grid")?;
        let mut rated = 0.0;
        for ((facility, level), units) in electric {
            let owned: u32 = facility_counts.tiers(facility).iter().filter(|(_, l)| *l == level).map(|(n, _)| n).sum();
            if units > owned {
                return Err(format!("{units} powered {facility} Lv.{level} but only {owned} owned"));
            }
            units_at.entry(facility).or_default().push((level, units as f64));
            rated += watts_per_level(facility) as f64 * level as f64 * units as f64;
        }
        let watts = rated * power.grid.percent as f64 / 100.0;
        if watts > power.grid.watts as f64 + TOLERANCE {
            return Err("E-mode demand exceeds available power".to_string());
        }
        required_power = watts;
    }
    for (crop, &minimum) in facility_counts.season_crop_minimums() {
        let mut growing = 0;
        for &(recipe, rate) in rates.iter().filter(|(recipe, _)| is_season_crop(recipe, crop)) {
            let units = plan.units.get(&recipe.name).copied().unwrap_or(0);
            if rate * recipe.production_time.max(PACE_UNIT) + TOLERANCE < units as f64 {
                return Err(format!("{crop} grows too slowly for its {units} assigned plots"));
            }
            growing += units;
        }
        if growing < minimum {
            return Err(format!("{crop} requires at least {minimum} growing plots"));
        }
    }
    if let Some((budget, spent)) = season_budget(&rates) {
        let per_day: f64 = spent.iter().map(|(rate, cost)| rate * cost).sum::<f64>() * PACE_UNIT;
        if per_day > budget * (1.0 + TOLERANCE) + TOLERANCE {
            return Err(format!("seeds take {per_day} season currency a day but the budget is {budget}"));
        }
    }
    for (name, &sold) in &plan.sold {
        let item = all.get(name.as_str()).ok_or(format!("unknown item {name}"))?;
        if level_up.is_some_and(|lu| lu.no_sell_stock && LevelUp::amount(&lu.stock, &item.name) > LevelUp::amount(&lu.cost, &item.name)) {
            let quest = facility_counts.quest_income().get(item.name.as_str()).copied().unwrap_or(0.0);
            let prod = produced_only.get(item.name.as_str()).copied().unwrap_or(0.0);
            if sold > prod + quest + TOLERANCE {
                return Err(format!("{name} sold faster than produced ({sold}/s > {}/s) with no_sell_stock", prod + quest));
            }
        }
        *made.entry(item.name.as_str()).or_default() -= sold;
        // An item sold for another currency (Aniimo EXP, Aniipods) leaves the balance the same
        // way, but earns nothing towards `currency`.
        earned += sold * item.earns(currency);
        coins_earned += sold * item.earns("coins");
    }
    let expense_per_sec = facility_counts.daily_coin_expense() / PACE_UNIT;
    if let Some(level_up) = level_up {
        let pace = plan.pace.ok_or("the plan has no level-up pace")?;
        let per_second = |name: &str| pace * (LevelUp::amount(&level_up.stock, name) - LevelUp::amount(&level_up.cost, name)) / PACE_UNIT;
        for (name, _) in level_up.cost.iter().chain(&level_up.stock) {
            if name != currency {
                made.entry(name.as_str()).or_default();
            }
        }
        for (name, left) in made.iter_mut() {
            *left += per_second(name);
        }
        if earned + per_second(currency) - (if currency == "coins" { expense_per_sec } else { 0.0 }) < -TOLERANCE * earned.abs().max(1.0) {
            return Err(format!("earns {earned}/s, too little for a level-up every {} s", PACE_UNIT / pace));
        }
        if currency != "coins" && expense_per_sec > 0.0
            && coins_earned + per_second("coins") - expense_per_sec < -TOLERANCE * coins_earned.abs().max(1.0)
        {
            return Err(format!("earns {coins_earned} coins/s, below daily expense {expense_per_sec}/s"));
        }
    } else if expense_per_sec > 0.0 && coins_earned - expense_per_sec < -TOLERANCE * coins_earned.abs().max(1.0) {
        return Err(format!("earns {coins_earned} coins/s, below daily expense {expense_per_sec}/s"));
    }
    for (name, rate) in facility_counts.quest_income() {
        *made.entry(name.as_str()).or_default() += rate;
    }
    for (item, left) in &made {
        if *left < -TOLERANCE {
            return Err(format!("{item} is used or sold faster than it's made (short {:.6}/s)", -left));
        }
    }
    for (facility, entries) in &units_at {
        for &(level, _) in entries {
            let needed: f64 = entries.iter().filter(|(l, _)| *l >= level).map(|(_, u)| u).sum();
            let owned = facility_counts.capacity_at_level(facility, level);
            if needed > owned as f64 + TOLERANCE {
                return Err(format!("{facility}: {needed} units at level {level}+ but {owned} owned"));
            }
        }
    }
    let mut buildings_used: HashMap<&str, u32> = HashMap::new();
    if let Some(fixed) = fixed {
        buildings_used.extend(fixed.climate.iter().map(|(building, &count)| (building.as_str(), count)));
    }
    let mut covered: HashMap<(u64, &str), u32> = HashMap::new();
    for env in &plan.environment {
        *buildings_used.entry(env.building.as_str()).or_default() += env.count;
        for (facility, count) in &env.covers {
            if let Some(size) = facility_footprint(facility) {
                *covered.entry((size.to_bits(), env.mode.as_str())).or_default() += count * env.count;
            }
        }
    }
    // Overlapping pairs: each uses one of both buildings, and covers a zone per temperature.
    for pair in &plan.pairs {
        *buildings_used.entry(pair.buildings.0.as_str()).or_default() += pair.count;
        *buildings_used.entry(pair.buildings.1.as_str()).or_default() += pair.count;
        let middle = crate::coverage::mode_temperature(&pair.modes.0)
            .zip(crate::coverage::mode_temperature(&pair.modes.1))
            .and_then(|(a, b)| temperature_mode(a + b));
        let modes = [Some(pair.modes.0.as_str()), middle, Some(pair.modes.1.as_str())];
        for (zone, mode) in modes.iter().enumerate() {
            let Some(mode) = mode else { continue };
            if pair.zone_modes[zone].as_deref() != Some(mode) {
                return Err(format!("pair zone {zone} says {:?}, not {mode}", pair.zone_modes[zone]));
            }
            for (facility, count) in &pair.zone_covers[zone] {
                if let Some(size) = facility_footprint(facility) {
                    *covered.entry((size.to_bits(), mode)).or_default() += count * pair.count;
                }
            }
        }
    }
    for (&building, &used) in &buildings_used {
        if used > facility_counts.get_count(building) {
            return Err(format!("{used} {building} set up but {} owned", facility_counts.get_count(building)));
        }
    }
    // With the player's own Aniimo: no member works more than its day, and every environment
    // building set up has a member with its ability on it all day.
    let mut roster_workload = Vec::new();
    if let Some(crew) = facility_counts.crew() {
        let mut busy = vec![0.0; crew.members.len()];
        let mut anchored = vec![0.0; crew.members.len()];
        for (name, &rate) in &plan.recipe_rates {
            let recipe = all.get(name.as_str()).ok_or(format!("unknown recipe {name}"))?;
            let Some(member) = recipe.crew else { continue };
            let slot = busy.get_mut(member).ok_or(format!("{name} is worked by roster member {member}, who isn't there"))?;
            if crew.residents.contains(&recipe.facility) {
                let units = plan.units.get(name).copied().unwrap_or(0) as f64;
                *slot += units;
                anchored[member] += units;
            } else if !facility_counts.uses_work_routes() {
                *slot += rate * recipe.production_time;
            }
        }
        let mut staffed: HashMap<&str, f64> = HashMap::new();
        let mut strong_staffed: HashMap<&str, f64> = HashMap::new();
        let mut generated = 0.0;
        for (building, member, share) in &plan.staffing {
            let ability = if building == GENERATOR { Some("Lightning") } else { crew.environment.get(building).map(String::as_str) };
            let ability = ability.ok_or(format!("{building} needs no Aniimo"))?;
            if !crew.can_work_at(*member, building, ability, 1) {
                return Err(format!("{building} staffed by roster member {member}, who can't do the {ability} job"));
            }
            if !share.is_finite() || *share < 0.0 || (share - share.round()).abs() > TOLERANCE {
                return Err(format!("{building} requires whole dedicated Aniimo"));
            }
            busy[*member] += share;
            anchored[*member] += share;
            *staffed.entry(building.as_str()).or_default() += share;
            if crew.can_work_at(*member, building, ability, 2) { *strong_staffed.entry(building.as_str()).or_default() += share; }
            if building == GENERATOR {
                let power = facility_counts.power().ok_or("Crackle Generator staffed without a power grid")?;
                let output = power.generator_output(crew.members[*member].level("Lightning"));
                if *share > 0.0 && output == 0.0 {
                    return Err(format!("Roster member {member} lacks the Lightning level for this generator"));
                }
                generated += share * output;
            }
        }
        for (&building, &used) in &buildings_used {
            if !crew.environment.contains_key(building) { continue; }
            let strong_units = plan.environment.iter().filter(|env| env.building == building && matches!(env.mode.as_str(), "Scorching" | "Freeze"))
                .map(|env| env.count).sum::<u32>()
                + plan.pairs.iter().map(|pair| {
                    let a = pair.buildings.0 == building && matches!(pair.modes.0.as_str(), "Scorching" | "Freeze");
                    let b = pair.buildings.1 == building && matches!(pair.modes.1.as_str(), "Scorching" | "Freeze");
                    pair.count * (u32::from(a) + u32::from(b))
                }).sum::<u32>();
            if strong_staffed.get(building).copied().unwrap_or(0.0) + TOLERANCE < strong_units as f64 {
                return Err(format!("{building}: {strong_units} strong climate posts require ability level 2"));
            }
            let have = staffed.get(building).copied().unwrap_or(0.0);
            if (used as f64 - have).abs() > TOLERANCE {
                return Err(format!("{used} {building} set up but {have} staffed"));
            }
        }
        if staffed.iter().any(|(&building, &used)| building != GENERATOR && used > TOLERANCE && !buildings_used.contains_key(building)) {
            return Err("workers assigned to a climate building that is not in use".into());
        }
        if let Some(power) = facility_counts.power() {
            if staffed.get(GENERATOR).copied().unwrap_or(0.0) > power.generator_limit() as f64 + TOLERANCE {
                return Err("Too many Crackle Generators for this RV level".into());
            }
        }
        if generated + TOLERANCE < required_power {
            return Err("Assigned Lightning Aniimo do not generate enough power".into());
        }
        if let Some(steps) = facility_counts.grower_steps() {
            let mut assigned: BTreeMap<(&str, u32), f64> = BTreeMap::new();
            for (ability, level, member, share) in &plan.crop_staffing {
                if !crew.can_work_any_crop(*member, ability, *level) {
                    return Err(format!("crop work assigned to Aniimo without {ability} Lv.{level}"));
                }
                if !facility_counts.uses_work_routes() { busy[*member] += share; }
                let speed = crate::models::Worker::new(crew.members[*member].level(ability), false).speed(*level, true);
                *assigned.entry((ability, *level)).or_default() += share * speed;
            }
            for (job, needs) in crop_work(&rates, steps, crew) {
                let required: f64 = needs.iter().map(|(rate, time)| rate * time).sum();
                if assigned.get(&job).copied().unwrap_or(0.0) + TOLERANCE < required {
                    return Err(format!("unassigned crop work for {}", job.0));
                }
            }
        }
        if facility_counts.uses_work_routes() { check_movement(plan, &all, facility_counts, &mut busy, &mut anchored)?; }
        let mut production = BTreeMap::<String, (&ProductionItem, BTreeMap<usize, f64>)>::new();
        for (name, rate) in &plan.recipe_rates {
            let recipe = all[name.as_str()];
            if let Some(member) = recipe.crew.filter(|_| facility_counts.dispatch(recipe, "Production").is_some()) {
                let (_, assigned) = production.entry(format!("{}|{}", recipe.facility, crate::models::base_item_name(name)))
                    .or_insert_with(|| (recipe, BTreeMap::new()));
                *assigned.entry(member).or_default() += rate;
            }
        }
        for (recipe, assigned) in production.values() {
            let total: f64 = assigned.values().sum();
            let policy = facility_counts.dispatch(recipe, "Production").unwrap();
            for member in 0..crew.members.len() {
                let share = policy.iter().find(|e| e.member == member).map_or(0.0, |e| e.share);
                if (assigned.get(&member).copied().unwrap_or(0.0) - total * share).abs() > TOLERANCE {
                    return Err("production dispatch share mismatch".into());
                }
            }
        }
        roster_workload = busy.clone();
        let mut delivered = BTreeMap::<&str, f64>::new();
        let mut haul_busy = BTreeMap::<usize, f64>::new();
        let mut dispatched_hauling = BTreeMap::<(&str, usize), f64>::new();
        for (name, member, rate) in &plan.hauling_routes {
            let recipe = all.get(name.as_str()).ok_or("unknown hauled recipe")?;
            if !rate.is_finite() || *rate < 0.0 || !crew.can_work_at(*member, "Hauling", "Hauling", 1) {
                return Err(format!("invalid hauling route for roster member {member}"));
            }
            *delivered.entry(name).or_default() += rate;
            *dispatched_hauling.entry((name.as_str(), *member)).or_default() += rate;
            *haul_busy.entry(*member).or_default() += rate * facility_counts.hauling_seconds_for_member(recipe, *member);
        }
        for (name, rate) in &plan.recipe_rates {
            if let Some(policy) = facility_counts.dispatch(all[name.as_str()], "Hauling") {
                for member in 0..crew.members.len() {
                    let share = policy.iter().find(|e| e.member == member).map_or(0.0, |e| e.share);
                    let actual = dispatched_hauling.get(&(name.as_str(), member)).copied().unwrap_or(0.0);
                    if (actual - rate * share).abs() > TOLERANCE { return Err("hauling dispatch share mismatch".into()); }
                }
            }
            if facility_counts.needs_hauling(all[name.as_str()])
                && delivered.get(name.as_str()).copied().unwrap_or(0.0) + TOLERANCE < *rate {
                return Err(format!("unassigned hauling work for {name}"));
            }
        }
        let mut assigned_hauling = BTreeMap::<usize, f64>::new();
        for &(member, share) in &plan.hauling_staffing {
            if !share.is_finite() || share < 0.0 || !crew.can_work_at(member, "Hauling", "Hauling", 1) {
                return Err(format!("invalid hauling assignment for roster member {member}"));
            }
            busy[member] += share;
            *assigned_hauling.entry(member).or_default() += share;
        }
        for (member, time) in haul_busy {
            if assigned_hauling.get(&member).copied().unwrap_or(0.0) + TOLERANCE < time {
                return Err("unassigned hauling work".into());
            }
        }
        if let Some(limit) = facility_counts.power().and_then(|power| power.grid.max_aniimo) {
            let active: f64 = busy.iter().zip(&anchored).map(|(time, posts)| (time - TOLERANCE).ceil().max(*posts)).sum();
            if active > limit as f64 {
                return Err(format!("{active} Aniimo working but limit is {limit}"));
            }
        }
        for (member, (&used, aniimo)) in busy.iter().zip(&crew.members).enumerate() {
            if anchored[member] > aniimo.count as f64 + TOLERANCE {
                return Err(format!("roster member {member} needs {} workplaces but there are {} copies", anchored[member], aniimo.count));
            }
            if used > aniimo.count as f64 + TOLERANCE {
                return Err(format!("roster member {member} works {used} days a day but there are {} of it", aniimo.count));
            }
        }
    }
    // The measurement build lets a building mix arrangements, which no whole layout can hold, so
    // its plans are deliberately unbuildable and only their rate is of interest.
    let mut footprint_needing: BTreeMap<(u64, &str), (u32, Vec<&str>)> = BTreeMap::new();
    for ((facility, environment), plots) in plots_needing.into_iter().filter(|_| fixed.is_none()) {
        if let Some(size) = facility_footprint(facility) {
            let entry = footprint_needing.entry((size.to_bits(), environment)).or_default();
            entry.0 += plots;
            entry.1.push(facility);
        }
    }
    for ((size_bits, environment), (plots, facilities)) in footprint_needing {
        let have = covered.get(&(size_bits, environment)).copied().unwrap_or(0);
        if plots > have && !coverage_relaxed() {
            return Err(format!("{plots} {} plots need {environment} but {have} are covered", facilities.join("/")));
        }
    }
    if (earned - plan.rate_per_second).abs() > 1e-6 * earned.abs().max(1.0) {
        return Err(format!("plan says {} but its sales and costs add up to {earned}", plan.rate_per_second));
    }
    Ok((earned, roster_workload))
}

/// One pool of interchangeable workers in the staffing refinement.
#[derive(Debug, Clone, serde::Serialize)]
pub struct StaffingPool {
    /// All worker-days charged to this pool, including production, support, climate and travel.
    pub work: Vec<(usize, f64)>,
    pub anchors: Vec<usize>,
    pub crop: Vec<usize>,
    pub active: Option<usize>,
    pub reserve: bool,
}

/// A model written out for an external solver.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct LpProblem {
    /// CPLEX LP text.
    pub lp: String,
    /// How many variables, `x0` up to `x<variables - 1>`.
    pub variables: usize,
    /// `(variable, weight)` to add back to the solver's objective to take the tie-break out of it
    /// (see [`BUILDING_TIE_BREAK`]), before using it as a floor for a later solve.
    pub tiebreak: Vec<(usize, f64)>,
    /// Primary objective without tie-breaks, for a continuous upper bound.
    pub primary_objective: Vec<(usize, f64)>,
    /// Integers that can be fixed to the income plan while filling material processors.
    pub material_fixed: Vec<usize>,
    /// Stable semantic identities for optional warm starts across alternative inputs.
    pub variable_keys: Vec<String>,
    /// Recipe rate columns, with variant suffixes removed, for lazy constraints.
    pub recipe_variables: Vec<(usize, String)>,
    /// Rate column, base recipe, facility, staffed source, electric variant, cycle.
    pub recipe_options: Vec<(usize, String, String, bool, bool, f64)>,
    /// Recipe rate and fixed powered tier for each job eligible to share a workshop.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub switching_rates: Option<Vec<(usize, Option<u32>)>>,
    /// Worker-days for the final staffing solve, including crop work, travel and hauling.
    pub staffing_pools: Vec<StaffingPool>,
    /// Each sum is a production, physical site or stock commitment staffing must preserve.
    pub staffing_groups: Vec<Vec<usize>>,
    /// Skill levels committed to climate posts, used when two shifts need equal worker time.
    pub climate_skills: Vec<(usize, f64)>,
    /// Dominated environment assignments for production-only stages without a headcount cap.
    pub production_zero: Vec<usize>,
    /// Integer sums for LP-based bound tightening: name, terms, natural upper bound.
    pub integer_groups: Vec<(String, Vec<(usize, f64)>, u32)>,
    /// Dispatched production work `(rate_col, member, seconds + travel)` folded directly onto rates.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dispatched_work: Vec<(usize, usize, f64)>,
}

fn integer_groups(model: &Model<'_>, counts: &FacilityCounts) -> Vec<(String, Vec<(usize, f64)>, u32)> {
    let mut groups=BTreeMap::<&str,(Vec<(usize,f64)>,u32)>::new();
    for (v,kind) in model.kinds.iter().enumerate() {
        if !model.integer[v] {continue;}
        if let VarKind::Units(recipe) | VarKind::PooledUnits(recipe) = kind {
            let entry=groups.entry(crate::models::base_item_name(&recipe.name)).or_default();
            entry.0.push((v,1.0));
            entry.1=entry.1.max(counts.get_count(&recipe.facility));
        }
    }
    let mut recipes: Vec<_> = groups.into_iter().map(|(name,(terms,capacity))|(name.to_string(),terms,capacity)).collect();
    recipes.sort_by_key(|(_,terms,_)|terms.first().map(|(v,_)|*v).unwrap_or(usize::MAX));
    recipes
}

fn production_staff_zeros(model: &Model<'_>, counts: &FacilityCounts) -> Vec<usize> {
    // Forced dispatch and approach time can consume the reserves that this
    // optional symmetry reduction otherwise assumes can staff every climate post.
    if counts.has_dispatch() || counts.always_running() { return Vec::new(); }
    let Some(crew) = counts.crew() else { return Vec::new() };
    let Some(first) = crew.assumed_from else { return Vec::new() };
    if counts.power().is_some_and(|p|p.grid.max_aniimo.is_some()) { return Vec::new(); }
    let recipes: Vec<_> = model.kinds.iter().filter_map(|kind|match kind { VarKind::Rate(r)=>Some(*r),_=>None }).collect();
    let workplaces: std::collections::BTreeSet<_> = recipes.iter().map(|r|r.facility.as_str())
        .chain(crew.environment.keys().map(String::as_str).filter(|&f|f!=GENERATOR)).collect();
    let generators = counts.power().map_or(0, |p| p.generator_limit());
    let capacity = workplaces.into_iter().fold(generators,|sum,f|sum.saturating_add(counts.get_count(f)));
    let reserves: BTreeMap<_,_> = crew.members.iter().enumerate().skip(first).filter_map(|(member,a)| {
        if a.count < capacity || a.abilities.len()!=1 || a.abilities.values().any(|&level|level==0) || a.level("Hauling")>0 { return None; }
        // This pool can dedicate one worker to every physical workplace, including the
        // environment buildings. Crop jobs at each station must fit one growth cycle.
        let crops_fit = recipes.iter().filter(|r|r.crew.is_none()).all(|r| {
            work_groups(r,counts).iter().filter_map(|crop|work_spec(r,crop.as_ref(),member,counts))
                .map(|(seconds,_)|seconds).sum::<f64>() <= r.production_time+1e-9
        });
        crops_fit.then(||(a.abilities.keys().next().unwrap().as_str(),member))
    }).collect();
    // Climate staffing needs the mode's minimum level but gains no speed above it.
    // A sufficient single-ability reserve can take all such shifts, freeing productive
    // owned workers. Final staffing preferences retain the full original choice of workers.
    model.kinds.iter().enumerate().filter_map(|(v,kind)| {
        let VarKind::Staff{building,member} = kind else { return None };
        let ability = if building==GENERATOR {"Lightning"} else {crew.environment.get(building)?.as_str()};
        let chosen = *reserves.get(ability)?;
        // A level-1 reserve cannot stand in for a worker supporting a strong climate mode.
        if matches!(building.as_str(), "Heat Furnace" | "Cooling Unit")
            && crew.members[chosen].level(ability) < crew.members[*member].level(ability).min(2) {
            return None;
        }
        if building == GENERATOR && counts.power().is_some_and(|p| {
            p.generator_output(crew.members[chosen].level(ability))
                < p.generator_output(crew.members[*member].level(ability))
        }) {
            // An underqualified reserve cannot replace the generator's operator.
            return None;
        }
        (chosen != *member).then_some(v)
    }).collect()
}

fn warm_start_keys(model: &Model<'_>, items: &[ProductionItem], counts: &FacilityCounts) -> Vec<String> {
    let member_key = |member: usize| {
        if let Some(crew) = counts.crew() {
            if crew.assumed_from.is_some_and(|first| member >= first) {
                let worker = &crew.members[member];
                return format!("reserve:{:?}:{:?}", worker.abilities, worker.family);
            }
        }
        format!("owned:{member}")
    };
    let recipe_key = |recipe: &ProductionItem| match recipe.crew {
        Some(member) => recipe.name.replace(&format!("__by{member}"), &format!("__by{}", member_key(member))),
        None => recipe.name.clone(),
    };
    let names: HashMap<_, _> = items.iter().map(|r| (r.name.as_str(), recipe_key(r))).collect();
    let mut duplicates = BTreeMap::<String, usize>::new();
    model.kinds.iter().map(|kind| {
        let key = match kind {
            VarKind::Rate(r) => format!("rate:{}", names[r.name.as_str()]),
            VarKind::Units(r) => format!("units:{}", names[r.name.as_str()]),
            VarKind::PooledUnits(r) => format!("pooled_units:{}:{}", r.facility, crate::models::base_item_name(&r.name)),
            VarKind::Sold(name) => format!("sold:{name}"),
            VarKind::Pace => "pace".into(),
            VarKind::MaterialPace => "material_pace".into(),
            VarKind::CropVariety => "crop_variety".into(),
            VarKind::LowerLevelPlots => "lower_level_plots".into(),
            VarKind::UnavailableCrop => "unavailable_crop".into(),
            VarKind::PoweredUnits => "powered_units".into(),
            VarKind::PowerGenerators => "generators".into(),
            VarKind::Extra | VarKind::ExtraStock => "extra".into(),
            VarKind::ContinuousSite { key, .. } => format!("continuous_site:{key}"),
            VarKind::Environment { building, mode, types, option } =>
                format!("environment:{building}:{mode}:{types:?}:{:?}", option.counts),
            VarKind::EnvironmentRelaxed { building, mode, .. } =>
                format!("environment:{building}:{mode}:relaxed"),
            VarKind::EnvironmentAlloc { building, mode, facility } =>
                format!("env_alloc:{building}:{mode}:{facility}"),
            VarKind::EnvironmentPair { buildings, modes, types, option } =>
                format!("pair:{buildings:?}:{modes:?}:{types:?}:{option:?}"),
            VarKind::EnvironmentPairRelaxed { buildings, modes, .. } =>
                format!("pair_relax:{buildings:?}:{modes:?}"),
            VarKind::EnvironmentPairAlloc { buildings, modes, zone, facility } =>
                format!("pair_alloc:{buildings:?}:{modes:?}:{}:{facility}", *zone as usize),
            VarKind::Staff { building, member } => format!("staff:{building}:{}", member_key(*member)),
            VarKind::CropStaff { facility, ability, level, member } => match facility {
                Some(fac) => format!("crop:{fac}:{ability}:{level}:{}", member_key(*member)),
                None => format!("crop:{ability}:{level}:{}", member_key(*member)),
            },
            VarKind::WorkPost { station, member } => {
                let station = station.strip_prefix("recipe:").and_then(|n| names.get(n)).map_or(station.as_str(), String::as_str);
                format!("post:{station}:{}", member_key(*member))
            }
            VarKind::WorkRoute { recipe, member, crop, mobile, .. } =>
                format!("route:{}:{}:{crop:?}:{mobile}", names[recipe.name.as_str()], member_key(*member)),
            VarKind::ActiveAniimo { member } => format!("active:{}", member_key(*member)),
            VarKind::HaulingStaff { recipe, member, .. } => format!("haul:{}:{}", names[recipe.name.as_str()], member_key(*member)),
            VarKind::HaulingLevel { recipe, level, .. } => format!("haul:{}:lv:{level}", names[recipe.name.as_str()]),
            VarKind::HaulingCommonLevel { level } => format!("haul_pool:common:{level}"),
            VarKind::HaulingPoolMember { level, member } => format!("haul_pool:member:{level}:{}", member_key(*member)),
            VarKind::FixedSite { recipe, group } => format!("site:{group}:{}", names[recipe.name.as_str()]),
            VarKind::FixedTurnUnits { group, electric } => format!("site_turns:{group}:{electric}"),
        };
        let ordinal = duplicates.entry(key.clone()).or_default();
        let unique = format!("{key}#{ordinal}");
        *ordinal += 1;
        unique
    }).collect()
}

pub fn pack_csr_bytes(
    objective: &[f64],
    bounds: &[(f64, f64)],
    integer: &[bool],
    constraints: &[(Vec<(usize, f64)>, ComparisonOp, f64)],
    meta_json: &str,
) -> Vec<u8> {
    let num_cols = objective.len();
    if num_cols == 0 {
        return Vec::new();
    }
    let num_rows = constraints.len();
    let mut row_lower = Vec::with_capacity(num_rows);
    let mut row_upper = Vec::with_capacity(num_rows);
    let mut starts = Vec::with_capacity(num_rows + 1);
    let mut indices = Vec::new();
    let mut values = Vec::new();
    let mut row_terms: Vec<(usize, f64)> = Vec::new();
    starts.push(0i32);
    for (terms, op, rhs) in constraints {
        let (lo, hi) = match op {
            ComparisonOp::Le => (f64::NEG_INFINITY, *rhs),
            ComparisonOp::Ge => (*rhs, f64::INFINITY),
            ComparisonOp::Eq => (*rhs, *rhs),
        };
        row_lower.push(lo);
        row_upper.push(hi);
        row_terms.clear();
        row_terms.extend_from_slice(terms);
        row_terms.sort_unstable_by_key(|&(v, _)| v);
        let mut i = 0;
        while i < row_terms.len() {
            let v = row_terms[i].0;
            let mut sum = row_terms[i].1;
            i += 1;
            while i < row_terms.len() && row_terms[i].0 == v {
                sum += row_terms[i].1;
                i += 1;
            }
            if sum != 0.0 {
                indices.push(v as i32);
                values.push(sum);
            }
        }
        starts.push(indices.len() as i32);
    }
    let nnz = values.len();
    let has_ints: u32 = if integer.iter().any(|&b| b) { 1 } else { 0 };
    let meta_bytes = meta_json.as_bytes();
    let f64_count = num_cols * 3 + num_rows * 2 + nnz;
    let i32_count = (num_rows + 1) + nnz + num_cols;
    let total_bytes = 24 + f64_count * 8 + i32_count * 4 + meta_bytes.len();
    let mut out = Vec::with_capacity(total_bytes);
    for word in [
        num_cols as u32,
        num_rows as u32,
        nnz as u32,
        has_ints,
        meta_bytes.len() as u32,
        0u32,
    ] {
        out.extend_from_slice(&word.to_le_bytes());
    }
    for &c in objective {
        out.extend_from_slice(&c.to_le_bytes());
    }
    for &(lo, _) in bounds {
        out.extend_from_slice(&lo.to_le_bytes());
    }
    for &(_, hi) in bounds {
        out.extend_from_slice(&hi.to_le_bytes());
    }
    for &lo in &row_lower {
        out.extend_from_slice(&lo.to_le_bytes());
    }
    for &hi in &row_upper {
        out.extend_from_slice(&hi.to_le_bytes());
    }
    for &val in &values {
        out.extend_from_slice(&val.to_le_bytes());
    }
    for &s in &starts {
        out.extend_from_slice(&s.to_le_bytes());
    }
    for &idx in &indices {
        out.extend_from_slice(&idx.to_le_bytes());
    }
    for &int in integer {
        out.extend_from_slice(&(if int { 1i32 } else { 0i32 }).to_le_bytes());
    }
    out.extend_from_slice(meta_bytes);
    out
}

fn lp_problem_from_model(
    lp: String,
    model: Model<'_>,
    items: &[ProductionItem],
    facility_counts: &FacilityCounts,
) -> LpProblem {
    let material_fixed = model.kinds.iter().enumerate().filter_map(|(v, kind)| {
        if !model.integer[v] { return None; }
        let flexible = match kind {
            VarKind::Units(recipe) | VarKind::FixedSite { recipe, .. } | VarKind::ContinuousSite { recipe, .. } => processes_upgrade_materials(recipe),
            // Always-running models derive availability and auxiliary site reservations
            // from this shift. Anonymous indices can refer to other rows in the income LP.
            VarKind::Extra => facility_counts.always_running(),
            VarKind::WorkPost { .. } => true,
            VarKind::Staff { .. } | VarKind::ActiveAniimo { .. } | VarKind::PowerGenerators | VarKind::PoweredUnits => true,
            _ => false,
        };
        (!flexible).then_some(v)
    }).collect();
    let mut groups = BTreeMap::<(String, String), Vec<usize>>::new();
    let mut climate_skills = Vec::new();
    if !model.staffing_pools.is_empty() {
        for (v, kind) in model.kinds.iter().enumerate() {
            let (commitment, recipe) = match kind {
                VarKind::Rate(r) => ("rate".into(), r),
                VarKind::Units(r) if model.integer[v] => ("units".into(), r),
                VarKind::FixedSite { recipe, group } => (format!("site:{group}"), recipe),
                VarKind::Staff { building, member } => {
                    if let Some(crew) = facility_counts.crew().filter(|crew| crew.environment.contains_key(building) || building == GENERATOR) {
                        let m = &crew.members[*member];
                        let skill_value: u32 = m.abilities.values().map(|&lv| lv * lv).sum();
                        let hauling = m.level("Hauling").min(4);
                        let traits: u32 = m.personalities.iter()
                            .filter(|t| crew.personalities.values().any(|pt| pt == *t))
                            .count() as u32;
                        climate_skills.push((v, f64::from(skill_value + 2 * hauling + 4 * traits)));
                    }
                    continue;
                }
                VarKind::Units(_) | VarKind::Extra | VarKind::EnvironmentAlloc { .. } | VarKind::EnvironmentPairAlloc { .. } | VarKind::WorkRoute { .. } | VarKind::CropStaff { .. }
                | VarKind::WorkPost { .. } | VarKind::HaulingStaff { .. } | VarKind::HaulingLevel { .. }
                | VarKind::HaulingCommonLevel { .. } | VarKind::HaulingPoolMember { .. } | VarKind::ActiveAniimo { .. } => continue,
                _ => {
                    groups.insert(("fixed".into(), v.to_string()), vec![v]);
                    continue;
                }
            };
            // Keep variants with distinct recipes, climate or electric modes separate.
            let name = recipe.crew.map_or_else(|| recipe.name.clone(), |member|
                recipe.name.replace(&format!("{}{member}", crate::models::CREW_SUFFIX), ""));
            groups.entry((commitment, name)).or_default().push(v);
        }
    }
    LpProblem { lp, variables: model.objective.len(), tiebreak: model.tiebreak.clone(), primary_objective: model.primary_objective.clone(), material_fixed,
        staffing_groups: groups.into_values().collect(), climate_skills, staffing_pools: model.staffing_pools.clone(),
        recipe_options: model.kinds.iter().enumerate().filter_map(|(v,k)|match k {
            VarKind::Rate(r)=>Some((v,crate::models::base_item_name(&r.name).to_owned(),r.facility.clone(),
                r.raw_materials.is_none()&&r.workload.is_some(),electric_level(&r.name).is_some(),r.production_time)),_=>None,
        }).collect(),
        switching_rates: facility_counts.recipe_switching_relaxation().then(|| {
            model.kinds.iter().enumerate().filter_map(|(v, kind)| match kind {
                VarKind::Rate(recipe) if facility_counts.takes_turns(recipe) => Some((v, electric_level(&recipe.name))),
                _ => None,
            }).collect()
        }),
        recipe_variables: model.kinds.iter().enumerate().filter_map(|(v,k)|match k {
            VarKind::Rate(r)|VarKind::Units(r)|VarKind::PooledUnits(r)=>Some((v,crate::models::base_item_name(&r.name).to_owned())),
            VarKind::ContinuousSite { recipe, .. }=>Some((v,crate::models::base_item_name(&recipe.name).to_owned())),
            _=>None,
        }).collect(),
        variable_keys: warm_start_keys(&model, items, facility_counts), production_zero:production_staff_zeros(&model,facility_counts),
        integer_groups:integer_groups(&model,facility_counts),
        dispatched_work: model.dispatched_work_routes.iter()
            .filter(|d| d.crop.is_none())
            .map(|d| (d.rate, d.member, d.seconds + d.travel))
            .collect() }
}

pub fn write_lp_csr(
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
) -> Vec<u8> {
    let model = build_model(items, currency, facility_counts, module_levels, goal);
    if matches!(goal, Goal::CropVariety { .. }) && !model.kinds.iter().any(|kind| matches!(kind, VarKind::CropVariety)) {
        return Vec::new();
    }
    if matches!(goal, Goal::MaterialWork { minimum: None, .. })
        && !model.kinds.iter().any(|kind| matches!(kind, VarKind::Rate(recipe) if processes_upgrade_materials(recipe)))
    {
        return Vec::new();
    }
    let objective = model.objective.clone();
    let bounds = model.bounds.clone();
    let integer = model.integer.clone();
    let constraints = model.constraints.clone();
    let prob = lp_problem_from_model(String::new(), model, items, facility_counts);
    let meta_json = serde_json::to_string(&prob).unwrap_or_default();
    pack_csr_bytes(&objective, &bounds, &integer, &constraints, &meta_json)
}

/// The model in CPLEX LP format, for solving with an external solver (a solver may leave out any
/// variable that no constraint mentions).
pub fn write_lp(
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
) -> LpProblem {
    let model = build_model(items, currency, facility_counts, module_levels, goal);
    if matches!(goal, Goal::CropVariety { .. }) && !model.kinds.iter().any(|kind| matches!(kind, VarKind::CropVariety)) {
        return LpProblem::default();
    }
    if matches!(goal, Goal::MaterialWork { minimum: None, .. })
        && !model.kinds.iter().any(|kind| matches!(kind, VarKind::Rate(recipe) if processes_upgrade_materials(recipe)))
    {
        return LpProblem::default();
    }
    use std::fmt::Write;
    let term = |out: &mut String, c: f64, v: usize| {
        write!(out, " {} {} x{v}", if c < 0.0 { "-" } else { "+" }, c.abs()).unwrap();
    };
    let mut out = String::from("Maximize\n obj:");
    for (v, &c) in model.objective.iter().enumerate() {
        if c != 0.0 {
            term(&mut out, c, v);
        }
    }
    if !model.objective.is_empty() && model.objective.iter().all(|&c| c == 0.0) {
        out.push_str(" + 0 x0");
    }
    out.push_str("\nSubject To\n");
    for (k, (terms, op, rhs)) in model.constraints.iter().enumerate() {
        let op = match op {
            ComparisonOp::Le => "<=",
            ComparisonOp::Ge => ">=",
            ComparisonOp::Eq => "=",
        };
        write!(out, " c{k}:").unwrap();
        for &(v, c) in terms {
            term(&mut out, c, v);
        }
        if terms.is_empty() { out.push(' '); }
        writeln!(out, " {op} {rhs}").unwrap();
    }
    out.push_str("Bounds\n");
    for (v, &(lo, hi)) in model.bounds.iter().enumerate() {
        if hi.is_finite() {
            writeln!(out, " {lo} <= x{v} <= {hi}").unwrap();
        } else {
            writeln!(out, " x{v} >= {lo}").unwrap();
        }
    }
    out.push_str("General\n");
    for (v, &int) in model.integer.iter().enumerate() {
        if int {
            writeln!(out, " x{v}").unwrap();
        }
    }
    out.push_str("End\n");
    lp_problem_from_model(out, model, items, facility_counts)
}

/// Builds an [`ExactPlan`] from an external solver's variable values. Accepts the complete
/// solution after checking every bound, integrality and model constraint. Rounding noise
/// that violates a constraint falls back to fixing whole units and re-solving the rates.
/// `proven_optimal` and `upper_bound` are what the solver reported.
#[allow(clippy::too_many_arguments)]
pub fn plan_from_values(
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
    module_levels: &ModuleLevels,
    goal: Goal,
    values: &[f64],
    proven_optimal: bool,
    upper_bound: f64,
) -> Option<ExactPlan> {
    read_external_plan(items, currency, facility_counts, module_levels, goal, values, proven_optimal, upper_bound, false)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn read_external_plan(
    items: &[ProductionItem], currency: &str, facility_counts: &FacilityCounts, module_levels: &ModuleLevels,
    goal: Goal, values: &[f64], proven_optimal: bool, upper_bound: f64, verify_only: bool,
) -> Option<ExactPlan> {
    let model = build_model(items, currency, facility_counts, module_levels, goal);
    if values.len() != model.objective.len() {
        return None;
    }
    let mut rounded: Vec<f64> = values.iter().zip(&model.integer).zip(&model.bounds).map(|((&v, &int), &(lo, hi))| {
        if int { v.round() }
        else if v < lo && lo - v <= 1e-9 { lo }
        else if v > hi && v - hi <= 1e-9 { hi }
        else { v }
    }).collect();
    // An older feasible shift may have stopped selling at a priority floor. Realize
    // its remaining sales before validation without changing any production or reserve.
    if !verify_only {
        for &(sold, row) in &model.sale_balances {
            let (terms, _, rhs) = &model.constraints[row];
            let surplus = terms.iter().filter(|&&(v, _)| v != sold).map(|&(v, c)| c * rounded[v]).sum::<f64>() - rhs;
            if rounded[sold] >= 0.0 && rounded[sold] < surplus {
                rounded[sold] = surplus;
            }
        }
    }
    let within_bounds = values.iter().zip(&rounded).zip(&model.bounds).zip(&model.integer)
        .all(|(((&original, &value), &(lo, hi)), &int)| value.is_finite()
            && (!int || (original - value).abs() <= 1e-7) && value >= lo && value <= hi);
    let feasible = within_bounds && model.constraints.iter().all(|(terms, op, rhs)| {
        let lhs: f64 = terms.iter().map(|&(v, coefficient)| coefficient * rounded[v]).sum();
        let magnitude: f64 = terms.iter().map(|&(v, coefficient)| (coefficient * rounded[v]).abs()).sum();
        // Tight absolute tolerance for item flow; only cancellation in large sums gets a
        // small relative allowance. The public WASM entry point also runs check_plan.
        let tolerance = 1e-9 + magnitude * 1e-12;
        lhs.is_finite() && match op {
            ComparisonOp::Le => lhs <= rhs + tolerance,
            ComparisonOp::Ge => lhs >= rhs - tolerance,
            ComparisonOp::Eq => (lhs - rhs).abs() <= tolerance,
        }
    });
    if feasible {
        if facility_counts.relax_env_coverage() {
            if reconstruct_relaxed_climate(&model, &rounded).is_none() {
                return None;
            }
        } else if model.kinds.iter().zip(&rounded).any(|(k, &v)| matches!(k, VarKind::EnvironmentPairRelaxed { .. }) && v > 0.5) {
            return None;
        }
        let earnings: f64 = model.earnings.iter().zip(&rounded).map(|(c, v)| c * v).sum();
        return Some(plan_from(&model, upper_bound.max(earnings), proven_optimal, 0, &rounded));
    }
    if verify_only { return None; }
    let fixed: Vec<(f64, f64)> = model
        .bounds
        .iter()
        .zip(&model.integer)
        .zip(values)
        .map(|((&b, &int), &v)| {
            if int {
                let r = v.round().max(b.0).min(b.1);
                (r, r)
            } else {
                b
            }
        })
        .collect();
    let (_, solved) = model.relax(&fixed)?;
    if facility_counts.relax_env_coverage() {
        if reconstruct_relaxed_climate(&model, &solved).is_none() {
            return None;
        }
    } else if model.kinds.iter().zip(&solved).any(|(k, &v)| matches!(k, VarKind::EnvironmentPairRelaxed { .. }) && v > 0.5) {
        return None;
    }
    let earnings: f64 = model.earnings.iter().zip(&solved).map(|(c, v)| c * v).sum();
    Some(plan_from(&model, upper_bound.max(earnings), proven_optimal, 0, &solved))
}

/// What `exact` makes per second of `currency`, at its items' sell values: the Aniimo EXP or
/// Aniipods a coin plan keeps up alongside its coins.
pub fn currency_rate(exact: &ExactPlan, items: &[ProductionItem], currency: &str) -> f64 {
    items
        .iter()
        .map(|item| exact.sold.get(&item.name).copied().unwrap_or(0.0) * item.earns(currency))
        .sum()
}

/// The items `exact` makes for a priority `target` that's a currency, with how many per second:
/// the Growth items behind Aniimo EXP, or the Aniipods. Empty for coins and byproducts.
pub fn target_items(exact: &ExactPlan, items: &[ProductionItem], target: &str) -> Vec<(String, f64)> {
    if target == "coins" {
        return Vec::new();
    }
    items
        .iter()
        .filter(|item| item.earns(target) > 0.0)
        .filter_map(|item| exact.sold.get(&item.name).filter(|&&n| n > 1e-9).map(|&n| (item.name.clone(), n)))
        .collect()
}

/// Where a priority `target` other than coins comes from, as `(per second, seconds until the
/// first batch)` for each item sold for it or each recipe making it as a byproduct, so a goal can
/// count the wait before each one starts. The rates add up to [`target_rate`]. Empty for coins,
/// whose goals go by the plan's income streams instead.
pub fn target_streams(exact: &ExactPlan, items: &[ProductionItem], target: &str) -> Vec<(f64, f64)> {
    if target == "coins" {
        return Vec::new();
    }
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let times = with_active_electric_times(exact, &all);
    let lead = |name: &str| crate::optimizer::item_lead_time(name, &times, 0);
    let byproduct: Vec<(f64, f64)> = exact
        .recipe_rates
        .iter()
        .filter_map(|(name, rate)| match &all.get(name.as_str())?.byproduct {
            Some((resource, amount)) if resource == target => Some((rate * *amount as f64, lead(name))),
            _ => None,
        })
        .collect();
    if !byproduct.is_empty() {
        return byproduct;
    }
    exact
        .sold
        .iter()
        .filter_map(|(name, &sold)| {
            let earns = all.get(name.as_str())?.earns(target);
            (earns > 0.0 && sold > 0.0).then(|| (sold * earns, lead(name)))
        })
        .collect()
}

/// What `exact` makes per second of a priority `target`: coins (net of seed costs), another
/// currency ("aniimo_exp", "aniipods"), or a byproduct ("Wood Blocks", "Mineral Sand").
pub fn target_rate(exact: &ExactPlan, items: &[ProductionItem], target: &str) -> f64 {
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let byproduct: f64 = exact
        .recipe_rates
        .iter()
        .filter_map(|(name, rate)| match &all.get(name.as_str())?.byproduct {
            Some((resource, amount)) if resource == target => Some(rate * *amount as f64),
            _ => None,
        })
        .sum();
    if byproduct > 0.0 {
        return byproduct;
    }
    let seeds: f64 = if target == "coins" {
        exact.recipe_rates.iter().filter_map(|(name, rate)| Some(rate * all.get(name.as_str())?.cost.unwrap_or(0.0))).sum()
    } else {
        0.0
    };
    currency_rate(exact, items, target) - seeds
}

/// Each item's rate per second made, less what the plan's recipes use and sell, including Wood
/// Blocks and Mineral Sand (as `wood_block` and `mineral_sand`). Negative for an item drawn from
/// stock.
pub fn net_rates(exact: &ExactPlan, items: &[ProductionItem]) -> BTreeMap<String, f64> {
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let mut net: BTreeMap<String, f64> = BTreeMap::new();
    for (name, &rate) in &exact.recipe_rates {
        let Some(recipe) = all.get(name.as_str()) else { continue };
        *net.entry(made_item(name, &all).to_string()).or_default() += rate * recipe.yield_amount as f64;
        if let Some((resource, amount)) = &recipe.byproduct {
            if let Some(item) = byproduct_item(resource) {
                *net.entry(item.to_string()).or_default() += rate * *amount as f64;
            }
        }
        if let (Some(inputs), Some(amounts)) = (&recipe.raw_materials, &recipe.required_amount) {
            for (input, &amount) in inputs.iter().zip(amounts) {
                *net.entry(input.clone()).or_default() -= rate * amount as f64;
            }
        }
    }
    for (name, &sold) in &exact.sold {
        *net.entry(name.clone()).or_default() -= sold;
    }
    net
}

/// The seed cost in each unit of every item a plan uses, and the plan's total seed cost, both in
/// coins per second. A crop's seeds are shared by every unit of it that's sold or used, and what's
/// made from it carries its share on, so Rose Concentrate pays for the roses that go into it
/// rather than the few roses sold raw.
fn seed_costs_by_item<'a>(exact: &'a ExactPlan, all: &HashMap<&str, &'a ProductionItem>) -> (HashMap<&'a str, f64>, f64) {
    // Units/sec of each item sold or used as an ingredient.
    let mut used: HashMap<&str, f64> = HashMap::new();
    for (name, &sold) in &exact.sold {
        *used.entry(name.as_str()).or_default() += sold;
    }
    let recipes: Vec<(&ProductionItem, f64)> =
        exact.recipe_rates.iter().filter_map(|(name, &rate)| Some((*all.get(name.as_str())?, rate))).collect();
    for (recipe, rate) in &recipes {
        if let (Some(inputs), Some(amounts)) = (&recipe.raw_materials, &recipe.required_amount) {
            for (input, &amount) in inputs.iter().zip(amounts) {
                *used.entry(input.as_str()).or_default() += rate * amount as f64;
            }
        }
    }
    let total = recipes.iter().map(|(recipe, rate)| recipe.cost.unwrap_or(0.0) * rate).sum();
    // Recipes chain only a few deep, so passing costs along until nothing changes settles fast.
    let mut per_unit: HashMap<&str, f64> = HashMap::new();
    for _ in 0..32 {
        let mut into: HashMap<&str, f64> = HashMap::new();
        for (recipe, rate) in &recipes {
            let mut cost = recipe.cost.unwrap_or(0.0) * rate;
            if let (Some(inputs), Some(amounts)) = (&recipe.raw_materials, &recipe.required_amount) {
                for (input, &amount) in inputs.iter().zip(amounts) {
                    cost += rate * amount as f64 * per_unit.get(input.as_str()).copied().unwrap_or(0.0);
                }
            }
            *into.entry(made_item(&recipe.name, all)).or_default() += cost;
        }
        let next: HashMap<&str, f64> = into
            .into_iter()
            .filter_map(|(item, cost)| {
                let used = used.get(item).copied().unwrap_or(0.0);
                (used > 1e-12 && cost > 0.0).then(|| (item, cost / used))
            })
            .collect();
        let settled = next.len() == per_unit.len()
            && next.iter().all(|(item, cost)| per_unit.get(item).is_some_and(|c| (c - cost).abs() <= 1e-12 * cost.max(1.0)));
        per_unit = next;
        if settled {
            break;
        }
    }
    (per_unit, total)
}

fn electric_usage<'a>(plan: &ExactPlan, all: &HashMap<&str, &'a ProductionItem>, counts: &FacilityCounts) -> BTreeMap<(&'a str, u32), u32> {
    let mut units = BTreeMap::new();
    let mut shared = BTreeMap::<_, f64>::new();
    for (name, &rate) in &plan.recipe_rates {
        let Some(level) = electric_level(name) else { continue };
        let Some(recipe) = all.get(name.as_str()) else { continue };
        let key = (recipe.facility.as_str(), level);
        if counts.takes_turns(recipe) {
            *shared.entry(key).or_default() += rate * recipe.production_time;
        } else {
            *units.entry(key).or_default() += plan.units.get(name).copied().unwrap_or(0);
        }
    }
    for (key, time) in shared {
        *units.entry(key).or_default() += (time - 1e-6).ceil().max(0.0) as u32;
    }
    units
}

fn with_active_electric_times<'a>(plan: &ExactPlan, all: &HashMap<&'a str, &'a ProductionItem>) -> HashMap<&'a str, &'a ProductionItem> {
    let mut times = all.clone();
    let active: Vec<_> = plan.recipe_rates.keys().filter_map(|name| all.get(name.as_str()).copied()).collect();
    let mut earliest = BTreeMap::<&str, &ProductionItem>::new();
    for recipe in active.iter().filter(|item| electric_level(&item.name).is_some()) {
        earliest.insert(made_item(&recipe.name, all), recipe);
    }
    for recipe in active {
        if let Some(current) = earliest.get_mut(made_item(&recipe.name, all)) {
            if recipe.production_time < current.production_time {
                *current = recipe;
            }
        }
    }
    times.extend(earliest);
    times
}

/// Rated watts drawn by the selected E-mode buildings at 100% supply.
pub fn rated_power_draw(plan: &ExactPlan, items: &[ProductionItem]) -> f64 {
    rated_power_draw_with_counts(plan, items, &FacilityCounts::default())
}

pub fn rated_power_draw_with_counts(plan: &ExactPlan, items: &[ProductionItem], counts: &FacilityCounts) -> f64 {
    let all = items.iter().map(|i| (i.name.as_str(), i)).collect();
    electric_usage(plan, &all, counts).into_iter()
        .map(|((facility, level), units)| watts_per_level(facility) as f64 * level as f64 * units as f64)
        .sum()
}

/// Try a bounded set of E-mode substitutions at exactly the solved production rates.
/// A new generator has to pay for its whole shift from the normal shifts it frees.
pub fn prefer_electric_staffing(
    plan: &ExactPlan,
    items: &[ProductionItem],
    currency: &str,
    counts: &FacilityCounts,
    modules: &ModuleLevels,
    level_up: Option<&LevelUp>,
) -> Option<ExactPlan> {
    let power = counts.power()?;
    let generator = power.automatic?;
    let generator_count = |plan: &ExactPlan| {
        let watts = rated_power_draw_with_counts(plan, items, counts) * power.grid.percent as f64 / 100.0;
        ((watts - 1e-6) / generator.max_output() as f64).ceil().max(0.0) as u32
    };
    let all: HashMap<_, _> = items.iter().map(|item| (item.name.as_str(), item)).collect();
    let normal_generators = generator_count(plan);
    let mut options: Vec<_> = items.iter().filter_map(|item| {
        let level = electric_level(&item.name)?;
        let normal = crate::power::without_electric_suffix(&item.name);
        let rate = *plan.recipe_rates.get(normal)?;
        let worker_time = rate * all.get(normal)?.production_time;
        let units = (rate * item.production_time - 1e-6).ceil() as u32;
        let watts = watts_per_level(&item.facility) * level * units;
        (units > 0 && watts > 0).then_some((item, normal, worker_time, watts))
    }).collect();
    options.sort_by(|a, b| {
        let score = |option: &(&ProductionItem, &str, f64, u32)| ((option.2 + 1e-6).floor() * 10.0 + option.2) / option.3 as f64;
        score(b).total_cmp(&score(a))
    });
    let mut trial = plan.clone();
    let mut best = None;
    let mut shifts_saved = 0;
    let mut time_saved = 0.0;
    let mut best_savings = (0, 0.0);
    let mut checks = 0;
    let whole = |load: f64| (load + 1e-6).floor() as i32;
    for (item, normal, _, _) in options {
        let Some(&remaining) = trial.recipe_rates.get(normal) else { continue };
        let original = plan.recipe_rates[normal];
        let normal_time = all[normal].production_time;
        let max_units = counts.get_count(&item.facility).min((remaining * item.production_time - 1e-6).ceil() as u32);
        for units in (1..=max_units).rev() {
            if checks >= 40 { return best; }
            let rate = remaining.min(units as f64 / item.production_time);
            let leftover = remaining - rate;
            let mut candidate = trial.clone();
            if leftover > 1e-9 {
                candidate.recipe_rates.insert(normal.into(), leftover);
                candidate.units.insert(normal.into(), (leftover * normal_time - 1e-6).ceil() as u32);
            } else {
                candidate.recipe_rates.remove(normal);
                candidate.units.remove(normal);
            }
            let combined_rate = candidate.recipe_rates.entry(item.name.clone()).or_default();
            *combined_rate += rate;
            candidate.units.insert(item.name.clone(), (*combined_rate * item.production_time - 1e-6).ceil() as u32);
            let generators = generator_count(&candidate);
            if generators > power.generator_limit() { continue; }
            checks += 1;
            if check_plan_with_workload(&candidate, items, currency, counts, modules, level_up).is_err() { continue; }
            trial = candidate;
            shifts_saved += whole((original - leftover) * normal_time) - whole((original - remaining) * normal_time);
            time_saved += rate * normal_time;
            let generator_change = generators as i32 - normal_generators as i32;
            let savings = (shifts_saved - generator_change, time_saved - generator_change as f64);
            if savings.0 >= 0 && (savings.0 > best_savings.0
                || (savings.0 == best_savings.0 && savings.1 > best_savings.1 + 1e-6)) {
                best_savings = savings;
                best = Some(trial.clone());
            }
            break;
        }
    }
    best
}

/// Turn the solution into facility rows, income streams, byproducts and building layouts.
pub fn to_production_plan(
    exact: &ExactPlan,
    items: &[ProductionItem],
    currency: &str,
    facility_counts: &FacilityCounts,
) -> crate::models::ProductionPlan {
    production_plan(exact, items, currency, facility_counts, true)
}

/// The same production/staffing report for comparisons, which do not display a map.
/// Feasibility is checked before either report; only cosmetic coordinate packing is omitted.
pub fn to_production_summary(
    exact: &ExactPlan, items: &[ProductionItem], currency: &str, facility_counts: &FacilityCounts,
) -> crate::models::ProductionPlan {
    production_plan(exact, items, currency, facility_counts, false)
}

fn production_plan(
    exact: &ExactPlan, items: &[ProductionItem], currency: &str, facility_counts: &FacilityCounts, include_layout: bool,
) -> crate::models::ProductionPlan {
    use crate::models::{EnvironmentAssignment, FacilityPlacement, PlanProduct, PlanStep, PlanStepStatus};
    let all: HashMap<&str, &ProductionItem> = items.iter().map(|i| (i.name.as_str(), i)).collect();
    let is_grower = |facility: &str| !items.iter().any(|i| i.facility == facility && i.raw_materials.is_some());

    // What each made item goes to: the recipes using it, and whether the rest sells.
    let net = net_rates(exact, items);
    let electric = electric_usage(exact, &all, facility_counts);
    let uses_of = |recipe: &ProductionItem| -> String {
        let made = made_item(&recipe.name, &all);
        let mut uses: Vec<&str> = exact
            .recipe_rates
            .keys()
            .filter_map(|name| all.get(name.as_str()))
            .filter(|r| r.raw_materials.as_ref().is_some_and(|inputs| inputs.iter().any(|i| i == made)))
            .map(|r| crate::models::base_item_name(&r.name))
            .collect();
        uses.sort_unstable();
        uses.dedup();
        let sells = exact.sold.get(made).is_some_and(|&s| s > 1e-9);
        // Made, not sold, not all used up and not sellable: kept for the level-up.
        let sellable = all.get(made).is_some_and(|item| item.sell_currency != "none" && item.sell_value > 0.0);
        let kept = !sells && !sellable && net.get(made).is_some_and(|&n| n > 1e-9);
        match (uses.is_empty(), sells || kept) {
            (true, _) if kept && exact.pace.is_some() => "For the level-up".to_string(),
            (true, _) if kept => "Stored for later".to_string(),
            (true, _) => "Sells directly".to_string(),
            (false, false) => format!("Used for {}", uses.join(", ")),
            (false, true) if kept && exact.pace.is_some() => format!("Used for {}; the rest goes to the level-up", uses.join(", ")),
            (false, true) if kept => format!("Used for {}; the rest is stored", uses.join(", ")),
            (false, true) => format!("Used for {}; the rest sells directly", uses.join(", ")),
        }
    };

    let mut facility_names: Vec<&str> = items.iter().map(|i| i.facility.as_str()).collect();
    facility_names.sort_unstable();
    facility_names.dedup();
    let mut coin_items: Vec<PlanStep> = Vec::new();
    for facility in facility_names {
        let owned = facility_counts.get_count(facility);
        if owned == 0 {
            continue;
        }
        let grower = is_grower(facility);
        let mut rows: Vec<(&ProductionItem, u32, f64)> = exact
            .units
            .iter()
            .filter_map(|(name, &units)| all.get(name.as_str()).map(|r| (*r, units)))
            .filter(|(r, _)| r.facility == facility)
            .map(|(r, units)| (r, units, exact.recipe_rates.get(&r.name).copied().unwrap_or(0.0)))
            .collect();
        rows.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.name.cmp(&b.0.name)));
        if rows.is_empty() {
            coin_items.push(PlanStep {
                item_name: None,
                facility: facility.to_string(),
                facility_count: owned,
                status: PlanStepStatus::NothingAvailable,
                reason: "Nothing it can make helps this plan".to_string(),
                is_grower: grower,
                cycle_time: None,
                environment: None,
                busy_units: None,
                crew: None,
                worker: None,
                electric_level: None,
            });
            continue;
        }
        // Recipes taking turns share units, so what's in use is their combined time.
        let shared: Vec<&str> = rows.iter().filter(|(r, _, _)| facility_counts.takes_turns(r)).map(|(r, _, _)| r.name.as_str()).collect();
        let shared_time: f64 = rows.iter().filter(|(r, _, _)| facility_counts.takes_turns(r) && electric_level(&r.name).is_none())
            .map(|(r, _, rate)| rate * r.production_time).sum();
        let mut dispatched = BTreeMap::<&str, (&ProductionItem, f64, f64)>::new();
        for (recipe, _, rate) in rows.iter().filter(|(r, _, _)| facility_counts.dispatch_production(r)) {
            let entry = dispatched.entry(crate::models::base_item_name(&recipe.name)).or_insert((recipe, 0.0, 0.0));
            entry.1 += rate;
            entry.2 += rate * recipe.production_time;
        }
        let dispatched_count = |base: &str, time: f64| {
            if let Some(&count) = exact.continuous_sites.get(&format!("{facility}|{base}")) { return count; }
            let mut sites = BTreeMap::<usize, f64>::new();
            for (name, group, amount) in &exact.fixed_sites {
                if crate::models::base_item_name(name) == base && all[name.as_str()].facility == facility {
                    *sites.entry(*group).or_default() += amount;
                }
            }
            if sites.is_empty() { (time - 1e-6).ceil().max(0.0) as u32 }
            else { sites.values().map(|time| (time - 1e-6).ceil().max(0.0) as u32).sum() }
        };
        let powered: u32 = electric.iter().filter(|((name, _), _)| *name == facility).map(|(_, n)| n).sum();
        let used: u32 = rows.iter().filter(|(r, _, _)| !facility_counts.takes_turns(r) && !facility_counts.dispatch_production(r)
            && electric_level(&r.name).is_none()).map(|(_, u, _)| u).sum::<u32>()
            + ((shared_time - 1e-6).ceil().max(0.0) as u32) + powered
            + dispatched.iter().map(|(base, (_, _, time))| dispatched_count(base, *time)).sum::<u32>();
        let used = used.min(owned);
        for (base, (recipe, rate, time)) in &dispatched {
            coin_items.push(PlanStep {
                item_name: Some((*base).into()), facility: facility.into(),
                facility_count: dispatched_count(base, *time), status: PlanStepStatus::Producing,
                reason: uses_of(recipe), is_grower: grower, cycle_time: Some(time / rate),
                environment: None, busy_units: Some(*time), crew: None, worker: None, electric_level: None,
            });
        }
        for (recipe, units, rate) in rows {
            if facility_counts.dispatch_production(recipe) { continue; }
            let mut reason = uses_of(recipe);
            if facility_counts.takes_turns(recipe) {
                let others: Vec<&str> = shared.iter().copied()
                    .filter(|n| *n != recipe.name && electric_level(n) == electric_level(&recipe.name))
                    .map(crate::models::base_item_name).collect();
                if !others.is_empty() {
                    reason = format!("{reason}; takes turns with {}", others.join(", "));
                }
            }
            if recipe.name.ends_with(crate::models::UNCOVERED_SUFFIX) {
                let base = all.get(crate::models::base_item_name(&recipe.name)).and_then(|i| i.environment.as_deref());
                let speed = base.and_then(crate::models::uncovered_efficiency).unwrap_or(1.0) * 100.0;
                let wants = base.unwrap_or("its environment");
                reason = format!("{reason}; grown without {wants} at {speed:.0}% speed");
            }
            coin_items.push(PlanStep {
                item_name: Some(crate::models::base_item_name(&recipe.name).to_string()),
                facility: facility.to_string(),
                facility_count: units,
                status: PlanStepStatus::Producing,
                reason,
                is_grower: grower,
                cycle_time: Some(recipe.production_time),
                environment: if grower { recipe.environment.clone() } else { None },
                busy_units: Some((rate * recipe.production_time).min(units as f64)),
                crew: recipe.crew,
                worker: crate::models::perfumer_variant(&recipe.name).map(|(_, worker)| worker),
                electric_level: electric_level(&recipe.name),
            });
        }
        if owned > used {
            coin_items.push(PlanStep {
                item_name: None,
                facility: facility.to_string(),
                facility_count: owned - used,
                status: PlanStepStatus::Idle,
                reason: "No further profitable use found".to_string(),
                is_grower: grower,
                cycle_time: None,
                environment: None,
                busy_units: None,
                crew: None,
                worker: None,
                electric_level: None,
            });
        }
    }

    // One income stream per item sold, less the seed costs that went into it (see
    // `seed_costs_by_item`).
    let times = with_active_electric_times(exact, &all);
    let mut income_streams: Vec<PlanProduct> = exact
        .sold
        .iter()
        .filter_map(|(name, &units)| {
            let item = all.get(name.as_str())?;
            // Only what sells for the plan's currency is income; Growth items or Aniipods a plan
            // also makes (for a priority) are counted separately, not as coins.
            if item.sell_currency != currency {
                return None;
            }
            Some(PlanProduct {
                item_name: name.clone(),
                facility: item.facility.clone(),
                sell_value: item.sell_value,
                rate_per_second: units * item.sell_value,
                units_per_second: units,
                lead_time: crate::optimizer::item_lead_time(name, &times, 0),
                total_units: 0.0,
                total_value: 0.0,
            })
        })
        .collect();
    if currency == "coins" {
        let (per_unit, total) = seed_costs_by_item(exact, &all);
        let mut assigned = 0.0;
        for stream in &mut income_streams {
            let cost = stream.units_per_second * per_unit.get(stream.item_name.as_str()).copied().unwrap_or(0.0);
            stream.rate_per_second -= cost;
            assigned += cost;
        }
        // Seeds for anything not sold for coins (a crop only kept for a level-up, say) still come
        // out of the coins; the biggest stream takes them, so the streams add up to the rate.
        let rest = total - assigned;
        if rest > 1e-9 {
            if let Some(biggest) = income_streams.iter_mut().max_by(|a, b| {
                a.rate_per_second.partial_cmp(&b.rate_per_second).unwrap_or(std::cmp::Ordering::Equal)
            }) {
                biggest.rate_per_second -= rest;
            }
        }
    }

    let mut byproduct_rates: Vec<(String, f64, f64)> = Vec::new();
    for (name, &batches) in &exact.recipe_rates {
        let Some(recipe) = all.get(name.as_str()) else { continue };
        if let Some((resource, amount)) = &recipe.byproduct {
            let rate = batches * *amount as f64;
            byproduct_rates.push((resource.clone(), rate, crate::optimizer::item_lead_time(name, &times, 0)));
        }
    }

    if !include_layout {
        return crate::models::ProductionPlan {
            currency:currency.to_string(), rate_per_second:exact.rate_per_second,
            income_streams,coin_items,byproduct_rates,environment_assignments:Vec::new(),
            candidates_evaluated:exact.recipe_rates.len() as u32,trial_solves:exact.nodes,
        };
    }
    // Environment layouts, trimmed to the plots the plan actually uses.
    let mut still_needed: BTreeMap<(String, String), u32> = BTreeMap::new();
    let mut dispatched_env = BTreeMap::<(&str, &str), (&ProductionItem, f64)>::new();
    for (name, &units) in &exact.units {
        if let Some(recipe) = all.get(name.as_str()) {
            if recipe.environment.is_some() {
                if facility_counts.dispatch_production(recipe) {
                    let rate = exact.recipe_rates.get(name).copied().unwrap_or(0.0);
                    dispatched_env.entry((&recipe.facility, crate::models::base_item_name(name)))
                        .or_insert((recipe, 0.0)).1 += rate * recipe.production_time;
                } else if let Some(environment) = &recipe.environment {
                    let entry = still_needed.entry((recipe.facility.clone(), environment.clone())).or_default();
                    *entry = entry.saturating_add(units);
                }
            }
        }
    }
    for (recipe, time) in dispatched_env.values() {
        if let Some(environment) = &recipe.environment {
            let physical = exact.continuous_sites
                .get(&format!("{}|{}", recipe.facility, crate::models::base_item_name(&recipe.name)))
                .copied()
                .unwrap_or_else(|| (time - 1e-6).ceil().max(0.0) as u32);
            let entry = still_needed.entry((recipe.facility.clone(), environment.clone())).or_default();
            *entry = entry.saturating_add(physical);
        }
    }
    let take_matching = |still_needed: &mut BTreeMap<(String, String), u32>, size: f64, mode: &str, mut budget: u32| -> Vec<(String, u32)> {
        let mut taken = Vec::new();
        for ((facility, env), left) in still_needed.iter_mut() {
            if budget == 0 {
                break;
            }
            if env != mode || *left == 0 || facility_footprint(facility) != Some(size) {
                continue;
            }
            let take = budget.min(*left);
            *left -= take;
            budget -= take;
            taken.push((facility.clone(), take));
        }
        taken
    };
    // Overlapping pairs show as one assignment per zone, all in the same frame so the diagram can
    // draw both buildings. Worked out before the buildings standing on their own, so the plots
    // they cover are taken off what those still have to cover.
    let mut pair_assignments: Vec<EnvironmentAssignment> = Vec::new();
    for (pair_id, pair) in exact.pairs.iter().enumerate() {
        // Only what the plan actually grows: a zone whose plots went unused isn't worth drawing,
        // and a pair with nothing in the zone they share is really two separate buildings.
        // Distribute each footprint bucket round-robin across copies so no single copy ever
        // exceeds its per-pair footprint capacity even when same-footprint facilities mix.
        let mut unit_used: Vec<[Vec<(String, u32)>; 3]> = vec![Default::default(); pair.count as usize];
        let used: [Vec<(String, u32)>; 3] = std::array::from_fn(|zone| {
            let Some(mode) = pair.zone_modes[zone].clone() else { return Vec::new() };
            let mut zone_total: Vec<(String, u32)> = Vec::new();
            for (rep_facility, covered) in &pair.zone_covers[zone] {
                let Some(size) = facility_footprint(rep_facility) else { continue };
                let taken = take_matching(&mut still_needed, size, &mode, covered.saturating_mul(pair.count));
                let mut slot = 0usize;
                for (facility, count) in taken {
                    match zone_total.iter_mut().find(|(f, _)| *f == facility) {
                        Some((_, n)) => *n += count,
                        None => zone_total.push((facility.clone(), count)),
                    }
                    for _ in 0..count {
                        let unit = slot % pair.count as usize;
                        slot += 1;
                        let entry = &mut unit_used[unit][zone];
                        match entry.iter_mut().find(|(f, _)| *f == facility) {
                            Some((_, n)) => *n += 1,
                            None => entry.push((facility.clone(), 1)),
                        }
                    }
                }
            }
            zone_total
        });
        let holds = |zone: usize| used[zone].iter().map(|(_, n)| n).sum::<u32>() > 0;
        let sizes = PairSizes::of(&pair.buildings.0, &pair.buildings.1);
        let placements = |plots: Vec<crate::coverage::Placement>| -> Vec<FacilityPlacement> {
            plots.into_iter().map(|p| FacilityPlacement { facility: p.facility, x: p.x, y: p.y, size: p.size }).collect()
        };
        // Standing two buildings a measured distance apart is fiddly, and it only buys anything
        // while all three zones are growing something: with one of them empty the plan wants two
        // temperatures, which two buildings give wherever they stand. So the pair is shown as
        // separate buildings, each set to a zone that is in use, as long as each can be set to
        // the mode it is being given (the shared zone's mode is one of theirs for every pair the
        // plan can build; if some later building breaks that, the pair stands as it is).
        let zones_used: Vec<usize> = (0..3).filter(|&zone| holds(zone)).collect();
        let supports = |building: &String, mode: &String| {
            ENVIRONMENT_BUILDINGS
                .iter()
                .find(|(name, _)| name == building)
                .is_some_and(|(_, modes)| modes.contains(&mode.as_str()))
        };
        let apart: Option<Vec<(usize, &String, String)>> = (zones_used.len() < 3)
            .then(|| {
                let wanted: Vec<(usize, String)> = zones_used
                    .iter()
                    .filter_map(|&zone| pair.zone_modes[zone].clone().map(|mode| (zone, mode)))
                    .collect();
                let buildings = [&pair.buildings.0, &pair.buildings.1];
                // At most two zones are in use, so either order of the two buildings will do.
                [[0, 1], [1, 0]].into_iter().find_map(|order| {
                    wanted
                        .iter()
                        .enumerate()
                        .map(|(i, (zone, mode))| {
                            let building = buildings[order[i]];
                            supports(building, mode).then(|| (*zone, building, mode.clone()))
                        })
                        .collect::<Option<Vec<_>>>()
                })
            })
            .flatten();
        if let Some(apart) = apart {
            let detached: Option<Vec<_>> = apart.into_iter().map(|(zone, building, mode)| {
                let layouts = (0..pair.count as usize).map(|unit|
                    crate::coverage::tidy_layout(building_size(building), &unit_used[unit][zone]).map(placements)
                ).collect::<Option<_>>()?;
                Some(EnvironmentAssignment {
                    building: building.clone(),
                    mode,
                    units: pair.count,
                    covered: used[zone].clone(),
                    layouts,
                    partner: None,
                    zone: None,
                    pair_modes: None,
                    pair_id: None,
                })
            }).collect();
            // A detached building needs placements in its own coordinate frame.
            // Keep the original paired arrangement if a single layout cannot fit.
            if let Some(detached) = detached {
                pair_assignments.extend(detached);
                continue;
            }
        }
        let mut layouts: [Vec<Vec<FacilityPlacement>>; 3] = Default::default();
        for unit in 0..pair.count as usize {
            // Pack using one canonical representative per distinct footprint, then relabel
            // same-footprint placements to the real facilities requested in each zone.
            let mut by_size: BTreeMap<u64, &str> = BTreeMap::new();
            for zone_entries in &unit_used[unit] {
                for (name, _) in zone_entries {
                    if let Some(size) = facility_footprint(name) {
                        by_size.entry(size.to_bits()).or_insert(name.as_str());
                    }
                }
            }
            let mut pack_types: Vec<&str> = by_size.into_values().collect();
            pack_types.sort_by(|a, b| {
                let (fa, fb) = (facility_footprint(a).unwrap_or(0.0), facility_footprint(b).unwrap_or(0.0));
                fb.partial_cmp(&fa).unwrap_or(std::cmp::Ordering::Equal).then(a.cmp(b))
            });
            let counts = std::array::from_fn(|zone| {
                pack_types
                    .iter()
                    .map(|rep| {
                        let size = facility_footprint(rep);
                        unit_used[unit][zone]
                            .iter()
                            .filter(|(f, _)| facility_footprint(f) == size)
                            .map(|(_, n)| *n)
                            .sum()
                    })
                    .collect()
            });
            let packed = crate::coverage::tidy_pair_layout(sizes, &pack_types, pair.offset, &counts)
                .or_else(|| crate::coverage::pair_layout_for(sizes, &pack_types, pair.offset, &counts))
                .unwrap_or_default();
            for (zone, mut plots) in packed.into_iter().enumerate() {
                plots.sort_by(|a, b| a.x.total_cmp(&b.x).then(a.y.total_cmp(&b.y)));
                let mut relabeled = Vec::with_capacity(plots.len());
                let mut labels_by_size: BTreeMap<u64, Vec<String>> = BTreeMap::new();
                for (name, count) in &unit_used[unit][zone] {
                    if let Some(size) = facility_footprint(name) {
                        labels_by_size
                            .entry(size.to_bits())
                            .or_default()
                            .extend(std::iter::repeat_n(name.clone(), *count as usize));
                    }
                }
                let mut cursor: BTreeMap<u64, usize> = BTreeMap::new();
                for mut p in plots {
                    let key = p.size.to_bits();
                    if let Some(labels) = labels_by_size.get(&key) {
                        let idx = cursor.entry(key).or_default();
                        if let Some(name) = labels.get(*idx) {
                            p.facility = name.clone();
                            *idx += 1;
                        }
                    }
                    relabeled.push(p);
                }
                layouts[zone].push(placements(relabeled));
            }
        }
        for zone in 0..3 {
            let (Some(mode), true) = (pair.zone_modes[zone].clone(), holds(zone)) else { continue };
            pair_assignments.push(EnvironmentAssignment {
                building: pair.buildings.0.clone(),
                mode,
                units: pair.count,
                covered: used[zone].clone(),
                layouts: std::mem::take(&mut layouts[zone]),
                partner: Some((pair.buildings.1.clone(), pair.offset.dx, pair.offset.dy)),
                zone: Some(zone as u8),
                pair_modes: Some((pair.modes.0.clone(), pair.modes.1.clone())),
                pair_id: Some(pair_id),
            });
        }
    }

    let environment_assignments: Vec<EnvironmentAssignment> = exact
        .environment
        .iter()
        .map(|env| {
            let mut layouts: Vec<Vec<FacilityPlacement>> = Vec::new();
            let mut covered: Vec<(String, u32)> = Vec::new();
            // Plots closest to the building first, so a building covering fewer plots than its
            // layout holds shows a compact cluster rather than whichever plots came first. Any
            // subset of a non-overlapping layout is still one.
            let center = crate::coverage::building_size(&env.building) / 2.0;
            let mut nearest_first = env.option.layout.clone();
            nearest_first.sort_by(|a, b| {
                let distance = |p: &crate::coverage::Placement| {
                    let (dx, dy) = (p.x + p.size / 2.0 - center, p.y + p.size / 2.0 - center);
                    dx * dx + dy * dy
                };
                distance(a).partial_cmp(&distance(b)).unwrap_or(std::cmp::Ordering::Equal)
            });
            for _ in 0..env.count {
                let mut layout = Vec::new();
                for placement in &nearest_first {
                    let taken = take_matching(&mut still_needed, placement.size, &env.mode, 1);
                    let Some((facility, _)) = taken.into_iter().next() else {
                        continue;
                    };
                    match covered.iter_mut().find(|(f, _)| *f == facility) {
                        Some((_, n)) => *n += 1,
                        None => covered.push((facility.clone(), 1)),
                    }
                    layout.push(FacilityPlacement {
                        facility,
                        x: placement.x,
                        y: placement.y,
                        size: placement.size,
                    });
                }
                // Show a tidy arrangement of the same plots when one fits on whole tiles; the
                // packing's own layout only matters for how many fit, not where they go.
                let mut here: Vec<(String, u32)> = Vec::new();
                for p in &layout {
                    match here.iter_mut().find(|(f, _)| *f == p.facility) {
                        Some((_, n)) => *n += 1,
                        None => here.push((p.facility.clone(), 1)),
                    }
                }
                if let Some(tidy) = crate::coverage::tidy_layout(building_size(&env.building), &here) {
                    layout = tidy
                        .into_iter()
                        .map(|p| FacilityPlacement { facility: p.facility, x: p.x, y: p.y, size: p.size })
                        .collect();
                }
                layouts.push(layout);
            }
            EnvironmentAssignment {
                building: env.building.clone(),
                mode: env.mode.clone(),
                units: env.count,
                covered,
                layouts,
                partner: None,
                zone: None,
                pair_modes: None,
                pair_id: None,
            }
        })
        .filter(|a| !a.covered.is_empty())
        .chain(pair_assignments)
        .collect();

    crate::models::ProductionPlan {
        currency: currency.to_string(),
        rate_per_second: exact.rate_per_second,
        income_streams,
        coin_items,
        byproduct_rates,
        environment_assignments,
        candidates_evaluated: exact.recipe_rates.len() as u32,
        trial_solves: exact.nodes,
    }
}

pub struct MultiStageSpec<'a> {
    pub items: &'a [ProductionItem],
    pub currency: &'a str,
    pub facility_counts: &'a FacilityCounts,
    pub module_levels: &'a ModuleLevels,
    pub floors: Vec<(String, f64)>,
    pub duration_days: f64,
    pub rv_cost: Vec<(String, f64)>,
    pub rv_and_upgrade_coins: f64,
    pub relax_work_posts: bool,
    pub prune_dead_inventory: bool,
}

pub struct ProcStageSpec<'a> {
    pub items: &'a [ProductionItem],
    pub currency: &'a str,
    pub facility_counts: &'a FacilityCounts,
    pub module_levels: &'a ModuleLevels,
    pub floors: Vec<(String, f64)>,
    pub final_coins_per_sec: f64,
    pub max_days: f64,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct MultiStageLpProblem {
    pub lp: String,
    pub variables: usize,
    pub tiebreak: Vec<(usize, f64)>,
    pub stage_var_ranges: Vec<(usize, usize)>,
    pub proc_days_var: Option<usize>,
    pub inventory_vars: Vec<Vec<(String, usize)>>,
    pub coin_inventory_vars: Vec<usize>,
    pub inventory_rows: Vec<Vec<(String, usize)>>,
    pub coin_rows: Vec<usize>,
    pub stage_recipe_vars: Vec<Vec<(String, usize)>>,
    pub variable_keys: Vec<String>,
    pub recipe_options: Vec<(usize, String, String, bool, bool, f64)>,
    pub recipe_variables: Vec<(usize, String)>,
    pub integer_groups: Vec<(String, Vec<(usize, f64)>, u32)>,
}

#[derive(Debug, Clone)]
pub struct MultiStageDecoded {
    pub plans: Vec<ExactPlan>,
    pub carry_out: Vec<Vec<(String, f64)>>,
    pub proc_days: f64,
    pub proc_stock: Vec<(String, f64)>,
    pub objective_coins: f64,
    pub upper_bound_coins: f64,
    pub proven: bool,
}

struct JointStageLayout<'a> {
    stage_models: Vec<StageModel<'a>>,
    proc_model: Option<StageModel<'a>>,
    stage_var_ranges: Vec<(usize, usize)>,
    proc_var_range: Option<(usize, usize)>,
    proc_days_var: Option<usize>,
    inventory_vars: Vec<Vec<(String, usize)>>,
    coin_inventory_vars: Vec<usize>,
    inventory_rows: Vec<Vec<(String, usize)>>,
    coin_rows: Vec<usize>,
    stage_recipe_vars: Vec<Vec<(String, usize)>>,
    objective: Vec<f64>,
    tiebreak: Vec<(usize, f64)>,
    bounds: Vec<(f64, f64)>,
    integer: Vec<bool>,
    constraints: Vec<Constraint>,
}

fn build_joint_layout<'a>(
    stages: &[MultiStageSpec<'a>],
    proc: Option<&ProcStageSpec<'a>>,
    initial_stock: &[(String, f64)],
) -> JointStageLayout<'a> {
    let stage_models: Vec<StageModel<'a>> = stages
        .iter()
        .map(|s| {
            build_model_inner(
                s.items,
                s.currency,
                s.facility_counts,
                s.module_levels,
                Goal::Earn { floors: &s.floors },
                true,
            )
        })
        .collect();
    let proc_model = proc.map(|p| {
        build_model_inner(
            p.items,
            p.currency,
            p.facility_counts,
            p.module_levels,
            Goal::Earn { floors: &p.floors },
            true,
        )
    });

    let mut all_items = std::collections::BTreeSet::<String>::new();
    for (name, _) in initial_stock {
        if name != "coins" {
            all_items.insert(name.clone());
        }
    }
    for (s, sm) in stages.iter().zip(&stage_models) {
        for (name, _) in &s.rv_cost {
            if name != "coins" {
                all_items.insert(name.clone());
            }
        }
        for name in sm.item_balances.keys() {
            all_items.insert(name.clone());
        }
        for name in sm.quest_income.keys() {
            all_items.insert(name.clone());
        }
    }
    if let Some(pm) = &proc_model {
        for name in pm.item_balances.keys() {
            all_items.insert(name.clone());
        }
        for name in pm.quest_income.keys() {
            all_items.insert(name.clone());
        }
    }
    let all_items: Vec<String> = all_items.into_iter().collect();

    let mut objective = Vec::<f64>::new();
    let mut tiebreak = Vec::<(usize, f64)>::new();
    let mut bounds = Vec::<(f64, f64)>::new();
    let mut integer = Vec::<bool>::new();
    let mut constraints = Vec::<Constraint>::new();

    let add_var = |obj: f64, b: (f64, f64), int: bool,
                   objective: &mut Vec<f64>, bounds: &mut Vec<(f64, f64)>, integer: &mut Vec<bool>| -> usize {
        objective.push(obj);
        bounds.push(b);
        integer.push(int);
        objective.len() - 1
    };
    let push_con = |terms: Vec<(usize, f64)>, op: ComparisonOp, rhs: f64, constraints: &mut Vec<Constraint>| {
        let mut merged: BTreeMap<usize, f64> = BTreeMap::new();
        for (v, c) in terms {
            *merged.entry(v).or_default() += c;
        }
        constraints.push((merged.into_iter().filter(|&(_, c)| c != 0.0).collect(), op, rhs));
    };

    let init_map: HashMap<&str, f64> = initial_stock.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let prune_dead = stages.iter().any(|s| s.prune_dead_inventory);

    // Precompute which items can be supplied by stage k and which can be used after stage k.
    // An inventory variable inv<k>:<item> is only ever useful if the item can be supplied by
    // stage k AND is consumed, required by rv_cost, or sellable without sell_cap in a later stage.
    let mut can_supply_by: Vec<std::collections::BTreeSet<String>> = vec![std::collections::BTreeSet::new(); stages.len()];
    let mut future_needed: Vec<std::collections::BTreeSet<String>> = vec![std::collections::BTreeSet::new(); stages.len()];
    if prune_dead {
        let mut cur = std::collections::BTreeSet::<String>::new();
        for (&name, &amt) in &init_map {
            if name != "coins" && amt > 0.0 {
                cur.insert(name.to_string());
            }
        }
        for (k, sm) in stage_models.iter().enumerate() {
            for (name, (bal_terms, _)) in &sm.item_balances {
                if bal_terms.iter().any(|&(_, c)| c > 0.0) {
                    cur.insert(name.clone());
                }
            }
            for (name, &q) in &sm.quest_income {
                if q > 0.0 {
                    cur.insert(name.clone());
                }
            }
            can_supply_by[k] = cur.clone();
        }
        let mut needed = std::collections::BTreeSet::<String>::new();
        if let Some(pm) = &proc_model {
            for (name, (bal_terms, sell_cap)) in &pm.item_balances {
                if bal_terms.iter().any(|&(v, c)| c < 0.0 && (sell_cap.is_none() || !matches!(pm.model.kinds[v], VarKind::Sold(_)))) {
                    needed.insert(name.clone());
                }
            }
        }
        for k in (0..stages.len()).rev() {
            future_needed[k] = needed.clone();
            for (name, amt) in &stages[k].rv_cost {
                if name != "coins" && *amt > 0.0 {
                    needed.insert(name.clone());
                }
            }
            let sm = &stage_models[k];
            for (name, (bal_terms, sell_cap)) in &sm.item_balances {
                if bal_terms.iter().any(|&(v, c)| c < 0.0 && (sell_cap.is_none() || !matches!(sm.model.kinds[v], VarKind::Sold(_)))) {
                    needed.insert(name.clone());
                }
            }
        }
    }

    let mut stage_var_ranges = Vec::with_capacity(stages.len());
    let mut inventory_vars = Vec::with_capacity(stages.len());
    let mut coin_inventory_vars = Vec::with_capacity(stages.len());
    let mut inventory_rows = Vec::with_capacity(stages.len());
    let mut coin_rows = Vec::with_capacity(stages.len());
    let mut stage_recipe_vars = Vec::with_capacity(stages.len() + 1);

    let mut prev_inv: Option<BTreeMap<String, usize>> = None;
    let mut prev_coin_inv: Option<usize> = None;

    for (k, (spec, sm)) in stages.iter().zip(&stage_models).enumerate() {
        let off = objective.len();
        let n = sm.model.objective.len();
        for j in 0..n {
            let is_int = sm.model.integer[j]
                && !(spec.relax_work_posts && matches!(sm.model.kinds[j], VarKind::WorkPost { .. }));
            add_var(0.0, sm.model.bounds[j], is_int, &mut objective, &mut bounds, &mut integer);
        }
        stage_var_ranges.push((off, off + n));
        let r_vars: Vec<(String, usize)> = sm
            .model
            .kinds
            .iter()
            .enumerate()
            .filter_map(|(j, kind)| match kind {
                VarKind::Rate(r) => Some((r.name.clone(), off + j)),
                _ => None,
            })
            .collect();
        stage_recipe_vars.push(r_vars);

        let t_k = spec.duration_days;
        for &(v, c) in &sm.coin_terms {
            objective[off + v] += t_k * c;
        }
        for &(v, w) in &sm.model.tiebreak {
            tiebreak.push((off + v, t_k * w));
        }

        for (terms, op, rhs) in &sm.model.constraints {
            let shifted: Vec<(usize, f64)> = terms.iter().map(|&(v, c)| (off + v, c)).collect();
            push_con(shifted, *op, *rhs, &mut constraints);
        }

        let mut cur_inv = BTreeMap::new();
        let mut cur_inv_vec = Vec::new();
        let mut cur_inv_rows = Vec::new();
        for name in &all_items {
            if !prune_dead {
                let inv_var = add_var(0.0, (0.0, f64::INFINITY), false, &mut objective, &mut bounds, &mut integer);
                cur_inv.insert(name.clone(), inv_var);
                cur_inv_vec.push((name.clone(), inv_var));

                let mut terms = Vec::new();
                let carry_const = if k == 0 {
                    init_map.get(name.as_str()).copied().unwrap_or(0.0) / PACE_UNIT
                } else {
                    terms.push((prev_inv.as_ref().unwrap()[name], 1.0));
                    0.0
                };
                if let Some((bal_terms, sell_cap)) = sm.item_balances.get(name) {
                    for &(v, c) in bal_terms {
                        terms.push((off + v, t_k * c));
                    }
                    if let Some(cap) = sell_cap {
                        let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
                        let cap_terms: Vec<(usize, f64)> = cap.iter().map(|&(v, c)| (off + v, c)).collect();
                        push_con(cap_terms, ComparisonOp::Ge, -quest, &mut constraints);
                    }
                }
                terms.push((inv_var, -1.0));
                let rv_need = LevelUp::amount(&spec.rv_cost, name) / PACE_UNIT;
                let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
                cur_inv_rows.push((name.clone(), constraints.len()));
                push_con(terms, ComparisonOp::Ge, rv_need - carry_const - t_k * quest, &mut constraints);
                continue;
            }
            let mut terms = Vec::new();
            let mut has_carry_in = false;
            let carry_const = if k == 0 {
                let c = init_map.get(name.as_str()).copied().unwrap_or(0.0) / PACE_UNIT;
                if c > 0.0 { has_carry_in = true; }
                c
            } else if let Some(&p_var) = prev_inv.as_ref().and_then(|m| m.get(name)) {
                terms.push((p_var, 1.0));
                has_carry_in = true;
                0.0
            } else {
                0.0
            };
            if let Some((bal_terms, sell_cap)) = sm.item_balances.get(name) {
                for &(v, c) in bal_terms {
                    terms.push((off + v, t_k * c));
                }
                if has_carry_in {
                    if let Some(cap) = sell_cap {
                        let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
                        let cap_terms: Vec<(usize, f64)> = cap.iter().map(|&(v, c)| (off + v, c)).collect();
                        push_con(cap_terms, ComparisonOp::Ge, -quest, &mut constraints);
                    }
                }
            }
            if future_needed[k].contains(name) && can_supply_by[k].contains(name) {
                let inv_var = add_var(0.0, (0.0, f64::INFINITY), false, &mut objective, &mut bounds, &mut integer);
                cur_inv.insert(name.clone(), inv_var);
                cur_inv_vec.push((name.clone(), inv_var));
                terms.push((inv_var, -1.0));
            }
            let rv_need = LevelUp::amount(&spec.rv_cost, name) / PACE_UNIT;
            let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
            let rhs = rv_need - carry_const - t_k * quest;
            if !terms.is_empty() || rhs > 0.0 {
                cur_inv_rows.push((name.clone(), constraints.len()));
                push_con(terms, ComparisonOp::Ge, rhs, &mut constraints);
            }
        }

        let coin_inv_var = add_var(0.0, (0.0, f64::INFINITY), false, &mut objective, &mut bounds, &mut integer);
        let mut coin_terms = Vec::new();
        let carry_coins_const = if k == 0 {
            init_map.get("coins").copied().unwrap_or(0.0) / PACE_UNIT
        } else {
            coin_terms.push((prev_coin_inv.unwrap(), 1.0));
            0.0
        };
        for &(v, c) in &sm.coin_terms {
            coin_terms.push((off + v, t_k * c));
        }
        coin_terms.push((coin_inv_var, -1.0));
        let rv_coins_need = spec.rv_and_upgrade_coins / PACE_UNIT;
        coin_rows.push(constraints.len());
        push_con(
            coin_terms,
            ComparisonOp::Ge,
            rv_coins_need - carry_coins_const + t_k * sm.expense_per_sec,
            &mut constraints,
        );

        inventory_vars.push(cur_inv_vec);
        coin_inventory_vars.push(coin_inv_var);
        inventory_rows.push(cur_inv_rows);
        prev_inv = Some(cur_inv);
        prev_coin_inv = Some(coin_inv_var);
    }

    let mut proc_var_range = None;
    let mut proc_days_var = None;
    if let (Some(p_spec), Some(pm)) = (proc, &proc_model) {
        let t_var = add_var(-p_spec.final_coins_per_sec, (0.0, p_spec.max_days), false, &mut objective, &mut bounds, &mut integer);
        let off_p = objective.len();
        let n_p = pm.model.objective.len();
        for _ in 0..n_p {
            add_var(0.0, (0.0, f64::INFINITY), false, &mut objective, &mut bounds, &mut integer);
        }
        let p_vars: Vec<(String, usize)> = pm
            .model
            .kinds
            .iter()
            .enumerate()
            .filter_map(|(j, kind)| match kind {
                VarKind::Rate(r) => Some((r.name.clone(), off_p + j)),
                _ => None,
            })
            .collect();
        stage_recipe_vars.push(p_vars);
        for &(v, c) in &pm.coin_terms {
            objective[off_p + v] += c;
        }
        for j in 0..n_p {
            let (lo, hi) = pm.model.bounds[j];
            if lo > 0.0 {
                push_con(vec![(off_p + j, 1.0), (t_var, -lo)], ComparisonOp::Ge, 0.0, &mut constraints);
            }
            if hi.is_finite() {
                push_con(vec![(off_p + j, 1.0), (t_var, -hi)], ComparisonOp::Le, 0.0, &mut constraints);
            }
        }
        for (terms, op, rhs) in &pm.model.constraints {
            let mut shifted: Vec<(usize, f64)> = terms.iter().map(|&(v, c)| (off_p + v, c)).collect();
            if *rhs != 0.0 {
                shifted.push((t_var, -*rhs));
            }
            push_con(shifted, *op, 0.0, &mut constraints);
        }
        for name in &all_items {
            let mut terms = Vec::new();
            let mut has_carry_in = false;
            let carry_const = if let Some(pinv) = &prev_inv {
                if let Some(&p_var) = pinv.get(name) {
                    terms.push((p_var, 1.0));
                    has_carry_in = true;
                }
                0.0
            } else {
                let c = init_map.get(name.as_str()).copied().unwrap_or(0.0) / PACE_UNIT;
                if c > 0.0 { has_carry_in = true; }
                c
            };
            if let Some((bal_terms, sell_cap)) = pm.item_balances.get(name) {
                for &(v, c) in bal_terms {
                    terms.push((off_p + v, c));
                }
                if !prune_dead || has_carry_in {
                    if let Some(cap) = sell_cap {
                        let quest = pm.quest_income.get(name).copied().unwrap_or(0.0);
                        let mut cap_terms: Vec<(usize, f64)> = cap.iter().map(|&(v, c)| (off_p + v, c)).collect();
                        if quest != 0.0 {
                            cap_terms.push((t_var, quest));
                        }
                        push_con(cap_terms, ComparisonOp::Ge, 0.0, &mut constraints);
                    }
                }
            }
            let quest = pm.quest_income.get(name).copied().unwrap_or(0.0);
            if quest != 0.0 {
                terms.push((t_var, quest));
            }
            if !terms.is_empty() {
                push_con(terms, ComparisonOp::Ge, -carry_const, &mut constraints);
            }
        }
        let mut coin_terms = Vec::new();
        let carry_coins_const = if let Some(pcinv) = prev_coin_inv {
            coin_terms.push((pcinv, 1.0));
            0.0
        } else {
            init_map.get("coins").copied().unwrap_or(0.0) / PACE_UNIT
        };
        for &(v, c) in &pm.coin_terms {
            coin_terms.push((off_p + v, c));
        }
        if pm.expense_per_sec != 0.0 {
            coin_terms.push((t_var, -pm.expense_per_sec));
        }
        if !coin_terms.is_empty() {
            push_con(coin_terms, ComparisonOp::Ge, -carry_coins_const, &mut constraints);
        }
        proc_var_range = Some((off_p, off_p + n_p));
        proc_days_var = Some(t_var);
    }

    let mut merged_tb = BTreeMap::<usize, f64>::new();
    for (v, w) in tiebreak {
        *merged_tb.entry(v).or_default() += w;
    }
    let tiebreak: Vec<(usize, f64)> = merged_tb.into_iter().filter(|&(_, w)| w != 0.0).collect();
    for &(v, w) in &tiebreak {
        objective[v] -= w;
    }

    JointStageLayout {
        stage_models,
        proc_model,
        stage_var_ranges,
        proc_var_range,
        proc_days_var,
        inventory_vars,
        coin_inventory_vars,
        inventory_rows,
        coin_rows,
        stage_recipe_vars,
        objective,
        tiebreak,
        bounds,
        integer,
        constraints,
    }
}

pub fn write_multi_stage_lp(
    stages: &[MultiStageSpec<'_>],
    proc: Option<&ProcStageSpec<'_>>,
    initial_stock: &[(String, f64)],
) -> MultiStageLpProblem {
    if stages.is_empty() {
        return MultiStageLpProblem::default();
    }
    let layout = build_joint_layout(stages, proc, initial_stock);
    use std::fmt::Write;
    let term = |out: &mut String, c: f64, v: usize| {
        write!(out, " {} {} x{v}", if c < 0.0 { "-" } else { "+" }, c.abs()).unwrap();
    };
    let mut out = String::from("Maximize\n obj:");
    for (v, &c) in layout.objective.iter().enumerate() {
        if c != 0.0 {
            term(&mut out, c, v);
        }
    }
    if !layout.objective.is_empty() && layout.objective.iter().all(|&c| c == 0.0) {
        out.push_str(" + 0 x0");
    }
    out.push_str("\nSubject To\n");
    for (k, (terms, op, rhs)) in layout.constraints.iter().enumerate() {
        let op = match op {
            ComparisonOp::Le => "<=",
            ComparisonOp::Ge => ">=",
            ComparisonOp::Eq => "=",
        };
        write!(out, " c{k}:").unwrap();
        for &(v, c) in terms {
            term(&mut out, c, v);
        }
        if terms.is_empty() {
            out.push(' ');
        }
        writeln!(out, " {op} {rhs}").unwrap();
    }
    out.push_str("Bounds\n");
    for (v, &(lo, hi)) in layout.bounds.iter().enumerate() {
        if hi.is_finite() {
            writeln!(out, " {lo} <= x{v} <= {hi}").unwrap();
        } else {
            writeln!(out, " x{v} >= {lo}").unwrap();
        }
    }
    out.push_str("General\n");
    for (v, &int) in layout.integer.iter().enumerate() {
        if int {
            writeln!(out, " x{v}").unwrap();
        }
    }
    out.push_str("End\n");

    multi_stage_problem_from_layout(out, stages, &layout)
}

fn multi_stage_problem_from_layout(
    lp: String,
    stages: &[MultiStageSpec<'_>],
    layout: &JointStageLayout<'_>,
) -> MultiStageLpProblem {
    let mut variable_keys = vec![String::new(); layout.objective.len()];
    for (k, (sm, spec)) in layout.stage_models.iter().zip(stages).enumerate() {
        let keys = warm_start_keys(&sm.model, spec.items, spec.facility_counts);
        let (lo, _) = layout.stage_var_ranges[k];
        for (i, key) in keys.into_iter().enumerate() {
            if lo + i < variable_keys.len() {
                variable_keys[lo + i] = format!("s{k}:{key}");
            }
        }
    }
    for (k, invs) in layout.inventory_vars.iter().enumerate() {
        for (name, v) in invs {
            if *v < variable_keys.len() {
                variable_keys[*v] = format!("inv{k}:{name}");
            }
        }
    }
    for (k, &v) in layout.coin_inventory_vars.iter().enumerate() {
        if v < variable_keys.len() {
            variable_keys[v] = format!("coin_inv{k}");
        }
    }
    if let Some(v) = layout.proc_days_var {
        if v < variable_keys.len() {
            variable_keys[v] = "proc_days".to_string();
        }
    }

    let mut recipe_options = Vec::new();
    let mut recipe_variables = Vec::new();
    let mut multi_integer_groups = Vec::new();
    for (k, (sm, spec)) in layout.stage_models.iter().zip(stages).enumerate() {
        let (lo, _) = layout.stage_var_ranges[k];
        for (v, kind) in sm.model.kinds.iter().enumerate() {
            match kind {
                VarKind::Rate(r) => {
                    let base = crate::models::base_item_name(&r.name);
                    recipe_options.push((
                        lo + v,
                        format!("s{k}:{base}"),
                        r.facility.clone(),
                        r.raw_materials.is_none() && r.workload.is_some(),
                        electric_level(&r.name).is_some(),
                        r.production_time,
                    ));
                    recipe_variables.push((lo + v, format!("s{k}:{base}")));
                }
                VarKind::Units(r) | VarKind::PooledUnits(r) => {
                    recipe_variables.push((lo + v, format!("s{k}:{}", crate::models::base_item_name(&r.name))));
                }
                VarKind::ContinuousSite { recipe, .. } => {
                    recipe_variables.push((lo + v, format!("s{k}:{}", crate::models::base_item_name(&recipe.name))));
                }
                _ => {}
            }
        }
        for (name, terms, cap) in integer_groups(&sm.model, spec.facility_counts) {
            multi_integer_groups.push((
                format!("s{k}:{name}"),
                terms.into_iter().map(|(v, c)| (lo + v, c)).collect(),
                cap,
            ));
        }
    }

    MultiStageLpProblem {
        lp,
        variables: layout.objective.len(),
        tiebreak: layout.tiebreak.clone(),
        stage_var_ranges: layout.stage_var_ranges.clone(),
        proc_days_var: layout.proc_days_var,
        inventory_vars: layout.inventory_vars.clone(),
        coin_inventory_vars: layout.coin_inventory_vars.clone(),
        inventory_rows: layout.inventory_rows.clone(),
        coin_rows: layout.coin_rows.clone(),
        stage_recipe_vars: layout.stage_recipe_vars.clone(),
        variable_keys,
        recipe_options,
        recipe_variables,
        integer_groups: multi_integer_groups,
    }
}

pub fn write_multi_stage_lp_csr(
    stages: &[MultiStageSpec<'_>],
    proc: Option<&ProcStageSpec<'_>>,
    initial_stock: &[(String, f64)],
) -> Vec<u8> {
    if stages.is_empty() {
        return Vec::new();
    }
    let layout = build_joint_layout(stages, proc, initial_stock);
    let prob = multi_stage_problem_from_layout(String::new(), stages, &layout);
    let meta_json = serde_json::to_string(&prob).unwrap_or_default();
    pack_csr_bytes(&layout.objective, &layout.bounds, &layout.integer, &layout.constraints, &meta_json)
}

pub fn decode_multi_stage_plans(
    stages: &[MultiStageSpec<'_>],
    proc: Option<&ProcStageSpec<'_>>,
    initial_stock: &[(String, f64)],
    values: &[f64],
    proven: bool,
    upper_bound: f64,
) -> Result<MultiStageDecoded, String> {
    if stages.is_empty() {
        return Err("No stages".to_string());
    }
    let layout = build_joint_layout(stages, proc, initial_stock);
    if values.len() < layout.objective.len() {
        return Err(format!("values len {} < layout len {}", values.len(), layout.objective.len()));
    }

    let mut carry_out = Vec::with_capacity(stages.len());
    for (k, inv_vec) in layout.inventory_vars.iter().enumerate() {
        let mut items_out: Vec<(String, f64)> = inv_vec
            .iter()
            .filter_map(|(name, v)| {
                let qty = values[*v] * PACE_UNIT;
                (qty > 1e-3).then(|| (name.clone(), qty))
            })
            .collect();
        let coin_qty = values[layout.coin_inventory_vars[k]] * PACE_UNIT;
        if coin_qty > 1e-3 {
            items_out.push(("coins".to_string(), coin_qty));
        }
        carry_out.push(items_out);
    }

    let mut plans = Vec::with_capacity(stages.len());
    for (k, (spec, sm)) in stages.iter().zip(&layout.stage_models).enumerate() {
        let (start, end) = layout.stage_var_ranges[k];
        let slice = &values[start..end];
        let mut plan = plan_from(&sm.model, 0.0, proven, 1, slice);
        let pace = 1.0 / spec.duration_days;
        plan.pace = Some(pace);
        let carry_in: Vec<(String, f64)> = if k == 0 {
            initial_stock.to_vec()
        } else {
            carry_out[k - 1].clone()
        };
        let mut cost = spec.rv_cost.clone();
        cost.push(("coins".to_string(), spec.rv_and_upgrade_coins));
        let lu = LevelUp {
            cost,
            stock: carry_in,
            future_stock: Vec::new(),
            no_sell_stock: true,
            fixed_pace: Some(pace),
        };
        check_plan_with_workload(
            &plan,
            spec.items,
            spec.currency,
            spec.facility_counts,
            spec.module_levels,
            Some(&lu),
        )
        .map_err(|e| format!("stage {k}: {e}"))?;
        plans.push(plan);
    }

    let proc_days = layout
        .proc_days_var
        .map(|v| values[v].max(0.0))
        .unwrap_or(0.0);
    let proc_stock = carry_out.last().cloned().unwrap_or_default();

    let tiebreak_sum: f64 = layout.tiebreak.iter().map(|&(v, w)| w * values[v]).sum();
    let objective_raw: f64 = layout
        .objective
        .iter()
        .zip(values)
        .map(|(&c, &v)| c * v)
        .sum::<f64>()
        + tiebreak_sum;
    let objective_coins = objective_raw * PACE_UNIT;
    let upper_bound_coins = (upper_bound + tiebreak_sum) * PACE_UNIT;

    let _ = (&layout.proc_model, &layout.proc_var_range);
    Ok(MultiStageDecoded {
        plans,
        carry_out,
        proc_days,
        proc_stock,
        objective_coins,
        upper_bound_coins,
        proven,
    })
}

pub struct PricedStageSpec<'a> {
    pub items: &'a [ProductionItem],
    pub currency: &'a str,
    pub facility_counts: &'a FacilityCounts,
    pub module_levels: &'a ModuleLevels,
    pub floors: Vec<(String, f64)>,
    pub coin_weight: f64,
    pub item_prices: Vec<(String, f64)>,
    pub item_caps: Vec<(String, f64)>,
    pub importable_items: Vec<String>,
    pub min_net_rates: Vec<(String, f64)>,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct PricedStageLpProblem {
    pub lp: String,
    pub variables: usize,
    pub tiebreak: Vec<(usize, f64)>,
    pub variable_keys: Vec<String>,
    pub recipe_options: Vec<(usize, String, String, bool, bool, f64)>,
    pub recipe_variables: Vec<(usize, String)>,
    pub integer_groups: Vec<(String, Vec<(usize, f64)>, u32)>,
}

#[derive(Debug, Clone)]
pub struct PricedStageDecoded {
    pub plan: ExactPlan,
    pub net_rates: Vec<(String, f64)>,
    pub coins_per_sec: f64,
    pub priced_objective: f64,
    pub priced_upper_bound: f64,
    pub proven: bool,
}

fn build_priced_stage_model<'a>(spec: &PricedStageSpec<'a>) -> StageModel<'a> {
    let mut sm = build_model_inner(
        spec.items,
        spec.currency,
        spec.facility_counts,
        spec.module_levels,
        Goal::Earn { floors: &spec.floors },
        true,
    );
    sm.model.objective.fill(0.0);
    for &(v, c) in &sm.coin_terms {
        sm.model.objective[v] += spec.coin_weight * c;
    }
    let price_map: HashMap<&str, f64> = spec.item_prices.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let cap_map: HashMap<&str, f64> = spec.item_caps.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    let importable: std::collections::HashSet<&str> = spec.importable_items.iter().map(String::as_str).collect();
    let min_net_map: HashMap<&str, f64> = spec.min_net_rates.iter().map(|(k, v)| (k.as_str(), *v)).collect();
    for (name, (bal_terms, sell_cap)) in &sm.item_balances {
        let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
        if let Some(cap) = sell_cap {
            sm.model.constrain(cap.clone(), ComparisonOp::Ge, -quest);
        }
        let price = price_map.get(name.as_str()).copied().unwrap_or(0.0);
        let cap = cap_map.get(name.as_str()).copied();
        if price > 0.0 {
            if let Some(cap_rate) = cap.filter(|&c| c > 0.0) {
                let exp_v = sm.model.add(price, (0.0, cap_rate), false, VarKind::Extra);
                let min_rhs = min_net_map.get(name.as_str()).copied().unwrap_or(0.0) - quest;
                let mut terms = bal_terms.clone();
                terms.push((exp_v, -1.0));
                sm.model.constrain(terms, ComparisonOp::Ge, min_rhs);
                continue;
            }
        }
        if price != 0.0 {
            for &(v, c) in bal_terms {
                sm.model.objective[v] += price * c;
            }
        }
        if let Some(&min_net) = min_net_map.get(name.as_str()) {
            sm.model.constrain(bal_terms.clone(), ComparisonOp::Ge, min_net - quest);
        } else if !importable.contains(name.as_str()) {
            sm.model.constrain(bal_terms.clone(), ComparisonOp::Ge, -quest);
        }
    }
    sm.model = sm.model.finish_objective();
    sm
}

pub fn write_priced_stage_lp(spec: &PricedStageSpec<'_>) -> PricedStageLpProblem {
    let sm = build_priced_stage_model(spec);
    let model = &sm.model;
    use std::fmt::Write;
    let term = |out: &mut String, c: f64, v: usize| {
        write!(out, " {} {} x{v}", if c < 0.0 { "-" } else { "+" }, c.abs()).unwrap();
    };
    let mut out = String::from("Maximize\n obj:");
    for (v, &c) in model.objective.iter().enumerate() {
        if c != 0.0 {
            term(&mut out, c, v);
        }
    }
    if !model.objective.is_empty() && model.objective.iter().all(|&c| c == 0.0) {
        out.push_str(" + 0 x0");
    }
    out.push_str("\nSubject To\n");
    for (k, (terms, op, rhs)) in model.constraints.iter().enumerate() {
        let op = match op {
            ComparisonOp::Le => "<=",
            ComparisonOp::Ge => ">=",
            ComparisonOp::Eq => "=",
        };
        write!(out, " c{k}:").unwrap();
        for &(v, c) in terms {
            term(&mut out, c, v);
        }
        if terms.is_empty() {
            out.push(' ');
        }
        writeln!(out, " {op} {rhs}").unwrap();
    }
    out.push_str("Bounds\n");
    for (v, &(lo, hi)) in model.bounds.iter().enumerate() {
        if hi.is_finite() {
            writeln!(out, " {lo} <= x{v} <= {hi}").unwrap();
        } else {
            writeln!(out, " x{v} >= {lo}").unwrap();
        }
    }
    out.push_str("General\n");
    for (v, &int) in model.integer.iter().enumerate() {
        if int {
            writeln!(out, " x{v}").unwrap();
        }
    }
    out.push_str("End\n");

    PricedStageLpProblem {
        lp: out,
        variables: model.objective.len(),
        tiebreak: model.tiebreak.clone(),
        variable_keys: warm_start_keys(model, spec.items, spec.facility_counts),
        recipe_options: model.kinds.iter().enumerate().filter_map(|(v, k)| match k {
            VarKind::Rate(r) => Some((
                v,
                crate::models::base_item_name(&r.name).to_owned(),
                r.facility.clone(),
                r.raw_materials.is_none() && r.workload.is_some(),
                electric_level(&r.name).is_some(),
                r.production_time,
            )),
            _ => None,
        }).collect(),
        recipe_variables: model.kinds.iter().enumerate().filter_map(|(v, k)| match k {
            VarKind::Rate(r) | VarKind::Units(r) => Some((v, crate::models::base_item_name(&r.name).to_owned())),
            VarKind::ContinuousSite { recipe, .. } => Some((v, crate::models::base_item_name(&recipe.name).to_owned())),
            _ => None,
        }).collect(),
        integer_groups: integer_groups(model, spec.facility_counts),
    }
}

pub fn decode_priced_stage_plan(
    spec: &PricedStageSpec<'_>,
    values: &[f64],
    proven: bool,
    upper_bound: f64,
) -> Option<PricedStageDecoded> {
    let sm = build_priced_stage_model(spec);
    if values.len() < sm.model.objective.len() {
        return None;
    }
    let mut plan = plan_from(&sm.model, upper_bound, proven, 1, values);
    plan.pace = Some(1.0);

    let mut all_names = std::collections::BTreeSet::<&str>::new();
    for k in sm.item_balances.keys() {
        all_names.insert(k.as_str());
    }
    for k in sm.quest_income.keys() {
        all_names.insert(k.as_str());
    }
    let mut net_rates = Vec::new();
    let mut stock = Vec::new();
    for name in all_names {
        let prod_net: f64 = sm
            .item_balances
            .get(name)
            .map(|(terms, _)| terms.iter().map(|&(v, c)| c * values[v]).sum())
            .unwrap_or(0.0);
        let quest = sm.quest_income.get(name).copied().unwrap_or(0.0);
        let total = prod_net + quest;
        if total.abs() > 1e-9 {
            net_rates.push((name.to_string(), total));
            if total < -1e-9 {
                stock.push((name.to_string(), (-total) * PACE_UNIT + 1e-2));
            }
        }
    }
    if plan.rate_per_second < sm.expense_per_sec - 1e-9 {
        stock.push((
            "coins".to_string(),
            (sm.expense_per_sec - plan.rate_per_second) * PACE_UNIT + 1e-2,
        ));
    }
    let lu = LevelUp {
        cost: Vec::new(),
        stock,
        future_stock: Vec::new(),
        no_sell_stock: true,
        fixed_pace: Some(1.0),
    };
    check_plan_with_workload(
        &plan,
        spec.items,
        spec.currency,
        spec.facility_counts,
        spec.module_levels,
        Some(&lu),
    )
    .ok()?;

    let tiebreak_sum: f64 = sm.model.tiebreak.iter().map(|&(v, w)| w * values[v]).sum();
    let priced_objective = plan.objective;
    let priced_upper_bound = upper_bound + tiebreak_sum;
    let coins_per_sec = plan.rate_per_second;

    Some(PricedStageDecoded {
        plan,
        net_rates,
        coins_per_sec,
        priced_objective,
        priced_upper_bound,
        proven,
    })
}
