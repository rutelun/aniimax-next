//! Fluid, work-conserving production. Availability is shared by all consumers,
//! never chosen independently for each profitable recipe.
use super::*;

fn variable(model: &mut Model, integer: bool, maximum: f64) -> usize {
    model.add(0.0, (0.0, maximum), integer, VarKind::Extra)
}

/// Availability may fall below one only when the corresponding capacity is
/// exhausted. `remaining` is supply minus consumption, BEFORE optional sales.
fn availability(model: &mut Model, remaining: Vec<(usize, f64)>, constant: f64, maximum: f64) -> usize {
    let factor = variable(model, false, 1.0);
    let depleted = variable(model, true, 1.0);
    model.constrain(vec![(factor, 1.0), (depleted, 1.0)], ComparisonOp::Ge, 1.0);
    let mut terms = remaining;
    terms.push((depleted, maximum));
    model.constrain(terms, ComparisonOp::Le, maximum - constant);
    factor
}

/// Exact binary expansion of integer capacity times a continuous availability.
fn capacity_product(model: &mut Model, bits: &[(usize, f64)], factor: usize) -> Vec<(usize, f64)> {
    bits.iter().map(|&(bit, weight)| {
        let product = variable(model, false, 1.0);
        model.constrain(vec![(product, 1.0), (bit, -1.0)], ComparisonOp::Le, 0.0);
        model.constrain(vec![(product, 1.0), (factor, -1.0)], ComparisonOp::Le, 0.0);
        model.constrain(vec![(product, 1.0), (factor, -1.0), (bit, -1.0)], ComparisonOp::Ge, -1.0);
        (product, weight)
    }).collect()
}

// A rate/allocation can never exceed its physical building's natural rate.
// Prove abundant worker pools cannot saturate, before creating depletion binaries.
fn workload_upper<'a>(model: &Model<'a>, terms: &[(usize,f64)], counts: &FacilityCounts) -> f64 {
    let mut recipes=HashMap::<&str,(&str,&str,f64,u32)>::new();
    let mut independent=0.0;
    let mut add_recipe = |r: &'a ProductionItem, load: f64| {
        let base = crate::models::base_item_name(&r.name);
        let limit = counts.recipe_site_limit(r);
        let entry = recipes.entry(&r.name).or_insert((&r.facility, base, 0.0, limit));
        entry.2 += load;
        entry.3 = entry.3.max(limit);
    };
    for &(v,c) in terms {
        if model.bounds[v].1 <= 0.0 { continue; }
        match &model.kinds[v] {
            VarKind::Rate(r)|VarKind::WorkRoute{recipe:r,..}|VarKind::HaulingStaff{recipe:r,..} =>
                add_recipe(r, c / r.production_time),
            VarKind::Units(r) => add_recipe(r, c),
            VarKind::HaulingPoolMember { level, .. } => {
                for (kv, kind) in model.kinds.iter().enumerate() {
                    if model.bounds[kv].1 <= 0.0 { continue; }
                    if let VarKind::HaulingLevel { recipe, level: l, seconds } = kind {
                        if l == level && *seconds > 0.0 {
                            add_recipe(recipe, (c * *seconds) / recipe.production_time);
                        }
                    }
                }
                for &(recipe, rate_var, seconds) in &model.pooled_hauling_common {
                    if model.bounds[rate_var].1 > 0.0 && seconds > 0.0 {
                        add_recipe(recipe, (c * seconds) / recipe.production_time);
                    }
                }
                for &(recipe, rate_var, l, seconds) in &model.pooled_hauling_direct {
                    if l == *level && model.bounds[rate_var].1 > 0.0 && seconds > 0.0 {
                        add_recipe(recipe, (c * seconds) / recipe.production_time);
                    }
                }
            }
            _ => independent += c * model.bounds[v].1,
        }
    }
    let mut by_facility=HashMap::<&str,HashMap<&str,(f64,u32)>>::new();
    for (_, (facility,base,load,limit)) in recipes {
        if limit == 0 { continue; }
        let entry = by_facility.entry(facility).or_default().entry(base).or_insert((0.0, limit));
        if load > entry.0 { entry.0 = load; }
        entry.1 = entry.1.max(limit);
    }
    let mut total = independent;
    for (facility, map) in by_facility {
        let mut items: Vec<(f64, u32)> = map.into_values().collect();
        items.sort_by(|a, b| b.0.total_cmp(&a.0));
        let mut rem = counts.get_count(facility);
        for (load, limit) in items {
            if rem == 0 { break; }
            let take = rem.min(limit);
            total += load * f64::from(take);
            rem -= take;
        }
    }
    total
}

// Any free eligible worker can take an unassigned support job. Fixed dispatch
// shares instead require every participating worker to sustain its share.
fn pool_availability(model: &mut Model, mut factors: Vec<usize>, relax_reasons: bool) -> usize {
    factors.sort_unstable(); factors.dedup();
    if let Some(&factor)=factors.iter().find(|&&v|model.bounds[v].0==1.0) { return factor; }
    if factors.len()==1 { return factors[0]; }
    let maximum=variable(model,false,if factors.is_empty(){0.0}else{1.0});
    // Convex-hull upper bound for max on the unit cube. Selector binaries
    // alone otherwise permit an artificially large fractional availability.
    let mut envelope=vec![(maximum,1.0)];
    envelope.extend(factors.iter().map(|&factor|(factor,-1.0)));
    model.constrain(envelope,ComparisonOp::Le,0.0);
    let mut reasons=Vec::new();
    for (idx, factor) in factors.iter().copied().enumerate() {
        model.constrain(vec![(maximum,1.0),(factor,-1.0)],ComparisonOp::Ge,0.0);
        if !relax_reasons {
            let chosen=variable(model,idx + 1 < factors.len(),1.0);reasons.push((chosen,1.0));
            model.constrain(vec![(maximum,1.0),(factor,-1.0),(chosen,1.0)],ComparisonOp::Le,1.0);
        }
    }
    if !reasons.is_empty() { model.constrain(reasons,ComparisonOp::Eq,1.0); }
    maximum
}

pub(super) fn constrain<'a>(model: &mut Model<'a>, rates: &[(&'a ProductionItem, usize)],
    sites: &[(&'a ProductionItem, usize)], balances: &BTreeMap<&str, Vec<(usize, f64)>>,
    busy: &[Vec<(usize, f64)>], counts: &FacilityCounts) {
    // Only occupied whole sites participate in the work-conservation equations.
    // Fractional switch reservations are checked by the phase scheduler.
    let checked_sites: Vec<_> = sites.iter().copied().filter(|(recipe, units)|
        model.integer[*units] && model.bounds[*units].1 > 0.0 && counts.checks_continuous_recipe(&recipe.name)
    ).collect();
    let switching = counts.recipe_switching_relaxation();
    if checked_sites.is_empty() { return; }
    let recipes: HashMap<usize, &ProductionItem> = rates.iter().map(|(r,v)|(*v,*r)).collect();
    let resource_sites = if switching { checked_sites.as_slice() } else { rates };
    let ingredients: std::collections::BTreeSet<&str> = resource_sites.iter()
        .filter(|(recipe,_)| counts.checks_continuous_recipe(&recipe.name))
        .flat_map(|(r,_)| r.raw_materials.iter().flatten().map(String::as_str)).collect();
    let mut resources = BTreeMap::new();
    for name in ingredients {
        let terms = balances.get(name).cloned().unwrap_or_default();
        let income = counts.quest_income().get(name).copied().unwrap_or(0.0);
        // Worker/electric variants share the same physical buildings, and OBBT
        // may tighten per-recipe site limits below the total facility count.
        // Bound each facility's max production by greedily packing its highest
        // rate-per-site recipes up to the facility count.
        let mut by_facility = HashMap::<&str, HashMap<&str, (f64, u32)>>::new();
        for (v,c) in terms.iter().filter(|(v,c)| *c > 0.0 && model.bounds[*v].1 > 0.0) {
            if let Some(recipe)=recipes.get(v) {
                let limit = counts.recipe_site_limit(recipe);
                if limit == 0 { continue; }
                let rate_per_site = c / recipe.production_time;
                let base = crate::models::base_item_name(&recipe.name);
                let entry = by_facility.entry(&recipe.facility).or_default()
                    .entry(base).or_insert((0.0, limit));
                if rate_per_site > entry.0 { entry.0 = rate_per_site; }
                entry.1 = entry.1.max(limit);
            }
        }
        let mut max_prod = 0.0;
        for (facility, recipes_map) in by_facility {
            let mut items: Vec<(f64, u32)> = recipes_map.into_values().collect();
            items.sort_by(|a, b| b.0.total_cmp(&a.0));
            let mut rem = counts.get_count(facility);
            for (rate, limit) in items {
                if rem == 0 { break; }
                let take = rem.min(limit);
                max_prod += rate * f64::from(take);
                rem -= take;
            }
        }
        let maximum = income + max_prod;
        resources.insert(name, availability(model, terms, income, maximum.max(1e-9)));
    }
    let uses_seeds = checked_sites.iter().any(|(r,_)| r.season.is_some_and(|s| s.seed_cost > 0.0));
    let season = (!switching || uses_seeds).then(|| season_budget(rates)).flatten().map(|(budget,spent)| {
        let per_second = budget / PACE_UNIT;
        availability(model, spent.into_iter().map(|(v,c)|(v,-c)).collect(), per_second, per_second.max(1e-9))
    });
    let mut workers = HashMap::new();
    if let Some(crew) = counts.crew() {
        for (member, terms) in busy.iter().enumerate() {
            let capacity = crew.members[member].count as f64;
            if terms.is_empty() || capacity == 0.0 { continue; }
            let factor=if workload_upper(model,terms,counts)<capacity-1e-8 {
                model.add(0.0,(1.0,1.0),false,VarKind::Extra)
            } else { availability(model, terms.iter().map(|(v,c)|(*v,-c)).collect(), capacity, capacity) };
            workers.insert(member,factor);
        }
    }
    let mut support_factors=BTreeMap::<Vec<usize>,usize>::new();
    let mut minimum_factors=BTreeMap::<Vec<usize>,usize>::new();
    // All variants draw on the same physical stock of buildings. Their joint
    // capacity times an availability factor bounds their combined workload.
    let mut shared_loads = BTreeMap::<(&str,usize),Vec<(usize,f64)>>::new();
    // The staffing columns exist before availability constraints are added.
    // Index them once instead of scanning a growing model for every variant.
    let mut support_by_recipe = HashMap::<&str,Vec<(String,usize)>>::new();
    let mut crop_workers = BTreeMap::<(String,u32),Vec<usize>>::new();
    let mut pool_hauler_factors = BTreeMap::<u32, Vec<usize>>::new();
    for kind in &model.kinds {
        if let VarKind::HaulingPoolMember { level, member } = kind {
            if let Some(&factor) = workers.get(member) {
                pool_hauler_factors.entry(*level).or_default().push(factor);
            }
        }
    }
    for kind in &model.kinds {
        if let VarKind::HaulingLevel { recipe, level, seconds } = kind {
            if *seconds > 0.0 {
                if let Some(factors) = pool_hauler_factors.get(level) {
                    let entry = support_by_recipe.entry(&recipe.name).or_default();
                    for &factor in factors {
                        entry.push(("Hauling".to_owned(), factor));
                    }
                }
            }
            continue;
        }
        let task = match kind {
            VarKind::HaulingStaff {recipe,member,seconds} if *seconds > 0.0 =>
                Some((*recipe, "Hauling", member)),
            VarKind::WorkRoute {recipe,member,crop:Some((ability,_)),..} =>
                Some((*recipe, ability.as_str(), member)),
            VarKind::CropStaff {ability,level,member,..} if !counts.uses_work_routes() => {
                if let Some(&factor) = workers.get(member) {
                    crop_workers.entry((ability.clone(),*level)).or_default().push(factor);
                }
                None
            }
            _ => None,
        };
        if let Some((recipe,ability,member)) = task {
            if let Some(&factor) = workers.get(member) {
                support_by_recipe.entry(&recipe.name).or_default().push((ability.to_owned(),factor));
            }
        }
    }
    if !pool_hauler_factors.is_empty() {
        let all_pool_factors: Vec<usize> = pool_hauler_factors.values().flatten().copied().collect();
        for &(recipe, _, seconds) in &model.pooled_hauling_common {
            if seconds > 0.0 {
                let entry = support_by_recipe.entry(&recipe.name).or_default();
                for &factor in &all_pool_factors {
                    entry.push(("Hauling".to_owned(), factor));
                }
            }
        }
        for &(recipe, _, level, seconds) in &model.pooled_hauling_direct {
            if seconds > 0.0 {
                if let Some(factors) = pool_hauler_factors.get(&level) {
                    let entry = support_by_recipe.entry(&recipe.name).or_default();
                    for &factor in factors {
                        entry.push(("Hauling".to_owned(), factor));
                    }
                }
            }
        }
    }
    for d in &model.dispatched_work_routes {
        if let Some((ability, _)) = &d.crop {
            if let Some(&factor) = workers.get(&d.member) {
                support_by_recipe.entry(&d.recipe.name).or_default().push((ability.clone(), factor));
            }
        }
    }
    for d in &model.dispatched_hauling {
        if d.seconds > 0.0 {
            if let Some(&factor) = workers.get(&d.member) {
                support_by_recipe.entry(&d.recipe.name).or_default().push(("Hauling".to_owned(), factor));
            }
        }
    }
    // Dispatched worker variants share a site. Index the production rates once
    // and retain their input order when building each site's load constraints.
    let mut rates_by_site = HashMap::<(&str, &str, bool), Vec<_>>::new();
    let site_key = |r: &'a ProductionItem| {
        let dispatched = counts.dispatch_production(r);
        let name = if dispatched { crate::models::base_item_name(&r.name) } else { r.name.as_str() };
        (r.facility.as_str(), name, dispatched)
    };
    for &(recipe, rate) in rates {
        rates_by_site.entry(site_key(recipe)).or_default().push((recipe, rate));
    }
    for (recipe, units) in checked_sites {
        let max = model.bounds[units].1;
        let selected = &rates_by_site[&site_key(recipe)];
        let load: Vec<_> = selected.iter().map(|(r,v)|(*v,r.production_time)).collect();
        let mut base_factors: Vec<usize> = recipe.raw_materials.iter().flatten()
            .filter_map(|name|resources.get(name.as_str()).copied()).collect();
        if recipe.season.is_some_and(|s|s.seed_cost > 0.0) {
            if let Some(factor) = season { base_factors.push(factor); }
        }
        let mut worker_factors: Vec<usize> = Vec::new();
        // Permanent residents produce throughout their occupied shift; their
        // reservation is not a reason for lowering their own production.
        if recipe.raw_materials.is_some() && !counts.crew().is_some_and(|c|c.residents.contains(&recipe.facility)) {
            if counts.dispatch_production(recipe) {
                let policy = counts.dispatch(recipe, "Production").unwrap();
                worker_factors.extend(policy.iter().filter(|p|p.share>0.0)
                    .filter_map(|p|workers.get(&p.member).copied()));
            } else if let Some(member) = recipe.crew {
                if let Some(&factor) = workers.get(&member) { worker_factors.push(factor); }
            }
        }
        let mut support=BTreeMap::<String,Vec<usize>>::new();
        for &(variant,_) in selected {
            for (ability,factor) in support_by_recipe.get(variant.name.as_str()).into_iter().flatten() {
                support.entry(ability.clone()).or_default().push(*factor);
            }
            if !crop_workers.is_empty() {
                if let Some(steps) = counts.grower_steps() {
                    for job in steps.get(&variant.name) {
                        if let Some(pool) = crop_workers.get(&(job.ability.clone(),job.min_level)) {
                            support.entry(job.ability.clone()).or_default().extend(pool);
                        }
                    }
                }
            }
        }
        let relax_reasons = counts.relax_min_reasons();
        for (ability,mut pool) in support {
            if counts.dispatch(recipe,&ability).is_some() { worker_factors.extend(pool); }
            else {
                pool.sort_unstable();pool.dedup();
                let factor=*support_factors.entry(pool.clone()).or_insert_with(||pool_availability(model,pool,relax_reasons));
                worker_factors.push(factor);
            }
        }
        base_factors.retain(|&v|model.bounds[v].0!=1.0);
        base_factors.sort_unstable();
        base_factors.dedup();
        worker_factors.retain(|&v|model.bounds[v].0!=1.0 && !base_factors.contains(&v));
        worker_factors.sort_unstable();
        worker_factors.dedup();
        let mut factors: Vec<usize> = Vec::with_capacity(base_factors.len() + worker_factors.len());
        factors.extend_from_slice(&base_factors);
        factors.extend_from_slice(&worker_factors);
        factors.sort_unstable();
        factors.dedup();
        if factors.is_empty() {
            let mut terms=load; terms.push((units,-1.0));
            model.constrain(terms,ComparisonOp::Eq,0.0);
            continue;
        }
        for &factor in &factors {
            shared_loads.entry((&recipe.facility,factor)).or_default().extend_from_slice(&load);
        }
        let units_int = model.integer[units];
        // A single physical building already supplies the activation binary.
        // Avoid introducing a product column and three product constraints for
        // each ingredient when conditional bounds express the same minimum.
        if max == 1.0 {
            // min(a_i) >= sum(a_i) - (n - 1), gated by the occupied site.
            // This remains valid for every feasible integer solution and stops
            // fractional selector reasons from inventing idle capacity.
            let mut envelope=load.clone();
            envelope.push((units,-1.0));
            envelope.extend(factors.iter().map(|&factor|(factor,-1.0)));
            model.constrain(envelope,ComparisonOp::Ge,-(factors.len() as f64));
            let mut reasons=Vec::new();
            for (idx, factor) in factors.iter().copied().enumerate() {
                let mut upper=load.clone();upper.push((factor,-1.0));
                model.constrain(upper.clone(),ComparisonOp::Le,0.0);
                if factors.len() == 1 {
                    upper.push((units, -1.0));
                    model.constrain(upper, ComparisonOp::Ge, -1.0);
                } else if !relax_reasons {
                    // Since sum(reasons) == units and units is integer, the last
                    // selector is automatically binary from the equality row.
                    let is_int = !units_int || idx + 1 < factors.len();
                    let reason = variable(model, is_int, 1.0);
                    upper.push((reason, -1.0));
                    model.constrain(upper, ComparisonOp::Ge, -1.0);
                    reasons.push((reason, 1.0));
                }
            }
            if factors.len() > 1 && !relax_reasons {
                reasons.push((units,-1.0));
                model.constrain(reasons,ComparisonOp::Eq,0.0);
            }
            continue;
        }
        let get_or_build_min = |model: &mut Model<'a>, cache: &mut BTreeMap<Vec<usize>, usize>, list: Vec<usize>| -> usize {
            if list.len() == 1 { return list[0]; }
            *cache.entry(list.clone()).or_insert_with(|| {
                let minimum = variable(model, false, 1.0);
                let mut envelope = vec![(minimum, 1.0)];
                envelope.extend(list.iter().map(|&factor| (factor, -1.0)));
                model.constrain(envelope, ComparisonOp::Ge, 1.0 - list.len() as f64);
                let mut reasons = Vec::new();
                for (idx, factor) in list.iter().copied().enumerate() {
                    model.constrain(vec![(minimum, 1.0), (factor, -1.0)], ComparisonOp::Le, 0.0);
                    if !relax_reasons {
                        // sum(reasons) == 1 forces the last [0,1] selector to be binary.
                        let reason = variable(model, idx + 1 < list.len(), 1.0);
                        reasons.push((reason, 1.0));
                        model.constrain(vec![(minimum, 1.0), (factor, -1.0), (reason, -1.0)], ComparisonOp::Ge, -1.0);
                    }
                }
                if !relax_reasons {
                    model.constrain(reasons, ComparisonOp::Eq, 1.0);
                }
                minimum
            })
        };
        // Factor shared ingredient/season minimum once across all __by<member> variants
        // of a recipe so each worker variant only needs min(ing_min, worker_factors).
        let minimum = if !relax_reasons && base_factors.len() >= 2 && !worker_factors.is_empty() {
            let ing_min = get_or_build_min(model, &mut minimum_factors, base_factors);
            let mut combined = Vec::with_capacity(1 + worker_factors.len());
            combined.push(ing_min);
            combined.extend_from_slice(&worker_factors);
            combined.sort_unstable();
            combined.dedup();
            get_or_build_min(model, &mut minimum_factors, combined)
        } else {
            get_or_build_min(model, &mut minimum_factors, factors)
        };
        if relax_reasons {
            // During relaxed economic bound / draft / Lagrangian passes, use the valid linear
            // McCormick envelope instead of binary expansion bits per recipe.
            let mut lower = load.clone();
            lower.extend([(units,-1.0),(minimum,-max)]);
            model.constrain(lower,ComparisonOp::Ge,-max);
            let mut upper = load;
            upper.push((minimum,-max));
            model.constrain(upper,ComparisonOp::Le,0.0);
            continue;
        }
        // Bounded binary decomposition: bit weights sum to exactly `max` instead
        // of overshooting up to 2*max-1, tightening the LP relaxation.
        // Because `units` is integer and the smallest bit has weight 1, `b_0 = units - sum(w_i * b_i)`
        // is automatically binary from the equality row and needs no `integer=true`.
        let mut weights = Vec::new();
        let mut rem = max.round() as u32;
        let mut weight = 1u32;
        while rem > 0 {
            let w = weight.min(rem);
            weights.push(w);
            rem -= w;
            weight = weight.saturating_mul(2);
        }
        weights.sort_unstable();
        let mut bits = Vec::with_capacity(weights.len());
        for (idx, w) in weights.into_iter().enumerate() {
            let is_int = !(units_int && idx == 0 && w == 1);
            bits.push((variable(model, is_int, 1.0), f64::from(w)));
        }
        for pair in bits.windows(2) {
            if (pair[0].1 - pair[1].1).abs() < 1e-9 {
                model.constrain(vec![(pair[0].0, 1.0), (pair[1].0, -1.0)], ComparisonOp::Ge, 0.0);
            }
        }
        let mut capacity=bits.clone();capacity.push((units,-1.0));
        model.constrain(capacity,ComparisonOp::Eq,0.0);
        let mut terms=load;
        terms.extend(capacity_product(model,&bits,minimum).into_iter().map(|(v,c)|(v,-c)));
        model.constrain(terms,ComparisonOp::Eq,0.0);
    }
    for ((facility,factor),mut load) in shared_loads {
        if load.len() > 1 {
            load.push((factor,-(counts.get_count(facility) as f64)));
            model.constrain(load,ComparisonOp::Le,0.0);
        }
    }
}
