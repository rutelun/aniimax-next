//! WebAssembly bindings for Aniimax.
//!
//! This module provides JavaScript-accessible functions for the production optimizer.

use serde::{Deserialize, Serialize};
use std::{cell::RefCell, rc::Rc};
use wasm_bindgen::prelude::*;

use crate::models::{FacilityCounts, ModuleLevels, ProductionEfficiency, ProductionItem};

/// Prevent a newly loaded worker from silently using the old throttled model.
#[wasm_bindgen]
pub fn supports_continuous_production() -> bool { true }

/// Refine a complete feasible map without blocking the page's main thread.
#[wasm_bindgen]
pub fn refine_layout(input: &str) -> Result<String, JsValue> {
    crate::fast_layout::refine_json(input).map_err(|error| JsValue::from_str(&error))
}
use crate::optimizer::{
    calculate_efficiencies, calculate_energy_efficiencies, find_best_production_path,
    find_parallel_production_path, find_production_plan_with_progress, find_self_sufficient_path,
    time_to_reach_goal,
};

/// JavaScript-friendly facility configuration.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct JsFacilityConfig {
    #[serde(default)]
    pub count: u32,
    #[serde(default = "default_level")]
    pub level: u32,
}

fn default_level() -> u32 {
    1
}

/// JavaScript-friendly description of the Aniimo working a facility; see
/// [`crate::models::Worker`].
#[derive(Debug, Clone, Deserialize)]
pub struct JsWorker {
    #[serde(default = "default_level")]
    pub suitability: u32,
    #[serde(default)]
    pub personality_bonus: bool,
}

/// Builds [`crate::models::Workers`] from a facility-name -> worker map.
fn workers_from(map: &std::collections::HashMap<String, JsWorker>) -> crate::models::Workers {
    let mut workers = crate::models::Workers::new();
    for (facility, w) in map {
        workers.set(facility, crate::models::Worker::new(w.suitability, w.personality_bonus));
    }
    workers
}

/// JavaScript-friendly module levels configuration.
#[derive(Debug, Clone, Deserialize, Default)]
pub struct JsModuleLevels {
    #[serde(default)]
    pub ecological_module: u32,
    #[serde(default)]
    pub kitchen_module: u32,
    #[serde(default)]
    pub resource_detector: u32,
    #[serde(default)]
    pub crafting_module: u32,
}

/// JavaScript-friendly input for optimization.
///
/// `facilities` maps facility display name (e.g. "Farmland", "Mine"; matching the
/// `facility` field used throughout the Rust data model) to its count/level config. Using a
/// map instead of fixed fields lets the web UI add new facilities (of which the new beta has
/// many) without changing this struct.
#[derive(Debug, Clone, Deserialize)]
pub struct JsOptimizeInput {
    pub target_amount: f64,
    pub currency: String,
    pub energy_self_sufficient: bool,
    pub energy_cost_per_min: f64,
    #[serde(default)]
    pub parallel: bool,
    #[serde(default)]
    pub facilities: std::collections::HashMap<String, JsFacilityConfig>,
    #[serde(default)]
    pub modules: JsModuleLevels,
    /// Aniimo working each facility, keyed by facility name; facilities left out get a level-1
    /// Aniimo without the personality bonus.
    #[serde(default)]
    pub workers: std::collections::HashMap<String, JsWorker>,
}

impl JsOptimizeInput {
    /// Builds a [`FacilityCounts`] from the `facilities` map.
    fn facility_counts(&self) -> FacilityCounts {
        let mut fc = FacilityCounts::new();
        for (name, cfg) in &self.facilities {
            fc.set(name, cfg.count, cfg.level);
        }
        fc
    }
}

/// JavaScript-friendly production step output.
#[derive(Debug, Clone, Serialize)]
pub struct JsProductionStep {
    pub item_name: String,
    pub facility: String,
    pub quantity: u32,
    pub time_seconds: f64,
    pub energy: Option<f64>,
    pub chain_id: Option<u32>,
    /// Optimal facility allocation: Vec<(material_name, batches_needed, facilities_to_allocate)>
    pub facility_allocation: Option<Vec<(String, u32, u32)>>,
}

/// JavaScript-friendly efficiency output.
#[derive(Debug, Clone, Serialize)]
pub struct JsEfficiency {
    pub item_name: String,
    pub facility: String,
    pub facility_level: u32,
    pub profit_per_second: f64,
    pub profit_per_energy: Option<f64>,
    pub total_time_per_unit: f64,
    pub total_energy_per_unit: Option<f64>,
    pub sell_value: f64,
    pub yield_amount: u32,
    pub requires_raw: Option<String>,
}

/// JavaScript-friendly optimization result.
#[derive(Debug, Clone, Serialize)]
pub struct JsOptimizeResult {
    pub success: bool,
    pub error: Option<String>,
    pub steps: Vec<JsProductionStep>,
    pub total_time_seconds: f64,
    pub total_time_formatted: String,
    pub total_energy: Option<f64>,
    pub total_profit: f64,
    pub items_produced: u32,
    pub currency: String,
    pub all_efficiencies: Vec<JsEfficiency>,
    pub is_energy_self_sufficient: bool,
    pub energy_items_produced: Option<u32>,
    pub energy_item_name: Option<String>,
}

impl From<&ProductionEfficiency> for JsEfficiency {
    fn from(eff: &ProductionEfficiency) -> Self {
        JsEfficiency {
            item_name: eff.item.name.clone(),
            facility: eff.item.facility.clone(),
            facility_level: eff.item.facility_level,
            profit_per_second: eff.profit_per_second,
            profit_per_energy: eff.profit_per_energy,
            total_time_per_unit: eff.total_time_per_unit,
            total_energy_per_unit: eff.total_energy_per_unit,
            sell_value: eff.item.sell_value,
            yield_amount: eff.item.yield_amount,
            requires_raw: eff.requires_raw.clone(),
        }
    }
}

/// Format seconds into human-readable time string.
fn format_time(seconds: f64) -> String {
    let total_secs = seconds as u64;
    let hours = total_secs / 3600;
    let minutes = (total_secs % 3600) / 60;
    let secs = total_secs % 60;

    if hours > 0 {
        format!("{}h {}m {}s", hours, minutes, secs)
    } else if minutes > 0 {
        format!("{}m {}s", minutes, secs)
    } else {
        format!("{}s", secs)
    }
}

/// The embedded CSV for a season id (see [`crate::data::SEASON_FILES`]), or `None` for an unknown
/// one. Every entry there needs a line here too, since `include_str!` takes only a literal.
fn embedded_season_csv(id: &str) -> Option<&'static str> {
    match id {
        "starfrost_ode" => Some(include_str!("../data/starfrost_ode.csv")),
        "magical_wonder_night" => Some(include_str!("../data/magical_wonder_night.csv")),
        "harvest_moon_festival" => Some(include_str!("../data/harvest_moon_festival.csv")),
        _ => None,
    }
}

/// A season's recipes, watered like everything else; none for an unknown id.
fn embedded_season_items(id: &str) -> Vec<ProductionItem> {
    let Some(csv) = embedded_season_csv(id) else { return Vec::new() };
    let mut season = crate::data::parse_season(csv).unwrap_or_else(|e| panic!("embedded season {id} is invalid: {e}"));
    crate::models::apply_watering(&mut season);
    season
}

/// Get embedded production data.
/// This embeds the CSV data directly into the WASM binary.
fn get_embedded_items() -> Vec<ProductionItem> {
    thread_local! {
        static ITEMS: Vec<ProductionItem> = parse_embedded_items();
    }
    ITEMS.with(Clone::clone)
}

fn parse_embedded_items() -> Vec<ProductionItem> {
    use csv::ReaderBuilder;

    // Helper to parse module requirement string
    fn parse_module_requirement(req: &Option<String>) -> Option<(String, u32)> {
        req.as_ref().and_then(|s| {
            let s = s.trim();
            if s.is_empty() {
                return None;
            }
            let parts: Vec<&str> = s.split(':').collect();
            if parts.len() == 2 {
                if let Ok(level) = parts[1].parse::<u32>() {
                    return Some((parts[0].to_string(), level));
                }
            }
            None
        })
    }

    // Helper to parse semicolon-separated raw material names
    fn parse_raw_materials(s: &str) -> Vec<String> {
        s.split(';')
            .map(|part| part.trim().to_string())
            .filter(|part| !part.is_empty())
            .collect()
    }

    // Helper to parse semicolon-separated required amounts
    fn parse_required_amounts(s: &str) -> Vec<u32> {
        s.split(';')
            .filter_map(|part| part.trim().parse::<u32>().ok())
            .collect()
    }

    let mut items = Vec::new();

    // Farmland items
    let farmland_data = include_str!("../data/farmland.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(farmland_data.as_bytes());
    for row in rdr.deserialize::<crate::models::FarmlandRow>().flatten() {
        items.push(ProductionItem {
            name: row.name,
            facility: "Farmland".to_string(),
            raw_materials: None,
            required_amount: None,
            cost: Some(row.cost),
            sell_currency: "coins".to_string(),
            sell_value: row.sell_value,
            production_time: row.production_time,
            yield_amount: row.yield_amount,
            energy: row.energy,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: None,
            byproduct: None,
            environment: row.environment,
            season: None,
            crew: None,
        });
    }

    // Woodland items
    let woodland_data = include_str!("../data/woodland.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(woodland_data.as_bytes());
    for row in rdr.deserialize::<crate::models::WoodlandRow>().flatten() {
        let energy = row.energy.and_then(|e| {
            if e == "NULL" { None } else { e.parse().ok() }
        });
        items.push(ProductionItem {
            name: row.name,
            facility: "Woodland".to_string(),
            raw_materials: None,
            required_amount: None,
            cost: Some(row.cost),
            sell_currency: row.sell_currency,
            sell_value: row.sell_value,
            production_time: row.production_time,
            yield_amount: row.yield_amount,
            energy,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: None,
            byproduct: row
                .byproduct_yield
                .map(|amt| ("Wood Blocks".to_string(), amt)),
            environment: row.environment,
            season: None,
            crew: None,
        });
    }

    // Mine items (workload-based; production_time is for a level-1 Aniimo until Workers::apply)
    let mine_data = include_str!("../data/mine.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(mine_data.as_bytes());
    for row in rdr.deserialize::<crate::models::MineralRow>().flatten() {
        items.push(ProductionItem {
            name: row.name,
            facility: "Mine".to_string(),
            raw_materials: None,
            required_amount: None,
            cost: None,
            sell_currency: row.sell_currency,
            sell_value: row.sell_value,
            production_time: crate::models::Worker::default().seconds_for(row.workload, 1, false),
            yield_amount: row.yield_amount,
            energy: None,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: Some(row.workload),
            byproduct: row
                .byproduct_yield
                .map(|amt| ("Mineral Sand".to_string(), amt)),
            environment: row.environment,
            season: None,
            crew: None,
        });
    }

    // Well and the Aniimo material facilities (same CSV shape as Mine; no byproduct)
    for (facility, data) in [
        ("Well", include_str!("../data/well.csv")),
        ("Tidewhisper Sandcastle", include_str!("../data/tidewhisper_sandcastle.csv")),
        ("Dewy House", include_str!("../data/dewy_house.csv")),
        ("Nimbus Bed", include_str!("../data/nimbus_bed.csv")),
        ("Starfall Hammock", include_str!("../data/starfall_hammock.csv")),
        ("Floral Windmill", include_str!("../data/floral_windmill.csv")),
    ] {
        let mut rdr = ReaderBuilder::new()
            .trim(csv::Trim::All)
            .from_reader(data.as_bytes());
        for row in rdr.deserialize::<crate::models::MineralRow>().flatten() {
            items.push(ProductionItem {
                name: row.name,
                facility: facility.to_string(),
                raw_materials: None,
                required_amount: None,
                cost: None,
                sell_currency: row.sell_currency,
                sell_value: row.sell_value,
                production_time: crate::models::Worker::default().seconds_for(row.workload, 1, false),
                yield_amount: row.yield_amount,
                energy: None,
                facility_level: row.facility_level,
                module_requirement: parse_module_requirement(&row.module_requirement),
                workload: Some(row.workload),
                byproduct: None,
                environment: row.environment,
                season: None,
                crew: None,
            });
        }
    }

    // Carousel Mill items
    let carousel_data = include_str!("../data/carousel_mill.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(carousel_data.as_bytes());
    for row in rdr.deserialize::<crate::models::ProcessingRowWithEnergy>().flatten() {
        let raw_mats = parse_raw_materials(&row.raw_materials);
        let req_amounts = parse_required_amounts(&row.required_amount);
        let production_time = row
            .workload
            .map(|w| crate::models::Worker::default().seconds_for(w, 1, false))
            .or(row.production_time)
            .expect("row must have either workload or production_time");
        items.push(ProductionItem {
            name: row.name,
            facility: "Carousel Mill".to_string(),
            raw_materials: Some(raw_mats),
            required_amount: Some(req_amounts),
            cost: None,
            sell_currency: row
                .sell_currency
                .clone()
                .unwrap_or_else(|| "coins".to_string()),
            sell_value: row.sell_value,
            production_time,
            yield_amount: 1,
            energy: row.energy,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: row.workload,
            byproduct: None,
            environment: None,
            season: None,
            crew: None,
        });
    }

    // Jukebox Dryer items
    let jukebox_data = include_str!("../data/jukebox_dryer.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(jukebox_data.as_bytes());
    for row in rdr.deserialize::<crate::models::ProcessingRowWithEnergy>().flatten() {
        let raw_mats = parse_raw_materials(&row.raw_materials);
        let req_amounts = parse_required_amounts(&row.required_amount);
        let production_time = row
            .workload
            .map(|w| crate::models::Worker::default().seconds_for(w, 1, false))
            .or(row.production_time)
            .expect("row must have either workload or production_time");
        items.push(ProductionItem {
            name: row.name,
            facility: "Jukebox Dryer".to_string(),
            raw_materials: Some(raw_mats),
            required_amount: Some(req_amounts),
            cost: None,
            sell_currency: row
                .sell_currency
                .clone()
                .unwrap_or_else(|| "coins".to_string()),
            sell_value: row.sell_value,
            production_time,
            yield_amount: 1,
            energy: row.energy,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: row.workload,
            byproduct: None,
            environment: None,
            season: None,
            crew: None,
        });
    }

    // Claw Game Cooker items
    let claw_data = include_str!("../data/claw_game_cooker.csv");
    let mut rdr = ReaderBuilder::new()
        .trim(csv::Trim::All)
        .from_reader(claw_data.as_bytes());
    for row in rdr.deserialize::<crate::models::ProcessingRowWithEnergy>().flatten() {
        let raw_mats = parse_raw_materials(&row.raw_materials);
        let req_amounts = parse_required_amounts(&row.required_amount);
        let production_time = row
            .workload
            .map(|w| crate::models::Worker::default().seconds_for(w, 1, false))
            .or(row.production_time)
            .expect("row must have either workload or production_time");
        items.push(ProductionItem {
            name: row.name,
            facility: "Claw Game Cooker".to_string(),
            raw_materials: Some(raw_mats),
            required_amount: Some(req_amounts),
            cost: None,
            sell_currency: row
                .sell_currency
                .clone()
                .unwrap_or_else(|| "coins".to_string()),
            sell_value: row.sell_value,
            production_time,
            yield_amount: 1,
            energy: row.energy,
            facility_level: row.facility_level,
            module_requirement: parse_module_requirement(&row.module_requirement),
            workload: row.workload,
            byproduct: None,
            environment: None,
            season: None,
            crew: None,
        });
    }

    // Processors sharing the no-energy CSV layout
    for (facility, data) in [
        ("Crafting Table", include_str!("../data/crafting_table.csv")),
        ("Simmering Pot", include_str!("../data/simmering_pot.csv")),
        ("Phonolfactory Table", include_str!("../data/phonolfactory_table.csv")),
        ("Bouncy Brew Keg", include_str!("../data/bouncy_brew_keg.csv")),
        ("Blazing Stove", include_str!("../data/blazing_stove.csv")),
        ("Pickling Jar", include_str!("../data/pickling_jar.csv")),
        ("Joy Wheel Loom", include_str!("../data/joy_wheel_loom.csv")),
        ("Woodworking Bench", include_str!("../data/woodworking_bench.csv")),
        ("Chimney Kiln", include_str!("../data/chimney_kiln.csv")),
        ("Dance Pad Polisher", include_str!("../data/dance_pad_polisher.csv")),
        ("Aniipod Maker", include_str!("../data/aniipod_maker.csv")),
    ] {
        let mut rdr = ReaderBuilder::new()
            .trim(csv::Trim::All)
            .from_reader(data.as_bytes());
        for row in rdr.deserialize::<crate::models::ProcessingRowNoEnergy>().flatten() {
            let raw_mats = parse_raw_materials(&row.raw_materials);
            let req_amounts = parse_required_amounts(&row.required_amount);
            let production_time = row
                .workload
                .map(|w| crate::models::Worker::default().seconds_for(w, 1, false))
                .or(row.production_time)
                .expect("row must have either workload or production_time");
            items.push(ProductionItem {
                name: row.name,
                facility: facility.to_string(),
                raw_materials: Some(raw_mats),
                required_amount: Some(req_amounts),
                cost: None,
                sell_currency: row
                    .sell_currency
                    .clone()
                    .unwrap_or_else(|| "coins".to_string()),
                sell_value: row.sell_value,
                production_time,
                yield_amount: row.yield_amount.unwrap_or(1),
                energy: None,
                facility_level: row.facility_level,
                module_requirement: parse_module_requirement(&row.module_requirement),
                workload: row.workload,
                byproduct: None,
                environment: None,
                season: None,
                crew: None,
            });
        }
    }

    // Only facilities verified against the full release are embedded; see `crate::data::load_all_data`.

    crate::models::apply_watering(&mut items);
    items
}

/// Run the production optimizer with the given configuration.
///
/// Takes a JSON string input and returns a JSON string result.
#[wasm_bindgen]
pub fn optimize(input_json: &str) -> String {
    let input: JsOptimizeInput = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(e) => {
            return serde_json::to_string(&JsOptimizeResult {
                success: false,
                error: Some(format!("Invalid input: {}", e)),
                steps: vec![],
                total_time_seconds: 0.0,
                total_time_formatted: "0s".to_string(),
                total_energy: None,
                total_profit: 0.0,
                items_produced: 0,
                currency: String::new(),
                all_efficiencies: vec![],
                is_energy_self_sufficient: false,
                energy_items_produced: None,
                energy_item_name: None,
            })
            .unwrap_or_default();
        }
    };

    let facility_counts = input.facility_counts();

    let module_levels = ModuleLevels {
        ecological_module: input.modules.ecological_module,
        kitchen_module: input.modules.kitchen_module,
        resource_detector: input.modules.resource_detector,
        crafting_module: input.modules.crafting_module,
    };

    let mut items = get_embedded_items();
    workers_from(&input.workers).apply(&embedded_aniimo_requirements(), &mut items);

    let efficiencies = calculate_efficiencies(&items, &input.currency, &facility_counts, &module_levels);

    if efficiencies.is_empty() {
        return serde_json::to_string(&JsOptimizeResult {
            success: false,
            error: Some(format!(
                "No items found that produce {} with current facility levels.",
                input.currency
            )),
            steps: vec![],
            total_time_seconds: 0.0,
            total_time_formatted: "0s".to_string(),
            total_energy: None,
            total_profit: 0.0,
            items_produced: 0,
            currency: input.currency,
            all_efficiencies: vec![],
            is_energy_self_sufficient: false,
            energy_items_produced: None,
            energy_item_name: None,
        })
        .unwrap_or_default();
    }

    let all_efficiencies: Vec<JsEfficiency> = efficiencies.iter().map(JsEfficiency::from).collect();

    // Choose optimization mode
    let path_result = if input.energy_self_sufficient && input.energy_cost_per_min > 0.0 {
        // Energy self-sufficient mode
        let energy_efficiencies = calculate_energy_efficiencies(&items, &facility_counts, &module_levels);
        find_self_sufficient_path(
            &efficiencies,
            &energy_efficiencies,
            input.target_amount,
            input.energy_cost_per_min,
            &facility_counts,
        )
    } else if input.parallel {
        // Cross-facility parallel production mode
        // Compare parallel vs single-facility approach, use whichever is faster
        let parallel_path = find_parallel_production_path(
            &efficiencies,
            input.target_amount,
            &facility_counts,
        );
        let single_path = find_best_production_path(
            &efficiencies,
            input.target_amount,
            false,
            0.0,
            &facility_counts,
        );
        
        match (parallel_path, single_path) {
            (Some(p), Some(s)) => {
                // Use the faster approach
                if p.total_time <= s.total_time {
                    Some(p)
                } else {
                    Some(s)
                }
            }
            (Some(p), None) => Some(p),
            (None, Some(s)) => Some(s),
            (None, None) => None,
        }
    } else {
        // Simple time optimization (ignore energy)
        find_best_production_path(
            &efficiencies,
            input.target_amount,
            false,
            0.0,
            &facility_counts,
        )
    };

    match path_result {
        Some(path) => {
            let steps: Vec<JsProductionStep> = path
                .steps
                .iter()
                .map(|s| JsProductionStep {
                    item_name: s.item_name.clone(),
                    facility: s.facility.clone(),
                    quantity: s.quantity,
                    time_seconds: s.time,
                    energy: s.energy,
                    chain_id: s.chain_id,
                    facility_allocation: s.facility_allocation.clone(),
                })
                .collect();

            serde_json::to_string(&JsOptimizeResult {
                success: true,
                error: None,
                steps,
                total_time_seconds: path.total_time,
                total_time_formatted: format_time(path.total_time),
                total_energy: path.total_energy,
                total_profit: path.total_profit,
                items_produced: path.items_produced,
                currency: path.currency,
                all_efficiencies,
                is_energy_self_sufficient: path.is_energy_self_sufficient,
                energy_items_produced: path.energy_items_produced,
                energy_item_name: path.energy_item_name,
            })
            .unwrap_or_default()
        }
        None => {
            let error_msg = if input.energy_self_sufficient {
                "Cannot achieve energy self-sufficiency with current setup. Try increasing facility counts or reducing energy cost."
            } else {
                "Could not find a valid production path."
            };
            serde_json::to_string(&JsOptimizeResult {
                success: false,
                error: Some(error_msg.to_string()),
                steps: vec![],
                total_time_seconds: 0.0,
                total_time_formatted: "0s".to_string(),
                total_energy: None,
                total_profit: 0.0,
                items_produced: 0,
                currency: input.currency,
                all_efficiencies,
                is_energy_self_sufficient: false,
                energy_items_produced: None,
                energy_item_name: None,
            })
            .unwrap_or_default()
        }
    }
}

fn default_currency() -> String {
    "coins".to_string()
}

fn default_true() -> bool {
    true
}

/// JavaScript-friendly input for the plan solver; everything needed to know the best achievable
/// rate and facility plan, with no goal amount (see [`JsGoalInput`] for that).
#[derive(Debug, Clone, Deserialize)]
pub struct JsPlanInput {
    /// Continuous active recipes; false retains the relaxed economic upper bound.
    #[serde(default)]
    pub always_running: bool,
    #[serde(default)]
    pub always_running_recipes: Option<Vec<String>>,
    #[serde(default)]
    pub restrict_to_checked_recipes: bool,
    #[serde(default)]
    pub recipe_site_limits: std::collections::HashMap<String,u32>,
    #[serde(default)]
    pub relax_pair_coverage: bool,
    #[serde(default)]
    pub relax_env_coverage: Option<bool>,
    #[serde(default)]
    pub relax_work_posts: bool,
    #[serde(default)]
    pub relax_crew_units: bool,
    #[serde(default)]
    pub prune_slower_electric: bool,
    #[serde(default)]
    pub compact_dispatch: bool,
    #[serde(default)]
    pub relax_min_reasons: bool,
    /// `"coins"` (matches `ProductionItem::sell_currency`), or a byproduct
    /// pseudo-currency target: `"wood_blocks"`/`"mineral_sand"`; see
    /// `crate::optimizer::byproduct_resource_name`.
    #[serde(default = "default_currency")]
    pub currency: String,
    /// Maps facility name to a LIST of owned tiers, e.g. `"Farmland": [{count: 5, level: 3},
    /// {count: 4, level: 5}]` for 5 plots upgraded to level 3 and 4 more upgraded to level 5;
    /// see `crate::models::FacilityCounts`'s doc comment for why a player owning a facility type
    /// at mixed levels needs more than one `(count, level)` pair. The overwhelmingly common case
    /// of "all owned at one level" is just a one-element list.
    #[serde(default)]
    pub facilities: std::collections::HashMap<String, Vec<JsFacilityConfig>>,
    #[serde(default)]
    pub modules: JsModuleLevels,
    /// Aniimo working each facility, keyed by facility name; facilities left out get a level-1
    /// Aniimo without the personality bonus. Ignored when `aniimo` is set.
    #[serde(default)]
    pub workers: std::collections::HashMap<String, JsWorker>,
    /// `"minimum"`, `"best"` or `"custom"`: plan for that [`crate::models::AniimoSetup`] and
    /// report which Aniimo each row needs (see [`JsPlanStep::aniimo`]). `"custom"` takes the
    /// Aniimo from `workers`, facility by facility. `"roster"` plans with the Aniimo in `roster`
    /// instead (see [`crate::models::Crew`]).
    #[serde(default)]
    pub aniimo: Option<String>,
    /// The Aniimo the player has, for `"roster"`.
    #[serde(default)]
    pub roster: Option<JsRoster>,
    /// With `"best"`, the ability level the player has of each ability, e.g. `{"Earth": 4,
    /// "Leisure": 3}`. Aniimo level up by ability, so a player can have a level-4 one for the
    /// Mine and only a level-3 one for the Starfall Hammock. Anything left out falls back to
    /// [`crate::models::MAX_ANIIMO_LEVEL`], and the game's own ceiling applies either way (see
    /// [`crate::models::max_level_for`]).
    #[serde(default)]
    pub aniimo_levels: std::collections::HashMap<String, u32>,
    /// With `"best"`, whether to assume each facility's preferred personality bonus (+20%).
    #[serde(default = "default_true")]
    pub best_personalities: bool,
    /// See `crate::optimizer::find_production_plan`'s doc comment on `prioritize_byproducts`;
    /// defaults to `true` (checked by default in the UI) since Wood Blocks/Mineral Sand can be a
    /// real in-game constraint players can't just buy their way around.
    #[serde(default = "default_true")]
    pub prioritize_byproducts: bool,
    /// Set for the level-up strategy: the next RV level-up's cost and what's in stock. The exact
    /// planner then finds the soonest level-up, earning as much as it leaves room for.
    #[serde(default)]
    pub level_up: Option<crate::exact::LevelUp>,
    /// Report this RV target against a finished plan, without adding it to the solver's goals.
    #[serde(default)]
    pub level_up_preview: Option<crate::exact::LevelUp>,
    /// Recurring raw resources from quests, in items per day, independent of RV stock.
    #[serde(default)]
    pub quest_income_per_day: std::collections::BTreeMap<String, f64>,
    /// Uniform daily Home Coin expenses, in coins per day.
    #[serde(default)]
    pub daily_coin_expense: f64,
    /// Recipes the plan may not use, for comparing against a plan someone suggests. Not on the page.
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub include_recipes: Option<Vec<String>>,
    #[serde(default)]
    pub include_variants: Option<Vec<String>>,
    /// What to maximize, in order, before earning `currency` with what's left: each of "coins",
    /// "aniimo_exp", "aniipods", "Wood Blocks" and "Mineral Sand", made as much as the ones
    /// before it allow.
    #[serde(default)]
    pub priorities: Vec<String>,
    #[serde(default)]
    pub crop_variety: bool,
    /// The season whose recipes plans may use, by id (e.g. `"magical_wonder_night"`; see
    /// [`crate::data::SEASON_FILES`]), or `None` outside one. Its points are the priority
    /// `"season_points"` (see [`crate::models::SEASON_POINTS`]).
    #[serde(default)]
    pub season: Option<String>,
    /// During the season, the most of its currency (e.g. Weird Jelly Beans) a day the player can
    /// spend on seeds; `None` for no limit.
    #[serde(default)]
    pub season_currency_per_day: Option<f64>,
    /// Minimum active plots by crop name, for the active season.
    #[serde(default)]
    pub season_crop_minimums: std::collections::BTreeMap<String, u32>,
    #[serde(default)]
    pub electricity: Option<crate::power::Electricity>,
    /// RV level for automatic E-mode. Absent when the checkbox is off.
    #[serde(default)]
    pub e_mode_rv: Option<u32>,
    #[serde(default)]
    pub max_working_aniimo: Option<u32>,
    #[serde(default)]
    pub fixed_homeland: Option<crate::models::FixedHomeland>,
    /// Internal candidate-only relaxation, never an executable schedule.
    #[serde(default)]
    pub recipe_switching_relaxation: bool,
    #[serde(default)]
    pub recipe_switching_facilities: Vec<String>,
    #[serde(default)]
    pub recipe_switching_normal_only: bool,
    /// Base recipe names that must stay manual (non-electric) instead of taking E-mode,
    /// so only the bottleneck tier(s) use fast manual workers while other tiers keep E-mode.
    #[serde(default)]
    pub recipe_switching_normal_recipes: Vec<String>,
    /// Base recipe names whose electric variant is capped at 1 unit (e.g. #1 manual Fire 4/Art 4
    /// + #2 E-mode overflow on the same Tier-1 recipe instead of hiring a second manual worker).
    #[serde(default)]
    pub recipe_switching_max_electric_one: Vec<String>,
}

/// The player's Aniimo, and what the page knows of the facilities they work (see
/// [`crate::models::Crew`]).
#[derive(Debug, Clone, Default, Deserialize)]
pub struct JsRoster {
    pub members: Vec<JsRosterAniimo>,
    #[serde(default)]
    pub movement_seconds: f64,
    #[serde(default)]
    pub movement_by_member: std::collections::BTreeMap<usize, f64>,
    #[serde(default)]
    pub dispatch: std::collections::BTreeMap<String, Vec<crate::models::DispatchAssignment>>,
    #[serde(default)]
    pub hauling_seconds: std::collections::BTreeMap<String, f64>,
    #[serde(default)]
    pub hauling_default_seconds: f64,
    /// Facilities whose Aniimo lives there, e.g. the Tidewhisper Sandcastle.
    #[serde(default)]
    pub residents: Vec<String>,
    /// The ability each environment building needs of its Aniimo, e.g. `{"Heat Furnace": "Fire"}`.
    #[serde(default)]
    pub environment: std::collections::BTreeMap<String, String>,
    /// The personality each facility rewards, e.g. `{"Mine": "Playful"}`.
    #[serde(default)]
    pub personalities: std::collections::BTreeMap<String, String>,
}

/// One kind of Aniimo on the roster: `{"count": 2, "abilities": {"Fire": 3, "Hauling": 3},
/// "personalities": ["Energetic", "Nimble", "Faithful", "Playful"]}`.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct JsRosterAniimo {
    pub count: u32,
    pub abilities: std::collections::BTreeMap<String, u32>,
    #[serde(default)]
    pub personalities: Vec<String>,
    #[serde(default)]
    pub family: Option<String>,
    #[serde(default)]
    pub locked_facilities: Vec<String>,
}

impl JsRoster {
    fn crew(&self) -> crate::models::Crew {
        crate::models::Crew {
            members: self
                .members
                .iter()
                .map(|m| crate::models::RosterAniimo {
                    count: m.count,
                    abilities: m.abilities.clone(),
                    personalities: m.personalities.clone(),
                    family: m.family.clone(),
                    locked_facilities: m.locked_facilities.clone(),
                })
                .collect(),
            assumed_from: None,
            residents: self.residents.iter().cloned().collect(),
            environment: self.environment.clone(),
            personalities: self.personalities.clone(),
        }
    }
}

impl JsPlanInput {
    /// Builds a [`FacilityCounts`] from the `facilities` map.
    fn facility_counts(&self) -> FacilityCounts {
        if let Some(layout) = &self.fixed_homeland {
            return FacilityCounts::from_fixed_homeland(layout.clone());
        }
        let mut fc = FacilityCounts::new();
        for (name, tiers) in &self.facilities {
            fc.set_tiers(name, tiers.iter().map(|t| (t.count, t.level)).collect());
        }
        fc
    }
}

/// JavaScript-friendly single-product row within a plan's facility-plan table. A facility that
/// splits its capacity across multiple items appears as multiple rows sharing the same `facility`
/// name, one per item; see `crate::models::PlanStep`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsPlanStep {
    /// `None` unless `status` is "producing".
    pub item_name: Option<String>,
    pub facility: String,
    pub facility_count: u32,
    /// One of "producing", "nothing_available", "not_needed", "idle".
    pub status: String,
    pub reason: String,
    /// Whether this facility grows/mines something, as opposed to processing ingredients.
    pub is_grower: bool,
    /// Seconds per production cycle, when Producing; `None` otherwise.
    pub cycle_time: Option<f64>,
    /// The growing environment this row's item needs ("Cool"/"Warm"/"Freeze"/"Scorching"/
    /// "Adequate"), if any; see `crate::models::PlanStep::environment`.
    pub environment: Option<String>,
    /// The Aniimo this row's recipe needs under the plan's Aniimo setup; only set on producing
    /// rows of Aniimo-worked facilities, and only when the plan was made for a setup.
    #[serde(default)]
    pub aniimo: Option<JsAniimo>,
    /// See `crate::models::PlanStep::busy_units`.
    #[serde(default)]
    pub busy_units: Option<f64>,
    /// The Aniimo work this row creates under the plan's Aniimo setup, one entry per ability;
    /// empty when the plan wasn't made for a setup or the row produces nothing.
    #[serde(default)]
    pub aniimo_tasks: Vec<JsAniimoTask>,
    /// When planning with the player's roster, which member works this row (an index into the
    /// roster sent in [`JsPlanInput::roster`]).
    #[serde(default)]
    pub crew: Option<usize>,
    #[serde(default)]
    pub electric_level: Option<u32>,
}

/// Aniimo work a plan row creates for one ability: how many Aniimo of that ability and level it
/// keeps busy on average.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsAniimoTask {
    pub ability: String,
    pub level: u32,
    pub personality_bonus: bool,
    pub busy: f64,
    /// The growing jobs behind this task, e.g. `["Sowing", "Collecting"]`. Those read as the job
    /// itself across every crop rather than a line per plot; empty for a worked facility.
    #[serde(default)]
    pub jobs: Vec<String>,
}

/// Recipes not yet checked in game, embedded in the web build; see `data/unverified.csv`.
fn embedded_unverified() -> Vec<(String, String)> {
    crate::data::parse_unverified(include_str!("../data/unverified.csv")).expect("embedded unverified.csv is valid")
}

/// A recipe a plan relies on that hasn't been checked in game yet.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsUnverified {
    pub facility: String,
    pub item_name: String,
}

/// The Farmland/Woodland Aniimo jobs embedded in the web build; see `data/grower_steps.csv`.
fn embedded_grower_steps() -> crate::models::GrowerSteps {
    thread_local! {
        static STEPS: crate::models::GrowerSteps = crate::data::parse_grower_steps(include_str!("../data/grower_steps.csv"))
            .expect("embedded grower_steps.csv is valid").with_watering();
    }
    STEPS.with(Clone::clone)
}

/// The Aniimo work one producing row creates. A worked facility keeps one Aniimo busy per busy
/// unit (every unit, for gatherers like the Mine, which never wait on ingredients). A crop or tree
/// needs each of its jobs done once per harvest by whichever Aniimo has the ability; those jobs
/// accept any level, so they're counted at their minimum level under either setup.
fn aniimo_tasks_for(
    step: &crate::models::PlanStep,
    setup: &crate::models::AniimoSetup,
    requirements: &crate::models::AniimoRequirements,
    grower_steps: &crate::models::GrowerSteps,
) -> Vec<JsAniimoTask> {
    use crate::models::{PlanStepStatus, Worker};
    let Some(item) = step.item_name.as_deref() else {
        return Vec::new();
    };
    if step.status != PlanStepStatus::Producing {
        return Vec::new();
    }
    if step.electric_level.is_some() {
        return Vec::new();
    }
    if let Some((ability, _)) = requirements.get(item) {
        let worker = step.worker.unwrap_or_else(|| requirements.worker_for_at(item, &step.facility, setup));
        return vec![JsAniimoTask {
            ability: ability.to_string(),
            level: worker.suitability,
            personality_bonus: worker.personality_bonus,
            busy: step.busy_units.unwrap_or(step.facility_count as f64),
            jobs: Vec::new(),
        }];
    }
    let Some(cycle_time) = step.cycle_time.filter(|t| *t > 0.0) else {
        return Vec::new();
    };
    let harvests_per_second = step.busy_units.unwrap_or(step.facility_count as f64) / cycle_time;
    let mut tasks: Vec<JsAniimoTask> = Vec::new();
    for job in grower_steps.get(item) {
        let level = job.min_level;
        let busy = harvests_per_second * Worker::new(level, false).seconds_for(job.workload, level, true);
        match tasks.iter_mut().find(|t| t.ability == job.ability) {
            Some(task) => {
                task.level = task.level.max(level);
                task.busy += busy;
                if !task.jobs.contains(&job.step) {
                    task.jobs.push(job.step.clone());
                }
            }
            None => tasks.push(JsAniimoTask {
                ability: job.ability.clone(),
                level,
                personality_bonus: false,
                busy,
                jobs: vec![job.step.clone()],
            }),
        }
    }
    tasks
}

/// The Aniimo a plan row needs: its ability, ability level, and whether the plan assumes the
/// facility's personality bonus.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsAniimo {
    pub ability: String,
    pub level: u32,
    pub personality_bonus: bool,
}

/// The Aniimo requirements embedded in the web build; see `data/aniimo_requirements.csv`.
fn embedded_aniimo_requirements() -> crate::models::AniimoRequirements {
    thread_local! {
        static REQUIREMENTS: crate::models::AniimoRequirements = crate::data::parse_aniimo_requirements(include_str!("../data/aniimo_requirements.csv"))
            .expect("embedded aniimo_requirements.csv is valid");
    }
    REQUIREMENTS.with(Clone::clone)
}

fn aniimo_setup_from(
    name: &str,
    levels: &std::collections::HashMap<String, u32>,
    workers: &std::collections::HashMap<String, JsWorker>,
    best_personalities: bool,
) -> Option<crate::models::AniimoSetup> {
    // The web app tacks the abilities it is planning below level 4 onto the name, so each Best
    // gets worked out and kept apart; the levels themselves arrive in `aniimo_levels`.
    let name = name.split(':').next().unwrap_or(name);
    match name {
        "minimum" => Some(crate::models::AniimoSetup::Minimum),
        "custom" => Some(crate::models::AniimoSetup::PerFacility(workers_from(workers))),
        // "best" plans for the levels the player says they have, the top level where they
        // haven't said; "best3" holds everything to level 3.
        "best" | "best3" => {
            let default = if name == "best3" { 3 } else { crate::models::MAX_ANIIMO_LEVEL };
            let mut wanted = crate::models::AniimoLevels::all(default);
            wanted.personality_bonus = best_personalities;
            wanted.by_ability = levels.iter().map(|(a, l)| (a.clone(), *l)).collect();
            Some(crate::models::AniimoSetup::Best(wanted))
        }
        _ => None,
    }
}

fn status_str(status: crate::models::PlanStepStatus) -> &'static str {
    match status {
        crate::models::PlanStepStatus::Producing => "producing",
        crate::models::PlanStepStatus::NothingAvailable => "nothing_available",
        crate::models::PlanStepStatus::NotNeeded => "not_needed",
        crate::models::PlanStepStatus::Idle => "idle",
    }
}

fn status_from_str(status: &str) -> crate::models::PlanStepStatus {
    match status {
        "producing" => crate::models::PlanStepStatus::Producing,
        "not_needed" => crate::models::PlanStepStatus::NotNeeded,
        "idle" => crate::models::PlanStepStatus::Idle,
        _ => crate::models::PlanStepStatus::NothingAvailable,
    }
}

impl From<crate::models::PlanStep> for JsPlanStep {
    fn from(s: crate::models::PlanStep) -> Self {
        JsPlanStep {
            item_name: s.item_name,
            facility: s.facility,
            facility_count: s.facility_count,
            status: status_str(s.status).to_string(),
            reason: s.reason,
            is_grower: s.is_grower,
            cycle_time: s.cycle_time,
            environment: s.environment,
            aniimo: None,
            busy_units: s.busy_units,
            aniimo_tasks: Vec::new(),
            crew: s.crew,
            electric_level: s.electric_level,
        }
    }
}

impl From<JsPlanStep> for crate::models::PlanStep {
    fn from(s: JsPlanStep) -> Self {
        crate::models::PlanStep {
            item_name: s.item_name,
            facility: s.facility,
            facility_count: s.facility_count,
            status: status_from_str(&s.status),
            reason: s.reason,
            is_grower: s.is_grower,
            cycle_time: s.cycle_time,
            environment: s.environment,
            busy_units: s.busy_units,
            worker: s.aniimo.map(|w| crate::models::Worker::new(w.level, w.personality_bonus)),
            crew: s.crew,
            electric_level: s.electric_level,
        }
    }
}

/// JavaScript-friendly item-level production breakdown entry; see `crate::models::PlanProduct`.
/// Doubles as the rate-only form (in `JsProductionPlan::income_streams`, `total_units`/
/// `total_value` left at `0.0`) and the totals-filled form (in `JsGoalResult::products`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsPlanProduct {
    pub item_name: String,
    pub facility: String,
    pub sell_value: f64,
    pub rate_per_second: f64,
    pub units_per_second: f64,
    pub lead_time_seconds: f64,
    pub total_units: f64,
    pub total_value: f64,
    /// Season points per unit sold (see [`crate::models::SeasonTerms::points`]); 0 outside a season.
    #[serde(default)]
    pub points: f64,
}

impl From<crate::models::PlanProduct> for JsPlanProduct {
    fn from(p: crate::models::PlanProduct) -> Self {
        JsPlanProduct {
            item_name: p.item_name,
            facility: p.facility,
            sell_value: p.sell_value,
            rate_per_second: p.rate_per_second,
            units_per_second: p.units_per_second,
            lead_time_seconds: p.lead_time,
            total_units: p.total_units,
            total_value: p.total_value,
            points: 0.0,
        }
    }
}

impl From<JsPlanProduct> for crate::models::PlanProduct {
    fn from(p: JsPlanProduct) -> Self {
        crate::models::PlanProduct {
            item_name: p.item_name,
            facility: p.facility,
            sell_value: p.sell_value,
            rate_per_second: p.rate_per_second,
            units_per_second: p.units_per_second,
            lead_time: p.lead_time_seconds,
            total_units: p.total_units,
            total_value: p.total_value,
        }
    }
}

/// JavaScript-friendly form of `crate::models::FacilityPlacement`; one facility's exact position
/// around a single environment building, for the frontend's layout diagram.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsFacilityPlacement {
    pub facility: String,
    pub x: f64,
    pub y: f64,
    pub size: f64,
}

impl From<crate::models::FacilityPlacement> for JsFacilityPlacement {
    fn from(p: crate::models::FacilityPlacement) -> Self {
        JsFacilityPlacement { facility: p.facility, x: p.x, y: p.y, size: p.size }
    }
}

impl From<JsFacilityPlacement> for crate::models::FacilityPlacement {
    fn from(p: JsFacilityPlacement) -> Self {
        crate::models::FacilityPlacement { facility: p.facility, x: p.x, y: p.y, size: p.size }
    }
}

/// One facility type's total covered plot count within a `JsEnvironmentAssignment`; a named
/// struct rather than a raw tuple for JSON friendliness, matching the rest of this module's style.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsFacilityCoverage {
    pub facility: String,
    pub count: u32,
}

/// JavaScript-friendly form of `crate::models::EnvironmentAssignment`; how an owned environment
/// building (Heat Furnace/Cooling Unit/Sunlamp) is configured.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsEnvironmentAssignment {
    pub building: String,
    pub mode: String,
    pub units: u32,
    pub covered: Vec<JsFacilityCoverage>,
    pub layouts: Vec<Vec<JsFacilityPlacement>>,
    /// Set when this zone belongs to two overlapping buildings: the other building's name, then
    /// how many tiles along and up it sits from this one.
    #[serde(default)]
    pub partner: Option<(String, u32, u32)>,
    /// Which zone of the pair: 0 the first building's own, 1 the overlap, 2 the second's.
    #[serde(default)]
    pub zone: Option<u8>,
    /// What each of the pair is set to, e.g. `("Scorching", "Cool")`.
    #[serde(default)]
    pub pair_modes: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pair_id: Option<usize>,
}

impl From<crate::models::EnvironmentAssignment> for JsEnvironmentAssignment {
    fn from(a: crate::models::EnvironmentAssignment) -> Self {
        JsEnvironmentAssignment {
            building: a.building,
            mode: a.mode,
            units: a.units,
            partner: a.partner,
            zone: a.zone,
            pair_modes: a.pair_modes,
            pair_id: a.pair_id,
            covered: a
                .covered
                .into_iter()
                .map(|(facility, count)| JsFacilityCoverage { facility, count })
                .collect(),
            layouts: a
                .layouts
                .into_iter()
                .map(|building_layout| building_layout.into_iter().map(Into::into).collect())
                .collect(),
        }
    }
}

impl From<JsEnvironmentAssignment> for crate::models::EnvironmentAssignment {
    fn from(a: JsEnvironmentAssignment) -> Self {
        crate::models::EnvironmentAssignment {
            building: a.building,
            mode: a.mode,
            units: a.units,
            partner: a.partner,
            zone: a.zone,
            pair_modes: a.pair_modes,
            pair_id: a.pair_id,
            covered: a.covered.into_iter().map(|c| (c.facility, c.count)).collect(),
            layouts: a
                .layouts
                .into_iter()
                .map(|building_layout| building_layout.into_iter().map(Into::into).collect())
                .collect(),
        }
    }
}

/// JavaScript-friendly, round-trippable form of `crate::models::ProductionPlan`; the JS caller
/// holds on to this after [`find_production_plan`] and passes it back unmodified as part of
/// [`JsGoalInput`] to [`time_to_reach_goal`], without ever needing to re-run the facility-
/// allocation solve just because the goal amount changed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsProductionPlan {
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recipe_switching_candidate: bool,
    /// Exact coefficients for independent scheduling; not itself a certificate.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub schedule_sources: Vec<JsScheduleSource>,
    pub success: bool,
    pub error: Option<String>,
    pub currency: String,
    /// Combined steady-state rate (currency units/sec); the headline "your rate" number.
    pub rate_per_second: f64,
    /// One entry per owned facility, all running simultaneously.
    pub coin_items: Vec<JsPlanStep>,
    /// One entry per item the plan produces, totals left at `0.0` until a goal is known.
    pub income_streams: Vec<JsPlanProduct>,
    /// `(resource_name, rate_per_second, lead_time_seconds)` triples; see
    /// `crate::models::ProductionPlan::byproduct_rates`.
    pub byproduct_rates: Vec<(String, f64, f64)>,
    /// How each owned environment building is configured; see
    /// `crate::models::ProductionPlan::environment_assignments`.
    pub environment_assignments: Vec<JsEnvironmentAssignment>,
    /// See `crate::models::ProductionPlan::candidates_evaluated`.
    pub candidates_evaluated: u32,
    /// See `crate::models::ProductionPlan::trial_solves`.
    pub trial_solves: u32,
    /// Set when the exact planner made this plan: whether it's proven to be the best possible.
    #[serde(default)]
    pub proven_optimal: Option<bool>,
    /// Set when the exact planner made this plan: the most any plan could earn.
    #[serde(default)]
    pub upper_bound: Option<f64>,
    /// Recipes this plan produces that haven't been checked in game yet (see
    /// `data/unverified.csv`), so the page can say what its numbers rest on.
    #[serde(default)]
    pub unverified: Vec<JsUnverified>,
    /// Set for a level-up plan: how long the level-up takes.
    #[serde(default)]
    pub level_up: Option<JsLevelUpReport>,
    #[serde(default)]
    pub level_up_preview: Option<JsLevelUpReport>,
    /// What the plan makes of each priority it was asked for, in order.
    #[serde(default)]
    pub priorities: Vec<JsPriority>,
    /// During the season, its points per second from everything the plan sells.
    #[serde(default)]
    pub season_points: Option<f64>,
    /// With the player's roster, `[building, member, share of its day]` for each environment
    /// building kind a member staffs.
    #[serde(default)]
    pub staffing: Vec<(String, usize, f64)>,
    /// Assumed roster pools, as `[member index, ability, level, capacity]`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assumed_aniimo: Vec<(usize, String, u32, u32, Option<String>)>,
    #[serde(default)]
    pub power_used: Option<f64>,
    #[serde(default)]
    pub power_generators: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub power_generator_levels: Vec<(u32, u32)>,
    /// RV's maximum generator tier for each eligible Lightning level, zero for ineligible operators.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub generator_tiers_by_lightning: Vec<u32>,
    /// Wattage of a generator on this plan's grid for Lightning levels 1 through 4.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub generator_watts_by_lightning: Vec<f64>,
    #[serde(default)]
    pub power_generated: Option<u32>,
    #[serde(default)]
    pub crop_staffing: bool,
    /// Crop task capacity actually reserved by the solver: ability, required level, member, days/day.
    #[serde(default)]
    pub crop_assignments: Vec<(String, u32, usize, f64)>,
    /// Task routes retain their local workplace or mobile walking cost for per-copy scheduling.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roster_routes: Vec<JsRosterRoute>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub roster_dispatch: std::collections::BTreeMap<String, Vec<crate::models::DispatchAssignment>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roster_posts: Vec<(String, usize, f64)>,
    #[serde(default)]
    pub movement_staffing: Vec<(usize, f64)>,
    /// Local workplaces per roster pool, used to count the copies needed on the plan.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub workplace_anchors: Vec<(usize, u32)>,
    #[serde(default)]
    pub hauling_staffing: Vec<(usize, f64)>,
    /// Independently checked days of non-delivery work per roster pool.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roster_workload: Vec<f64>,
    /// Item, facility, member, visits/hour, whether this is crop work.
    #[serde(default)]
    pub mobile_work: Vec<(String, String, usize, f64, bool)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fixed_site_jobs: Vec<JsFixedSiteJob>,
}

/// Candidate-only effective recipes, including background production.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsScheduleSource {
    pub id: String,
    pub item: String,
    pub facility: String,
    pub facility_level: u32,
    pub cycle: f64,
    pub rate: f64,
    pub crew: Option<usize>,
    pub electric_level: Option<u32>,
    pub turns: bool,
    pub inputs: Vec<(String, u32)>,
    pub outputs: Vec<(String, u32)>,
    pub hauling_seconds: Vec<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsRosterRoute {
    member: usize,
    item: String,
    facility: String,
    station: Option<String>,
    jobs: Vec<(String, f64)>,
    visits: f64,
    job_rate: f64,
    walking: f64,
    local_plots: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsFixedSiteJob {
    group: usize,
    item: String,
    units: f64,
    rate: f64,
    cycle: f64,
    crew: Option<usize>,
    electric_level: Option<u32>,
    turns: bool,
}

/// What a plan makes of one priority.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsPriority {
    /// "coins", "aniimo_exp", "aniipods", "Wood Blocks", "Mineral Sand" or "season_points".
    pub target: String,
    pub per_second: f64,
    /// For a currency other than coins, the items that make it and how many of each per second,
    /// e.g. `[["growth_flower", 0.00093]]` behind Aniimo EXP.
    pub items: Vec<(String, f64)>,
    /// `[per second, seconds until the first batch]` for everything making it (see
    /// [`crate::exact::target_streams`]), so a goal counts each one's wait; empty for coins.
    #[serde(default)]
    pub streams: Vec<(f64, f64)>,
}

/// How long a level-up plan takes to cover the level-up's cost.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsLevelUpReport {
    /// Seconds until everything is in stock, or `None` if this plan cannot cover a cost.
    pub seconds: Option<f64>,
    /// One entry per thing the level-up costs.
    pub requirements: Vec<JsLevelUpRequirement>,
    /// Anything else left over when it's ready (unprocessed Wood Blocks or Mineral Sand, a lower
    /// tier), as `(item, amount)`.
    #[serde(default)]
    pub leftovers: Vec<(String, f64)>,
}

/// One cost of a level-up and how the plan covers it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsLevelUpRequirement {
    /// `"coins"` or an item name.
    pub name: String,
    pub need: f64,
    pub have: f64,
    /// Made per second (for coins, earned).
    pub per_second: f64,
    /// Seconds until there's enough; 0 if the stock already covers it, `None` if never.
    pub seconds: Option<f64>,
}

fn empty_production_plan(success: bool, error: Option<String>) -> JsProductionPlan {
    JsProductionPlan {
        recipe_switching_candidate: false,
        schedule_sources: Vec::new(),
        success,
        error,
        currency: default_currency(),
        rate_per_second: 0.0,
        coin_items: vec![],
        income_streams: vec![],
        byproduct_rates: vec![],
        environment_assignments: vec![],
        candidates_evaluated: 0,
        trial_solves: 0,
        proven_optimal: None,
        upper_bound: None,
        unverified: vec![],
        level_up: None,
        level_up_preview: None,
        priorities: vec![],
        season_points: None,
        staffing: Vec::new(),
        assumed_aniimo: Vec::new(),
        power_used: None,
        power_generators: 0,
        power_generator_levels: Vec::new(),
        generator_tiers_by_lightning: Vec::new(),
        generator_watts_by_lightning: Vec::new(),
        power_generated: None,
        crop_staffing: false,
        crop_assignments: Vec::new(),
        roster_routes: Vec::new(),
        roster_dispatch: Default::default(),
        roster_posts: Vec::new(),
        movement_staffing: Vec::new(),
        workplace_anchors: Vec::new(),
        hauling_staffing: Vec::new(),
        roster_workload: Vec::new(),
        mobile_work: Vec::new(),
        fixed_site_jobs: Vec::new(),
    }
}

impl JsProductionPlan {
    /// Reconstructs the `crate::models::ProductionPlan` this was serialized from, for feeding
    /// back into `crate::optimizer::time_to_reach_goal`.
    fn into_plan(self) -> crate::models::ProductionPlan {
        crate::models::ProductionPlan {
            currency: self.currency,
            rate_per_second: self.rate_per_second,
            income_streams: self.income_streams.into_iter().map(Into::into).collect(),
            coin_items: self.coin_items.into_iter().map(Into::into).collect(),
            byproduct_rates: self.byproduct_rates,
            environment_assignments: self.environment_assignments.into_iter().map(Into::into).collect(),
            candidates_evaluated: self.candidates_evaluated,
            trial_solves: self.trial_solves,
        }
    }
}

/// Solve for the best achievable production plan; no goal amount needed.
///
/// Takes a JSON string input ([`JsPlanInput`]) and returns a JSON string result
/// ([`JsProductionPlan`]). See [`crate::optimizer::find_production_plan`] for the algorithm.
///
/// `on_progress`, if given, is called with the solver's real, running trial-solve count after
/// every trial solve throughout the whole pipeline (see
/// [`crate::optimizer::find_production_plan_with_progress`]); this is genuine solve progress, not
/// a value simulated independently of the actual computation, so the caller (`web/worker.js`) can
/// forward it to the main thread for a real progress bar. Since this function itself already runs
/// off the main thread (called from a Web Worker; see `web/worker.js`), calling back into JS here
/// doesn't block anything else from rendering.
#[wasm_bindgen]
pub fn find_plan(input_json: &str, on_progress: Option<js_sys::Function>) -> String {
    let prepared = match PreparedInput::from_json(input_json, false) {
        Ok(p) => p,
        Err(error) => return error,
    };
    if prepared.crew.is_some() || prepared.facility_counts.power().is_some() || !prepared.facility_counts.season_crop_minimums().is_empty() {
        return serde_json::to_string(&empty_production_plan(false, Some("This setup requires the exact planner.".into())))
            .unwrap_or_default();
    }

    // `js_sys::Function::call1` takes `&JsValue` for both the `this` receiver and the argument;
    // errors (e.g. the JS callback itself throwing) are deliberately swallowed with `let _ =`,
    // since a broken progress callback shouldn't be able to abort the actual calculation.
    let report: Option<Box<dyn Fn(u32)>> = on_progress.map(|f| {
        Box::new(move |count: u32| {
            let _ = f.call1(&JsValue::NULL, &JsValue::from(count));
        }) as Box<dyn Fn(u32)>
    });
    let report_ref: Option<&dyn Fn(u32)> = report.as_deref();

    match find_production_plan_with_progress(
        &prepared.items,
        &prepared.input.currency,
        &prepared.facility_counts,
        &prepared.module_levels,
        prepared.input.prioritize_byproducts,
        report_ref,
    ) {
        Some(plan) => {
            // The backup planner tracks raw byproducts. Processed material rates need the exact planner.
            let preview = prepared.input.level_up_preview.as_ref()
                .filter(|_| {
                    plan.currency == "coins"
                        && prepared.facility_counts.get_count("Woodworking Bench") == 0
                        && prepared.facility_counts.get_count("Chimney Kiln") == 0
                })
                .map(|target| {
                    let net = crate::models::BYPRODUCT_ITEMS.into_iter().map(|(resource, item)| {
                        let rate = plan.byproduct_rates.iter()
                            .filter(|(name, _, _)| name == resource)
                            .map(|(_, rate, _)| rate)
                            .sum();
                        (item.to_string(), rate)
                    }).collect();
                    let coin_net = plan.rate_per_second - prepared.facility_counts.daily_coin_expense() / crate::exact::PACE_UNIT;
                    level_up_report(coin_net, &net, &prepared.items, target, None)
                });
            let mut js = prepared.to_js(plan, None);
            js.level_up_preview = preview;
            serde_json::to_string(&js).unwrap_or_default()
        }
        None => no_plan(),
    }
}

/// Cycle lengths for a material draft. The final model still checks every
/// proposed worker, recipe variant and electric tier at its requested rate.
#[wasm_bindgen]
pub fn material_recipe_cycles(input_json: &str) -> String {
    let Ok(prepared) = prepare_exact_input(input_json) else { return "[]".into() };
    let cycles: Vec<_> = prepared.items.iter()
        .filter(|r| prepared.facility_counts.takes_turns(r))
        .map(|r| (&r.name, r.production_time))
        .collect();
    serde_json::to_string(&cycles).unwrap_or_default()
}

/// With "prioritize byproducts" on, the exact planner first finds the most of each byproduct the
/// facilities can make: one model per byproduct, `[{"resource", "lp", "variables", "tiebreak"}]` (see
/// [`exact_problem`] for the format). The caller solves each and passes
/// `[[resource, most per second], ...]` to [`exact_problem`] and [`exact_plan`] as the floors.
/// Empty when byproducts aren't prioritized.
#[wasm_bindgen]
pub fn exact_byproduct_problems(input_json: &str) -> String {
    let Ok(prepared) = prepare_exact_input(input_json) else { return "[]".to_string() };
    if !prepared.input.prioritize_byproducts || prepared.input.currency != "coins" || prepared.input.level_up.is_some() {
        return "[]".to_string();
    }
    let problems: Vec<serde_json::Value> = crate::exact::byproducts(&prepared.items)
        .iter()
        .map(|resource| {
            let problem = crate::exact::write_lp(
                &prepared.items,
                &prepared.input.currency,
                &prepared.facility_counts,
                &prepared.module_levels,
                crate::exact::Goal::MostOf(resource),
            );
            let mut value = serde_json::to_value(&problem).expect("an exact model has serializable fields");
            value.as_object_mut().expect("LpProblem serializes to an object")
                .insert("resource".to_string(), serde_json::json!(resource));
            value
        })
        .collect();
    serde_json::Value::Array(problems).to_string()
}

/// The model for the most of one priority `target` (see [`JsPlanInput::priorities`]) this
/// homeland can make while keeping every floor in `stage_json` (the priorities before it):
/// `{"lp", "variables", "tiebreak"}` as in [`exact_problem`]. The caller solves it and adds
/// `[target, per second]` to the floors for the next priority and the final coin solve. With a
/// level-up pace in the stage (the season's points during a level-up), it keeps that pace too,
/// coins paying for the level-up (see [`crate::exact::Goal::MostWhileLevelingUp`]).
#[wasm_bindgen]
pub fn exact_priority_problem(input_json: &str, stage_json: &str, target: &str) -> String {
    let stage: JsStage = serde_json::from_str(stage_json).unwrap_or_default();
    let lp = match prepare_exact_input(input_json) {
        Ok(prepared) => match (&prepared.input.level_up, stage.pace) {
            _ if target == "level_up" => {
                let Some(level_up) = prepared.input.level_up_preview.as_ref().filter(|target| !target.ready()) else {
                    return lp_json(&Default::default());
                };
                let base = stage.goal(&prepared.input);
                crate::exact::write_lp(
                    &prepared.items, &prepared.input.currency, &prepared.facility_counts, &prepared.module_levels,
                    crate::exact::Goal::LevelUpPriority { base: &base, level_up, minimum: None },
                )
            }
            (Some(level_up), Some(pace)) => crate::exact::write_lp(
                &prepared.items,
                &prepared.input.currency,
                &prepared.facility_counts,
                &prepared.module_levels,
                crate::exact::Goal::MostWhileLevelingUp(level_up, pace, target),
            ),
            _ => {
                let base = stage.goal(&prepared.input);
                crate::exact::write_lp(&prepared.items, target, &prepared.facility_counts, &prepared.module_levels,
                    stage.with_priority_pace(&base, &prepared.input))
            }
        },
        Err(_) => Default::default(),
    };
    lp_json(&lp)
}

#[wasm_bindgen]
pub fn exact_priority_problem_csr(input_json: &str, stage_json: &str, target: &str) -> Vec<u8> {
    let stage: JsStage = serde_json::from_str(stage_json).unwrap_or_default();
    let Ok(prepared) = prepare_exact_input(input_json) else {
        return Vec::new();
    };
    match (&prepared.input.level_up, stage.pace) {
        _ if target == "level_up" => {
            let Some(level_up) = prepared.input.level_up_preview.as_ref().filter(|target| !target.ready()) else {
                return Vec::new();
            };
            let base = stage.goal(&prepared.input);
            crate::exact::write_lp_csr(
                &prepared.items, &prepared.input.currency, &prepared.facility_counts, &prepared.module_levels,
                crate::exact::Goal::LevelUpPriority { base: &base, level_up, minimum: None },
            )
        }
        (Some(level_up), Some(pace)) => crate::exact::write_lp_csr(
            &prepared.items,
            &prepared.input.currency,
            &prepared.facility_counts,
            &prepared.module_levels,
            crate::exact::Goal::MostWhileLevelingUp(level_up, pace, target),
        ),
        _ => {
            let base = stage.goal(&prepared.input);
            crate::exact::write_lp_csr(&prepared.items, target, &prepared.facility_counts, &prepared.module_levels,
                stage.with_priority_pace(&base, &prepared.input))
        }
    }
}

/// For the level-up strategy, the model for the soonest level-up (see
/// [`crate::exact::Goal::LevelUp`]): `{"lp", "variables", "tiebreak"}` as in [`exact_problem`]. The caller
/// solves it and passes the pace it finds (its objective) to [`exact_problem`] and [`exact_plan`].
/// `lp` is empty for the coins strategy, or when the stock already covers the level-up.
#[wasm_bindgen]
pub fn exact_level_up_problem(input_json: &str) -> String {
    let lp = match prepare_exact_input(input_json) {
        Ok(prepared) => match &prepared.input.level_up {
            Some(level_up) if prepared.input.currency == "coins" && !level_up.ready() => crate::exact::write_lp(
                &prepared.items,
                &prepared.input.currency,
                &prepared.facility_counts,
                &prepared.module_levels,
                crate::exact::Goal::LevelUp(level_up),
            ),
            _ => Default::default(),
        },
        Err(_) => Default::default(),
    };
    lp_json(&lp)
}

#[wasm_bindgen]
pub fn exact_level_up_problem_csr(input_json: &str) -> Vec<u8> {
    let Ok(prepared) = prepare_exact_input(input_json) else {
        return Vec::new();
    };
    match &prepared.input.level_up {
        Some(level_up) if prepared.input.currency == "coins" && !level_up.ready() => crate::exact::write_lp_csr(
            &prepared.items,
            &prepared.input.currency,
            &prepared.facility_counts,
            &prepared.module_levels,
            crate::exact::Goal::LevelUp(level_up),
        ),
        _ => Vec::new(),
    }
}

/// What the earlier solves settled, for [`exact_problem`] and [`exact_plan`].
#[derive(Debug, Clone, Default, Deserialize)]
struct JsStage {
    /// Planting coverage score to preserve through all subsequent solves.
    crop_variety: Option<u32>,
    /// `[[byproduct or currency, per second], ...]` from [`exact_byproduct_problems`], the
    /// priorities, or during a level-up the season's points.
    #[serde(default)]
    floors: Vec<(String, f64)>,
    /// Level-ups per day from [`exact_level_up_problem`].
    #[serde(default)]
    pace: Option<f64>,
    /// Coins per second at that pace, from solving [`exact_problem`] with just the pace; then the
    /// model spends spare Bench and Kiln time on the level-up (see
    /// [`crate::exact::Goal::StockUp`]).
    #[serde(default)]
    coins: Option<f64>,
    /// Fill the Woodworking Bench and Chimney Kiln after the main plan goals are met.
    #[serde(default)]
    maximize_material_work: bool,
    /// Keep the workload found by that solve while stocking the level-up's materials.
    #[serde(default)]
    material_work: Option<f64>,
    #[serde(default)]
    maximize_upgrade_materials: bool,
    #[serde(default)]
    material_pace: Option<f64>,
}

impl JsStage {
    fn with_priority_pace<'a>(&self, base: &'a crate::exact::Goal<'a>, input: &'a JsPlanInput) -> crate::exact::Goal<'a> {
        match (&input.level_up_preview, self.pace) {
            (Some(level_up), Some(pace)) => crate::exact::Goal::LevelUpPriority { base, level_up, minimum: Some(pace) },
            _ => *base,
        }
    }

    fn with_upgrade_materials<'a>(&self, base: &'a crate::exact::Goal<'a>, input: &'a JsPlanInput) -> crate::exact::Goal<'a> {
        match input.level_up_preview.as_ref() {
            Some(level_up) if self.maximize_upgrade_materials || self.material_pace.is_some() =>
                crate::exact::Goal::UpgradeMaterials { base, level_up, minimum: self.material_pace },
            _ => *base,
        }
    }
    fn with_material_work<'a>(&self, base: &'a crate::exact::Goal<'a>) -> crate::exact::Goal<'a> {
        if self.maximize_material_work || self.material_work.is_some() {
            crate::exact::Goal::MaterialWork { base, minimum: self.material_work }
        } else {
            *base
        }
    }

    fn goal<'a>(&'a self, input: &'a JsPlanInput) -> crate::exact::Goal<'a> {
        if let Some(minimum) = self.crop_variety {
            return crate::exact::Goal::EarnWithCropVariety {
                minimum,
                seasonal_only: !input.crop_variety,
                floors: &self.floors,
            };
        }
        match (&input.level_up, self.pace, self.coins) {
            (Some(level_up), Some(pace), Some(coins)) => crate::exact::Goal::StockUp(level_up, pace, coins, &self.floors),
            (Some(level_up), Some(pace), None) => crate::exact::Goal::EarnWhileLevelingUp(level_up, pace, &self.floors),
            _ => crate::exact::Goal::Earn { floors: &self.floors },
        }
    }
}

/// The first crop variety solve. The caller passes the number found to `exact_problem` as
/// `crop_variety` to earn as much as possible while keeping that coverage.
#[wasm_bindgen]
pub fn exact_crop_variety_problem(input_json: &str) -> String {
    let Ok(prepared) = prepare_exact_input(input_json) else { return lp_json(&Default::default()) };
    lp_json(&crate::exact::write_lp(
        &prepared.items,
        &prepared.input.currency,
        &prepared.facility_counts,
        &prepared.module_levels,
        crate::exact::Goal::CropVariety { seasonal_only: !prepared.input.crop_variety },
    ))
}

/// The exact planner's model for this input (see [`crate::exact`]), for the caller to solve with
/// HiGHS and hand back to [`exact_plan`]: `{"lp": <CPLEX LP text>, "variables": <count>,
/// "tiebreak": [[variable, weight], ...]}`, where the variables are `x0` up to `x<count - 1>` and
/// the tie-break is added back to the solver's objective to get what it really made (see
/// [`crate::exact::LpProblem`]). `stage_json` is `{"floors": [[byproduct, per
/// second], ...], "pace": <level-ups per day>}` from the earlier solves (see
/// [`exact_byproduct_problems`] and [`exact_level_up_problem`]); either can be left out. `lp` is
/// empty when the exact planner doesn't cover the input (a byproduct as the currency), so the
/// caller uses [`find_plan`] instead.
#[wasm_bindgen]
pub fn exact_problem(input_json: &str, stage_json: &str) -> String {
    let stage: JsStage = serde_json::from_str(stage_json).unwrap_or_default();
    let lp = match prepare_exact_input(input_json) {
        Ok(prepared) if !prepared.input.currency.is_empty() => {
            let base = stage.goal(&prepared.input);
            let paced = stage.with_priority_pace(&base, &prepared.input);
            let stock = stage.with_upgrade_materials(&paced, &prepared.input);
            crate::exact::write_lp(&prepared.items, &prepared.input.currency, &prepared.facility_counts,
                &prepared.module_levels, stage.with_material_work(&stock))
        },
        _ => Default::default(),
    };
    lp_json(&lp)
}

#[wasm_bindgen]
pub fn exact_problem_csr(input_json: &str, stage_json: &str) -> Vec<u8> {
    let stage: JsStage = serde_json::from_str(stage_json).unwrap_or_default();
    let Ok(prepared) = prepare_exact_input(input_json) else {
        return Vec::new();
    };
    if prepared.input.currency.is_empty() {
        return Vec::new();
    }
    let base = stage.goal(&prepared.input);
    let paced = stage.with_priority_pace(&base, &prepared.input);
    let stock = stage.with_upgrade_materials(&paced, &prepared.input);
    crate::exact::write_lp_csr(
        &prepared.items,
        &prepared.input.currency,
        &prepared.facility_counts,
        &prepared.module_levels,
        stage.with_material_work(&stock),
    )
}

/// `{"lp", "variables", "tiebreak"}` for a model (see [`crate::exact::LpProblem`]).
fn lp_json(problem: &crate::exact::LpProblem) -> String {
    serde_json::to_string(problem).expect("an exact model has serializable fields")
}

/// The solver's answer to [`exact_problem`]'s model.
#[derive(Debug, Clone, Deserialize)]
struct JsSolverResult {
    /// Every variable's value, in the model's `x0`, `x1`, ... order.
    values: Vec<f64>,
    /// Whether the solver proved the answer optimal.
    proven: bool,
    /// The solver's best bound on what any plan could earn.
    bound: f64,
    /// Opportunities compare checked rates and staffing; they never draw this plan's map.
    #[serde(default)]
    summary_only: bool,
    /// Accept this exact shift only. The caller will keep its previous solution if a
    /// proposed staffing change needs continuous rates or assignments to be repaired.
    #[serde(default)]
    verify_only: bool,
}

/// Turns HiGHS's solution of [`exact_problem`]'s model into the same result [`find_plan`]
/// returns, plus whether it's proven optimal.
#[wasm_bindgen]
pub fn exact_plan(input_json: &str, stage_json: &str, solution_json: &str) -> String {
    let prepared = match prepare_exact_input(input_json) {
        Ok(p) => p,
        Err(error) => return error,
    };
    let stage: JsStage = serde_json::from_str(stage_json).unwrap_or_default();
    let Ok(result) = serde_json::from_str::<JsSolverResult>(solution_json) else { return no_plan() };
    let currency = prepared.input.currency.clone();
    let goal = stage.goal(&prepared.input);
    let paced = stage.with_priority_pace(&goal, &prepared.input);
    let stock = stage.with_upgrade_materials(&paced, &prepared.input);
    let level_up = match goal {
        crate::exact::Goal::EarnWhileLevelingUp(level_up, ..) | crate::exact::Goal::StockUp(level_up, ..) => Some(level_up),
        _ => prepared.input.level_up_preview.as_ref().filter(|_| stage.pace.is_some()),
    };
    let Some(exact) = crate::exact::read_external_plan(
        &prepared.items,
        &currency,
        &prepared.facility_counts,
        &prepared.module_levels,
        stage.with_material_work(&stock),
        &result.values,
        result.proven,
        result.bound,
        result.verify_only,
    ) else {
        return no_plan();
    };
    if exact.rate_per_second <= 0.0 && level_up.is_none() && prepared.input.fixed_homeland.is_none()
        && stage.floors.is_empty() && stage.crop_variety.is_none() {
        return no_plan();
    }
    match finalize_exact_plan(&prepared, exact, level_up, result.summary_only) {
        Ok(js) => serde_json::to_string(&js).unwrap_or_default(),
        Err(problem) => serde_json::to_string(&empty_production_plan(false, Some(format!("Exact plan failed its check: {problem}"))))
            .unwrap_or_default(),
    }
}

fn finalize_exact_plan(
    prepared: &PreparedInput,
    mut exact: crate::exact::ExactPlan,
    level_up: Option<&crate::exact::LevelUp>,
    summary_only: bool,
) -> Result<JsProductionPlan, String> {
    let mut report_counts = prepared.facility_counts.clone();
    let currency = prepared.input.currency.clone();
    // Independent re-check of every limit before trusting the plan; the caller falls back to the
    // heuristic planner if this ever fails.
    let (_, mut roster_workload) = crate::exact::check_plan_with_workload(
        &exact, &prepared.items, &currency, &report_counts, &prepared.module_levels, level_up,
    )?;
    let mut reporting_items = &prepared.items[..];
    let mut extra_electric = Vec::new();
    // Changing a worker or site after solving changes competition for ingredients.
    if !report_counts.always_running() {
    if let Some(candidate) = crate::exact::consolidate_reserve_workplaces(
        &exact, &roster_workload, &prepared.items, &report_counts,
    ) {
        if let Ok((_, checked)) = crate::exact::check_plan_with_workload(
            &candidate, &prepared.items, &currency, &report_counts, &prepared.module_levels, level_up,
        ) {
            exact = candidate;
            roster_workload = checked;
        }
    }
    crate::exact::prefer_versatile_crew(
        &mut exact, &mut roster_workload, &prepared.items, &currency,
        &report_counts, &prepared.module_levels, level_up,
    );
    crate::exact::improve_climate_staffing(
        &mut exact, &mut roster_workload, &prepared.items, &currency,
        &mut report_counts, &prepared.module_levels, level_up,
    );
    crate::exact::prefer_versatile_couriers(
        &mut exact, &mut roster_workload, &prepared.items, &currency,
        &mut report_counts, &prepared.module_levels, level_up,
    );
    if !summary_only {
        crate::exact::free_better_couriers(
            &mut exact, &mut roster_workload, &prepared.items, &currency,
            &report_counts, &prepared.module_levels, level_up,
        );
    }
    if !summary_only && matches!(prepared.setup, Some(crate::models::AniimoSetup::Best(_)))
        && prepared.input.fixed_homeland.is_none()
    {
        if let Some(power) = report_counts.power().filter(|power| power.automatic.is_some()) {
            let active = prepared.items.iter()
                .filter(|item| item.workload.is_some() && crate::power::electric_level(&item.name).is_none()
                    && exact.recipe_rates.contains_key(&item.name))
                .cloned().collect();
            // Slower gathering variants are useful only if spare buildings preserve the
            // solved rate. Check them here to keep them out of the production search.
            crate::power::add_electric_variants(
                &mut extra_electric, active, &report_counts, &prepared.requirements, &power.grid,
            );
            let existing: std::collections::HashSet<_> = prepared.items.iter().map(|item| item.name.as_str()).collect();
            extra_electric.retain(|item| {
                !existing.contains(item.name.as_str())
                    && !(prepared.input.recipe_switching_normal_only && report_counts.takes_turns(item))
                    && !prepared.input.recipe_switching_normal_recipes.iter().any(|name| name == crate::models::base_item_name(&item.name))
            });
            extra_electric.extend(prepared.items.iter().cloned());
            if let Some(candidate) = crate::exact::prefer_electric_staffing(
                &exact, &extra_electric, &currency, &report_counts, &prepared.module_levels, level_up,
            ) {
                exact = candidate;
                reporting_items = &extra_electric;
            }
        }
    }
    }
    let proof = (exact.proven_optimal, exact.upper_bound);
    let report_at = |target, seconds| {
        let mut net = crate::exact::net_rates(&exact, reporting_items);
        for (name, rate) in report_counts.quest_income() {
            *net.entry(name.clone()).or_default() += rate;
        }
        let coin_net = exact.rate_per_second - report_counts.daily_coin_expense() / crate::exact::PACE_UNIT;
        level_up_report(coin_net, &net, reporting_items, target, seconds)
    };
    let report = level_up.and_then(|target| {
        let pace = exact.pace.filter(|p| *p > 0.0)?;
        Some(report_at(target, Some(crate::exact::PACE_UNIT / pace)))
    });
    let preview = prepared.input.level_up_preview.as_ref().filter(|_| currency == "coins")
        .map(|target| report_at(target, exact.pace.filter(|&pace| pace > 0.0).map(|pace| crate::exact::PACE_UNIT / pace)));
    let build_report = if summary_only { crate::exact::to_production_summary } else { crate::exact::to_production_plan };
    let plan = build_report(&exact, reporting_items, &currency, &report_counts);
    let mut js = prepared.to_js(plan, Some(proof));
    js.recipe_switching_candidate = prepared.input.recipe_switching_relaxation;
    if js.recipe_switching_candidate || (!summary_only
        && prepared.input.e_mode_rv.unwrap_or(0) >= 12
        && prepared.input.aniimo.as_deref().is_some_and(|setup| setup.starts_with("best") || setup == "minimum")) {
        let all: std::collections::HashMap<_, _> = reporting_items.iter()
            .map(|item| (item.name.as_str(), item)).collect();
        js.schedule_sources = exact.recipe_rates.iter().filter(|(_, rate)| **rate > 1e-9)
            .map(|(name, &rate)| {
                let item = all[name.as_str()];
                let inputs = item.raw_materials.iter().flatten().cloned()
                    .zip(item.required_amount.iter().flatten().copied()).collect();
                let mut outputs = vec![(crate::exact::made_item(name, &all).to_owned(), item.yield_amount)];
                if let Some((resource, amount)) = &item.byproduct {
                    if let Some(name) = crate::models::byproduct_item(resource) {
                        outputs.push((name.to_owned(), *amount));
                    }
                }
                JsScheduleSource {
                    id: name.clone(), item: crate::models::base_item_name(name).to_owned(),
                    facility: item.facility.clone(), facility_level: item.facility_level,
                    cycle: item.production_time, rate, crew: item.crew,
                    electric_level: crate::power::electric_level(name),
                    turns: report_counts.takes_turns(item), inputs, outputs,
                    hauling_seconds: prepared.crew.as_ref().map(|crew| (0..crew.members.len())
                        .map(|member| report_counts.hauling_seconds_for_member(item, member)).collect()).unwrap_or_default(),
                }
            }).collect();
    }
    js.level_up = report.filter(|_| prepared.input.level_up.is_some());
    js.level_up_preview = preview;
    js.staffing = exact.staffing.clone();
    js.crop_staffing = prepared.crew.is_some();
    js.crop_assignments = exact.crop_staffing.clone();
    if let Some(crew) = &prepared.crew {
        let items: std::collections::HashMap<_, _> =
            prepared.items.iter().map(|item| (item.name.as_str(), item)).collect();
        for route in &exact.work_routes {
            let item = items[route.recipe.as_str()];
            let jobs = if let Some((ability, level)) = &route.crop {
                let worker = crate::models::Worker::new(crew.members[route.member].level(ability), false);
                prepared.grower_steps.get(&route.recipe).iter()
                    .filter(|job| job.ability == *ability && job.min_level == *level)
                    .map(|job| (job.step.clone(), route.rate * worker.seconds_for(job.workload, *level, true)))
                    .collect::<Vec<_>>()
            } else {
                vec![(String::new(), route.rate * item.production_time)]
            };
            let job_rate = route.rate * jobs.len() as f64;
            let visits = if route.mobile { job_rate } else { 0.0 };
            js.roster_routes.push(JsRosterRoute {
                member: route.member,
                item: crate::models::base_item_name(&route.recipe).into(),
                facility: item.facility.clone(),
                station: (!route.mobile).then(|| crate::exact::work_station(item)),
                jobs,
                visits,
                job_rate,
                walking: visits * report_counts.request_travel(item,
                    route.crop.as_ref().map_or("Production", |(ability, _)| ability.as_str()), route.member),
                local_plots: if !route.mobile && route.crop.is_some() { route.rate * item.production_time } else { 0.0 },
            });
        }
    }
    js.movement_staffing = exact.movement_staffing.clone();
    let mut anchors = std::collections::BTreeMap::new();
    for (_, member, count) in &exact.work_posts {
        *anchors.entry(*member).or_insert(0) += count.round() as u32;
    }
    js.workplace_anchors = anchors.into_iter().collect();
    js.roster_posts = exact.work_posts.clone();
    js.hauling_staffing = exact.hauling_staffing.clone();
    js.roster_workload = roster_workload;
    js.roster_dispatch = report_counts.dispatch_policies().clone();
    if prepared.input.fixed_homeland.is_some() {
        let items: std::collections::HashMap<_, _> = prepared.items.iter().map(|item| (item.name.as_str(), item)).collect();
        let mut total_units = std::collections::HashMap::<&str, f64>::new();
        for (name, _, units) in &exact.fixed_sites {
            *total_units.entry(name).or_default() += units;
        }
        js.fixed_site_jobs = exact.fixed_sites.iter().map(|(name, group, units)| {
            let item = items[name.as_str()];
            JsFixedSiteJob {
                group: *group,
                item: crate::models::base_item_name(name).into(),
                units: *units,
                rate: exact.recipe_rates[name] * units / total_units[name.as_str()],
                cycle: item.production_time,
                crew: item.crew,
                electric_level: crate::power::electric_level(name),
                turns: report_counts.takes_turns(item) || report_counts.dispatch_production(item),
            }
        }).collect();
    }
    js.mobile_work = exact.work_routes.iter().filter(|route| route.mobile).filter_map(|route| {
        let item = prepared.items.iter().find(|item| item.name == route.recipe)?;
        let visits = route.crop.as_ref().map_or(1, |(ability, level)| prepared.grower_steps.get(&item.name).iter()
            .filter(|job| job.ability == *ability && job.min_level == *level).count());
        Some((crate::models::base_item_name(&item.name).to_string(), item.facility.clone(), route.member,
            route.rate * visits as f64 * 3600.0, route.crop.is_some()))
    }).collect();
    if let Some(power) = report_counts.power() {
        if let Some(limits) = power.automatic {
            js.generator_tiers_by_lightning = (1..=4).map(|level| limits.generator(level).0).collect();
        }
        js.generator_watts_by_lightning = (1..=4).map(|level| power.generator_output(level)).collect();
        let draw = crate::exact::rated_power_draw_with_counts(&exact, reporting_items, &report_counts);
        let needed = draw * power.grid.percent as f64 / 100.0;
        if let Some(automatic) = power.automatic.filter(|_| draw > 0.0) {
            let staff = if let Some(crew) = &prepared.crew {
                exact.staffing.iter().filter(|(building, ..)| building == crate::power::GENERATOR)
                    .flat_map(|(_, member, count)| {
                        std::iter::repeat_n(crew.members[*member].level("Lightning"), count.round() as usize)
                    }).collect()
            } else {
                automatic.staffing(needed)
            };
            let mut generated = 0;
            for lightning in staff {
                let (level, watts) = automatic.generator(lightning);
                generated += watts;
                js.power_generator_levels.push((level, lightning));
            }
            js.power_generator_levels.sort_unstable();
            js.power_used = Some(needed);
            js.power_generated = Some(generated);
            js.power_generators = js.power_generator_levels.len() as u32;
        } else if power.automatic.is_none() && draw > 0.0 {
            js.power_used = Some(needed);
            js.power_generated = Some(power.grid.watts);
            js.power_generators = crate::power::generator_workers(needed);
        }
    }
    if prepared.input.season.is_some() {
        js.season_points = Some(crate::exact::target_rate(&exact, reporting_items, crate::models::SEASON_POINTS));
    }
    js.priorities = prepared
        .input
        .priorities
        .iter()
        .map(|target| JsPriority {
            target: target.clone(),
            per_second: crate::exact::target_rate(&exact, reporting_items, target),
            items: crate::exact::target_items(&exact, reporting_items, target),
            streams: crate::exact::target_streams(&exact, reporting_items, target),
        })
        .collect();
    Ok(js)
}

#[derive(Debug, Clone, Deserialize)]
struct JsMultiStageStageInput {
    input: serde_json::Value,
    #[serde(default)]
    floors: Vec<(String, f64)>,
    duration_days: f64,
    #[serde(default)]
    rv_cost: Vec<(String, f64)>,
    #[serde(default)]
    rv_and_upgrade_coins: f64,
}

#[derive(Debug, Clone, Deserialize)]
struct JsMultiStageProcInput {
    input: serde_json::Value,
    #[serde(default)]
    floors: Vec<(String, f64)>,
    final_coins_per_sec: f64,
    max_days: f64,
}

#[derive(Debug, Clone, Deserialize)]
struct JsMultiStageInput {
    stages: Vec<JsMultiStageStageInput>,
    #[serde(default)]
    proc_stage: Option<JsMultiStageProcInput>,
    #[serde(default)]
    initial_stock: Vec<(String, f64)>,
    #[serde(default)]
    relax_work_posts: bool,
    #[serde(default)]
    prune_dead_inventory: bool,
}

#[derive(Debug, Serialize)]
struct JsMultiStagePlansResult {
    success: bool,
    error: Option<String>,
    stages: Vec<JsProductionPlan>,
    carry: Vec<Vec<(String, f64)>>,
    proc_days: f64,
    proc_stock: Vec<(String, f64)>,
    objective_coins: f64,
    upper_bound_coins: f64,
    proven: bool,
}

fn prepare_multi_stage_inputs(parsed: &JsMultiStageInput) -> Result<(Vec<PreparedInput>, Option<PreparedInput>), String> {
    let mut preps = Vec::with_capacity(parsed.stages.len());
    for s in &parsed.stages {
        let mut p = PreparedInput::from_json(&s.input.to_string(), true)?;
        if parsed.relax_work_posts {
            p.facility_counts.set_relax_work_posts(true);
        }
        preps.push(p);
    }
    let proc_prep = match &parsed.proc_stage {
        Some(p) => {
            let mut pp = PreparedInput::from_json(&p.input.to_string(), true)?;
            if parsed.relax_work_posts {
                pp.facility_counts.set_relax_work_posts(true);
            }
            Some(pp)
        }
        None => None,
    };
    Ok((preps, proc_prep))
}

#[wasm_bindgen]
pub fn exact_multi_stage_problem(input_json: &str) -> String {
    let Ok(parsed) = serde_json::from_str::<JsMultiStageInput>(input_json) else {
        return serde_json::to_string(&crate::exact::MultiStageLpProblem::default()).unwrap_or_default();
    };
    let Ok((preps, proc_prep)) = prepare_multi_stage_inputs(&parsed) else {
        return serde_json::to_string(&crate::exact::MultiStageLpProblem::default()).unwrap_or_default();
    };
    let specs: Vec<crate::exact::MultiStageSpec<'_>> = parsed
        .stages
        .iter()
        .zip(&preps)
        .map(|(s, p)| crate::exact::MultiStageSpec {
            items: &p.items,
            currency: &p.input.currency,
            facility_counts: &p.facility_counts,
            module_levels: &p.module_levels,
            floors: s.floors.clone(),
            duration_days: s.duration_days,
            rv_cost: s.rv_cost.clone(),
            rv_and_upgrade_coins: s.rv_and_upgrade_coins,
            relax_work_posts: parsed.relax_work_posts,
            prune_dead_inventory: parsed.prune_dead_inventory,
        })
        .collect();
    let proc_spec = parsed.proc_stage.as_ref().zip(proc_prep.as_ref()).map(|(ps, pp)| {
        crate::exact::ProcStageSpec {
            items: &pp.items,
            currency: &pp.input.currency,
            facility_counts: &pp.facility_counts,
            module_levels: &pp.module_levels,
            floors: ps.floors.clone(),
            final_coins_per_sec: ps.final_coins_per_sec,
            max_days: ps.max_days,
        }
    });
    let prob = crate::exact::write_multi_stage_lp(&specs, proc_spec.as_ref(), &parsed.initial_stock);
    serde_json::to_string(&prob).unwrap_or_default()
}

#[wasm_bindgen]
pub fn exact_multi_stage_problem_csr(input_json: &str) -> Vec<u8> {
    let Ok(parsed) = serde_json::from_str::<JsMultiStageInput>(input_json) else {
        return Vec::new();
    };
    let Ok((preps, proc_prep)) = prepare_multi_stage_inputs(&parsed) else {
        return Vec::new();
    };
    let specs: Vec<crate::exact::MultiStageSpec<'_>> = parsed
        .stages
        .iter()
        .zip(&preps)
        .map(|(s, p)| crate::exact::MultiStageSpec {
            items: &p.items,
            currency: &p.input.currency,
            facility_counts: &p.facility_counts,
            module_levels: &p.module_levels,
            floors: s.floors.clone(),
            duration_days: s.duration_days,
            rv_cost: s.rv_cost.clone(),
            rv_and_upgrade_coins: s.rv_and_upgrade_coins,
            relax_work_posts: parsed.relax_work_posts,
            prune_dead_inventory: parsed.prune_dead_inventory,
        })
        .collect();
    let proc_spec = parsed.proc_stage.as_ref().zip(proc_prep.as_ref()).map(|(ps, pp)| {
        crate::exact::ProcStageSpec {
            items: &pp.items,
            currency: &pp.input.currency,
            facility_counts: &pp.facility_counts,
            module_levels: &pp.module_levels,
            floors: ps.floors.clone(),
            final_coins_per_sec: ps.final_coins_per_sec,
            max_days: ps.max_days,
        }
    });
    crate::exact::write_multi_stage_lp_csr(&specs, proc_spec.as_ref(), &parsed.initial_stock)
}

#[wasm_bindgen]
pub fn exact_multi_stage_plans(input_json: &str, solution_json: &str) -> String {
    let err_res = |msg: String| {
        serde_json::to_string(&JsMultiStagePlansResult {
            success: false,
            error: Some(msg),
            stages: Vec::new(),
            carry: Vec::new(),
            proc_days: 0.0,
            proc_stock: Vec::new(),
            objective_coins: 0.0,
            upper_bound_coins: 0.0,
            proven: false,
        })
        .unwrap_or_default()
    };
    let Ok(parsed) = serde_json::from_str::<JsMultiStageInput>(input_json) else {
        return err_res("Invalid multi-stage input".to_string());
    };
    let Ok(result) = serde_json::from_str::<JsSolverResult>(solution_json) else {
        return err_res("Invalid multi-stage solution".to_string());
    };
    let (preps, proc_prep) = match prepare_multi_stage_inputs(&parsed) {
        Ok(v) => v,
        Err(e) => return err_res(e),
    };
    let specs: Vec<crate::exact::MultiStageSpec<'_>> = parsed
        .stages
        .iter()
        .zip(&preps)
        .map(|(s, p)| crate::exact::MultiStageSpec {
            items: &p.items,
            currency: &p.input.currency,
            facility_counts: &p.facility_counts,
            module_levels: &p.module_levels,
            floors: s.floors.clone(),
            duration_days: s.duration_days,
            rv_cost: s.rv_cost.clone(),
            rv_and_upgrade_coins: s.rv_and_upgrade_coins,
            relax_work_posts: parsed.relax_work_posts,
            prune_dead_inventory: parsed.prune_dead_inventory,
        })
        .collect();
    let proc_spec = parsed.proc_stage.as_ref().zip(proc_prep.as_ref()).map(|(ps, pp)| {
        crate::exact::ProcStageSpec {
            items: &pp.items,
            currency: &pp.input.currency,
            facility_counts: &pp.facility_counts,
            module_levels: &pp.module_levels,
            floors: ps.floors.clone(),
            final_coins_per_sec: ps.final_coins_per_sec,
            max_days: ps.max_days,
        }
    });
    let decoded = match crate::exact::decode_multi_stage_plans(
        &specs,
        proc_spec.as_ref(),
        &parsed.initial_stock,
        &result.values,
        result.proven,
        result.bound,
    ) {
        Ok(d) => d,
        Err(e) => return err_res(format!("Failed to decode or validate multi-stage plans: {e}")),
    };

    let mut stage_results = Vec::with_capacity(decoded.plans.len());
    for (k, ((plan, prep), spec)) in decoded.plans.into_iter().zip(&preps).zip(&specs).enumerate() {
        let carry_in = if k == 0 {
            parsed.initial_stock.clone()
        } else {
            decoded.carry_out[k - 1].clone()
        };
        let mut cost = spec.rv_cost.clone();
        cost.push(("coins".to_string(), spec.rv_and_upgrade_coins));
        let lu = crate::exact::LevelUp {
            cost,
            stock: carry_in,
            future_stock: Vec::new(),
            no_sell_stock: true,
            fixed_pace: Some(1.0 / spec.duration_days),
        };
        match finalize_exact_plan(prep, plan, Some(&lu), result.summary_only) {
            Ok(mut js) => {
                if js.level_up.is_none() && js.level_up_preview.is_some() {
                    js.level_up = js.level_up_preview.clone();
                }
                stage_results.push(js);
            }
            Err(e) => return err_res(format!("Stage {k} failed check: {e}")),
        }
    }

    serde_json::to_string(&JsMultiStagePlansResult {
        success: true,
        error: None,
        stages: stage_results,
        carry: decoded.carry_out,
        proc_days: decoded.proc_days,
        proc_stock: decoded.proc_stock,
        objective_coins: decoded.objective_coins,
        upper_bound_coins: decoded.upper_bound_coins,
        proven: decoded.proven,
    })
    .unwrap_or_default()
}

#[derive(Debug, Clone, Deserialize)]
struct JsPricedStageInput {
    input: serde_json::Value,
    #[serde(default)]
    floors: Vec<(String, f64)>,
    #[serde(default = "default_coin_weight")]
    coin_weight: f64,
    #[serde(default)]
    item_prices: Vec<(String, f64)>,
    #[serde(default)]
    item_caps: Vec<(String, f64)>,
    #[serde(default)]
    importable_items: Vec<String>,
    #[serde(default)]
    min_net_rates: Vec<(String, f64)>,
}

fn default_coin_weight() -> f64 {
    1.0
}

#[derive(Debug, Serialize)]
struct JsPricedStageResult {
    success: bool,
    error: Option<String>,
    plan: Option<JsProductionPlan>,
    net_rates: Vec<(String, f64)>,
    coins_per_sec: f64,
    priced_objective: f64,
    priced_upper_bound: f64,
    proven: bool,
}

#[wasm_bindgen]
pub fn exact_priced_stage_problem(input_json: &str) -> String {
    let Ok(parsed) = serde_json::from_str::<JsPricedStageInput>(input_json) else {
        return serde_json::to_string(&crate::exact::PricedStageLpProblem::default()).unwrap_or_default();
    };
    let Ok(prep) = PreparedInput::from_json(&parsed.input.to_string(), true) else {
        return serde_json::to_string(&crate::exact::PricedStageLpProblem::default()).unwrap_or_default();
    };
    let spec = crate::exact::PricedStageSpec {
        items: &prep.items,
        currency: &prep.input.currency,
        facility_counts: &prep.facility_counts,
        module_levels: &prep.module_levels,
        floors: parsed.floors,
        coin_weight: parsed.coin_weight,
        item_prices: parsed.item_prices,
        item_caps: parsed.item_caps,
        importable_items: parsed.importable_items,
        min_net_rates: parsed.min_net_rates,
    };
    let prob = crate::exact::write_priced_stage_lp(&spec);
    serde_json::to_string(&prob).unwrap_or_default()
}

#[wasm_bindgen]
pub fn exact_priced_stage_plan(input_json: &str, solution_json: &str) -> String {
    let err_res = |msg: String| {
        serde_json::to_string(&JsPricedStageResult {
            success: false,
            error: Some(msg),
            plan: None,
            net_rates: Vec::new(),
            coins_per_sec: 0.0,
            priced_objective: 0.0,
            priced_upper_bound: 0.0,
            proven: false,
        })
        .unwrap_or_default()
    };
    let Ok(parsed) = serde_json::from_str::<JsPricedStageInput>(input_json) else {
        return err_res("Invalid priced stage input".to_string());
    };
    let Ok(result) = serde_json::from_str::<JsSolverResult>(solution_json) else {
        return err_res("Invalid priced stage solution".to_string());
    };
    let prep = match PreparedInput::from_json(&parsed.input.to_string(), true) {
        Ok(p) => p,
        Err(e) => return err_res(e),
    };
    let spec = crate::exact::PricedStageSpec {
        items: &prep.items,
        currency: &prep.input.currency,
        facility_counts: &prep.facility_counts,
        module_levels: &prep.module_levels,
        floors: parsed.floors,
        coin_weight: parsed.coin_weight,
        item_prices: parsed.item_prices,
        item_caps: parsed.item_caps,
        importable_items: parsed.importable_items,
        min_net_rates: parsed.min_net_rates,
    };
    let Some(decoded) = crate::exact::decode_priced_stage_plan(
        &spec,
        &result.values,
        result.proven,
        result.bound,
    ) else {
        return err_res("Failed to decode or validate priced stage plan".to_string());
    };
    let mut stock = Vec::new();
    for (name, net) in &decoded.net_rates {
        if *net < -1e-9 {
            stock.push((name.clone(), (-*net) * crate::exact::PACE_UNIT + 1e-2));
        }
    }
    let expense_per_sec = prep.facility_counts.daily_coin_expense() / crate::exact::PACE_UNIT;
    if decoded.coins_per_sec < expense_per_sec - 1e-9 {
        stock.push(("coins".to_string(), (expense_per_sec - decoded.coins_per_sec) * crate::exact::PACE_UNIT + 1e-2));
    }
    let lu = crate::exact::LevelUp {
        cost: Vec::new(),
        stock,
        future_stock: Vec::new(),
        no_sell_stock: true,
        fixed_pace: Some(1.0),
    };
    match finalize_exact_plan(&prep, decoded.plan, Some(&lu), result.summary_only) {
        Ok(js) => serde_json::to_string(&JsPricedStageResult {
            success: true,
            error: None,
            plan: Some(js),
            net_rates: decoded.net_rates,
            coins_per_sec: decoded.coins_per_sec,
            priced_objective: decoded.priced_objective,
            priced_upper_bound: decoded.priced_upper_bound,
            proven: decoded.proven,
        })
        .unwrap_or_default(),
        Err(e) => err_res(format!("Priced stage failed check: {e}")),
    }
}

/// How long the plan takes to cover each cost. An optimized level-up uses its solved pace,
/// which can account for lower-tier stock. A preview uses the finished plan's net rates.
fn level_up_report(
    coin_rate: f64,
    net: &std::collections::BTreeMap<String, f64>,
    items: &[ProductionItem],
    level_up: &crate::exact::LevelUp,
    seconds_at_pace: Option<f64>,
) -> JsLevelUpReport {
    let requirements: Vec<_> = level_up
        .cost
        .iter()
        .map(|(name, need)| {
            let have = level_up.stock.iter().filter(|(n, _)| n == name).fold(0.0, |sum, (_, a)| sum + a);
            let per_second =
                if name == "coins" { coin_rate } else { net.get(name).copied().unwrap_or(0.0).max(0.0) };
            let short = (need - have).max(0.0);
            let seconds = if short <= 0.0 {
                Some(0.0)
            } else {
                (per_second > 1e-9).then(|| short / per_second)
            };
            JsLevelUpRequirement { name: name.clone(), need: *need, have, per_second, seconds }
        })
        .collect();
    let seconds = seconds_at_pace.or_else(|| {
        requirements.iter().try_fold(0.0_f64, |slowest, item| Some(slowest.max(item.seconds?)))
    });
    let level_up_item = |name: &str| {
        crate::models::BYPRODUCT_ITEMS.iter().any(|(_, item)| *item == name)
            || level_up.stock.iter().any(|(n, _)| n == name)
            || level_up.future_stock.iter().any(|(n, _)| n == name)
            || items.iter().any(|i| i.name == name && crate::exact::is_upgrade_material(i))
    };
    let mut names: Vec<&str> = net.keys().map(String::as_str).chain(level_up.stock.iter().map(|(n, _)| n.as_str())).collect();
    names.sort_unstable();
    names.dedup();
    let leftovers = names
        .into_iter()
        .filter(|name| level_up_item(name) && !level_up.cost.iter().any(|(n, _)| n == name))
        .filter_map(|name| {
            let have = level_up.stock.iter().filter(|(n, _)| n == name).fold(0.0, |sum, (_, a)| sum + a);
            let left = have + net.get(name).copied().unwrap_or(0.0) * seconds?;
            (left >= 1.0).then(|| (name.to_string(), left))
        })
        .collect();
    JsLevelUpReport { seconds, requirements, leftovers }
}

fn no_plan() -> String {
    serde_json::to_string(&empty_production_plan(
        false,
        Some("Could not find a profitable production path. Try increasing facility counts.".to_string()),
    ))
    .unwrap_or_default()
}

/// A plan request parsed and set up: owned facilities, modules, and items timed for the chosen
/// Aniimo.
struct PreparedInput {
    input: JsPlanInput,
    facility_counts: FacilityCounts,
    module_levels: ModuleLevels,
    items: Vec<ProductionItem>,
    setup: Option<crate::models::AniimoSetup>,
    /// The player's own Aniimo, when planning with them.
    crew: Option<crate::models::Crew>,
    requirements: crate::models::AniimoRequirements,
    grower_steps: crate::models::GrowerSteps,
}

thread_local! {
    static EXACT_INPUT: RefCell<Option<(String, Rc<PreparedInput>)>> = const { RefCell::new(None) };
}

// All priority and material stages of a request use the same recipe and worker
// variants. Keep one immutable prepared input per worker, keyed by the full request.
fn prepare_exact_input(input_json: &str) -> Result<Rc<PreparedInput>, String> {
    EXACT_INPUT.with(|cache| {
        if let Some((_, prepared)) = cache.borrow().as_ref().filter(|(key, _)| key == input_json) {
            return Ok(Rc::clone(prepared));
        }
        let prepared = Rc::new(PreparedInput::from_json(input_json, true)?);
        cache.replace(Some((input_json.to_owned(), Rc::clone(&prepared))));
        Ok(prepared)
    })
}

impl PreparedInput {
    /// Parses `input_json`; on failure, the error result to return instead.
    fn from_json(input_json: &str, exact: bool) -> Result<Self, String> {
        let input: JsPlanInput = serde_json::from_str(input_json).map_err(|e| {
            serde_json::to_string(&empty_production_plan(false, Some(format!("Invalid input: {}", e)))).unwrap_or_default()
        })?;
        let mut facility_counts = input.facility_counts();
        facility_counts.set_always_running(input.always_running);
        facility_counts.set_always_running_recipes(input.always_running_recipes.clone());
        facility_counts.set_recipe_site_limits(input.recipe_site_limits.clone());
        facility_counts.restrict_to_checked_recipes(input.always_running && input.restrict_to_checked_recipes);
        facility_counts.set_recipe_switching_relaxation(input.recipe_switching_relaxation);
        facility_counts.set_recipe_switching_facilities(input.recipe_switching_facilities.clone());
        facility_counts.set_recipe_switching_max_electric_one(input.recipe_switching_max_electric_one.clone());
        facility_counts.set_relax_pair_coverage(input.relax_pair_coverage);
        facility_counts.set_relax_env_coverage(input.relax_env_coverage.unwrap_or(false));
        facility_counts.set_relax_work_posts(input.relax_work_posts);
        facility_counts.set_relax_crew_units(input.relax_crew_units);
        facility_counts.set_prune_slower_electric(input.prune_slower_electric);
        facility_counts.set_compact_dispatch(input.compact_dispatch);
        facility_counts.set_relax_min_reasons(input.relax_min_reasons);
        facility_counts.set_quest_income_per_day(&input.quest_income_per_day);
        facility_counts.set_daily_coin_expense(input.daily_coin_expense);
        let module_levels = ModuleLevels {
            ecological_module: input.modules.ecological_module,
            kitchen_module: input.modules.kitchen_module,
            resource_detector: input.modules.resource_detector,
            crafting_module: input.modules.crafting_module,
        };
        let mut items = get_embedded_items();
        if let Some(id) = input.season.as_deref() {
            let mut season = embedded_season_items(id);
            let max_woodland_lv = facility_counts.get_level("Woodland");
            let woodland_wood = items
                .iter()
                .filter(|i| i.facility == "Woodland" && i.facility_level <= max_woodland_lv)
                .filter_map(|i| i.byproduct.as_ref().filter(|(k, _)| k == "Wood Blocks").map(|(_, n)| *n))
                .max();
            for item in &mut season {
                if let Some(terms) = item.season.as_mut() {
                    terms.currency_per_day = input.season_currency_per_day.map(|budget| budget.max(0.0));
                }
                if item.facility == "Woodland" && item.byproduct.is_none() && item.raw_materials.is_none() {
                    if let Some(amount) = woodland_wood {
                        item.byproduct = Some(("Wood Blocks".to_string(), amount));
                    }
                }
            }
            items.extend(season);
        }
        items.retain(|item| !input.exclude.iter().any(|name| name == crate::models::base_item_name(&item.name)));
        if let Some(inc) = &input.include_recipes {
            let allowed: std::collections::HashSet<&str> = inc
                .iter()
                .map(|s| crate::models::base_item_name(s))
                .collect();
            items.retain(|item| allowed.contains(crate::models::base_item_name(&item.name)));
        }
        let setup = input
            .aniimo
            .as_deref()
            .and_then(|name| aniimo_setup_from(name, &input.aniimo_levels, &input.workers, input.best_personalities));
        let mut requirements = embedded_aniimo_requirements();
        requirements.use_best_catalog();
        let grower_steps = embedded_grower_steps();
        let mut facility_counts = facility_counts;
        facility_counts.set_grower_steps(grower_steps.clone());
        let aniimo_mode = input.aniimo.as_deref().unwrap_or("").split(':').next().unwrap_or("");
        let lightning = match aniimo_mode {
            "best" | "best3" => input.aniimo_levels.get("Lightning").copied()
                .unwrap_or(if aniimo_mode == "best3" { 3 } else { 4 }),
            // Minimum can request the lowest workers for the generators actually needed.
            _ => 4,
        };
        let automatic = input.e_mode_rv.and_then(|rv| crate::power::GeneratorLimits::for_rv(rv, lightning))
            .and_then(|limits| match &input.fixed_homeland {
                Some(layout) => limits.with_placed(layout.generators, layout.generator_level.unwrap_or(0)),
                None => Some(limits),
            });
        let mut grid = automatic.map(|limits| crate::power::Electricity {
            watts: limits.count * limits.max_output(),
            percent: 120,
            max_aniimo: None,
        }).or_else(|| input.electricity.clone());
        if let Some(limit) = input.max_working_aniimo.filter(|_| aniimo_mode == "roster") {
            grid.get_or_insert(crate::power::Electricity { watts: 0, percent: 120, max_aniimo: None })
                .max_aniimo = Some(limit);
        }
        if let Some(grid) = &mut grid {
            grid.percent = grid.percent.clamp(1, 120);
            if !input.aniimo.as_deref().is_some_and(|setup| setup.starts_with("roster")) {
                grid.max_aniimo = None;
            }
        }
        let power = grid.filter(|grid| grid.watts > 0 || grid.max_aniimo.is_some())
            .map(|grid| crate::power::PowerPlan { grid, grower_steps: grower_steps.clone(), automatic });
        let power_originals = power.as_ref().filter(|p| p.grid.watts > 0).map(|_| items.clone());
        if input.season.is_some() {
            facility_counts.set_season_crop_minimums(input.season_crop_minimums.clone());
        }
        let crew = match (input.aniimo.as_deref(), &input.roster) {
            (Some(name), Some(roster)) if name.starts_with("roster") => {
                let mut crew = roster.crew();
                facility_counts.set_movement_seconds(roster.movement_seconds);
                facility_counts.set_member_movement(roster.movement_by_member.clone());
                facility_counts.set_hauling(roster.hauling_default_seconds, roster.hauling_seconds.clone());
                let available = items.iter().filter(|item| {
                    facility_counts.get_count(&item.facility) > 0
                        && facility_counts.can_produce(&item.facility, item.facility_level)
                        && item.module_requirement.as_ref().is_none_or(|(m, l)| module_levels.can_use(m, *l))
                });
                let environment = roster.environment.iter()
                    .filter(|(building, _)| building.as_str() != crate::power::GENERATOR);
                let generators = power.as_ref().map_or(0, |power| power.generator_limit());
                let workplaces: std::collections::BTreeSet<_> = available.clone()
                    .map(|item| item.facility.as_str())
                    .chain(environment.clone().map(|(building, _)| building.as_str()))
                    .collect();
                let capacity = workplaces.into_iter().fold(generators, |sum, facility| {
                    sum.saturating_add(facility_counts.get_count(facility))
                });
                let jobs = available.clone().filter_map(|item| requirements.get(&item.name))
                    .chain(available.clone().flat_map(|item| grower_steps.get(&item.name).iter()
                        .map(|job| (job.ability.as_str(), job.min_level))))
                    .chain(environment.clone().filter(|(building, _)| facility_counts.get_count(building) > 0)
                        .map(|(_, ability)| (ability.as_str(), 1)))
                    .chain((generators > 0).then_some(("Lightning", 1)));
                if input.fixed_homeland.is_none() {
                    // Skip adding a Lv.3 reserve when owned single-ability Lv.3+ specialists
                    // (who cannot be diverted to any other ability) already cover every site
                    // that could ever use that ability or Leisure family.
                    let mut ability_sites: std::collections::BTreeMap<&str, std::collections::BTreeSet<&str>> = Default::default();
                    let mut family_sites: std::collections::BTreeMap<&str, std::collections::BTreeSet<&str>> = Default::default();
                    for item in available.clone() {
                        if let Some((ability, _)) = requirements.get(&item.name) {
                            ability_sites.entry(ability).or_default().insert(item.facility.as_str());
                        }
                        if let Some(family) = requirements.family(&item.name) {
                            family_sites.entry(family).or_default().insert(item.facility.as_str());
                        }
                        for job in grower_steps.get(&item.name) {
                            ability_sites.entry(job.ability.as_str()).or_default().insert(item.facility.as_str());
                        }
                    }
                    for (building, ability) in environment.clone() {
                        if facility_counts.get_count(building) > 0 {
                            ability_sites.entry(ability.as_str()).or_default().insert(building.as_str());
                        }
                    }
                    let mut pure_ability: std::collections::BTreeMap<String, u32> = Default::default();
                    let mut pure_family: std::collections::BTreeMap<String, u32> = Default::default();
                    for member in &crew.members {
                        if !member.locked_facilities.is_empty() { continue; }
                        let active_abilities: Vec<(&str, u32)> = member.abilities.iter()
                            .filter(|(_, &lv)| lv > 0)
                            .map(|(a, &lv)| (a.as_str(), lv))
                            .collect();
                        if active_abilities.len() == 1 && active_abilities[0].1 >= 3 {
                            let ability = active_abilities[0].0;
                            if ability == "Leisure" {
                                if let Some(family) = member.family.as_deref() {
                                    *pure_family.entry(family.to_owned()).or_default() += member.count;
                                }
                            } else {
                                *pure_ability.entry(ability.to_owned()).or_default() += member.count;
                            }
                        }
                    }
                    let needed_jobs: Vec<(&str, u32)> = jobs.filter(|&(ability, _)| {
                        let sites = ability_sites.get(ability).map_or(0, |facs| {
                            facs.iter().fold(0u32, |s, f| s.saturating_add(facility_counts.get_count(f)))
                        }).saturating_add(if ability == "Lightning" { generators } else { 0 });
                        pure_ability.get(ability).copied().unwrap_or(0) < sites
                    }).collect();
                    let needed_families: Vec<&str> = available.filter_map(|item| requirements.family(&item.name)).filter(|&family| {
                        let sites = family_sites.get(family).map_or(0, |facs| {
                            facs.iter().fold(0u32, |s, f| s.saturating_add(facility_counts.get_count(f)))
                        });
                        pure_family.get(family).copied().unwrap_or(0) < sites
                    }).collect();
                    crew.add_reserve_workers(needed_jobs, capacity);
                    crew.add_reserve_families(needed_families, capacity);
                }
                let has_hauling = roster.hauling_default_seconds > 0.0
                    || roster.hauling_seconds.values().any(|&s| s > 0.0)
                    || roster.dispatch.iter().any(|(key, routes)| key.ends_with("|Hauling")
                        && routes.iter().any(|r| r.share > 0.0 && r.travel_seconds > 0.0));
                if input.fixed_homeland.is_none() && has_hauling {
                    crew.assumed_from.get_or_insert(crew.members.len());
                    crew.members.push(crate::models::RosterAniimo {
                        count: capacity.saturating_mul(100).max(1),
                        abilities: [("Hauling".to_string(), 3)].into(),
                        personalities: Vec::new(), family: None,
                        locked_facilities: Vec::new(),
                    });
                }
                Some(crew)
            }
            _ => None,
        };
        match (&crew, &setup) {
            (Some(crew), _) => {
                items = crate::models::crew_variants(items, crew, &requirements, &grower_steps);
                facility_counts.set_crew(crew.clone());
            }
            (None, Some(setup)) => {
                requirements.apply(setup, &mut items);
                if exact { requirements.add_perfumer_choices(&mut items, setup); }
            }
            (None, None) => workers_from(&input.workers).apply(&requirements, &mut items),
        }
        if let Some(power) = power {
            if let Some(originals) = power_originals {
                crate::power::add_electric_variants(&mut items, originals, &facility_counts, &requirements, &power.grid);
            }
            facility_counts.set_power(power);
        }
        if input.recipe_switching_normal_only && input.recipe_switching_relaxation {
            items.retain(|item| !facility_counts.takes_turns(item) || crate::power::electric_level(&item.name).is_none());
        }
        if !input.recipe_switching_normal_recipes.is_empty() {
            items.retain(|item| {
                crate::power::electric_level(&item.name).is_none()
                    || !input.recipe_switching_normal_recipes.iter().any(|name| name == crate::models::base_item_name(&item.name))
            });
        }
        if let Some(allowed_variants) = &input.include_variants {
            let allowed_set: std::collections::HashSet<&str> = allowed_variants
                .iter()
                .map(String::as_str)
                .collect();
            items.retain(|item| {
                item.facility_level == u32::MAX
                    || (item.crew.is_none() && crate::power::electric_level(&item.name).is_none())
                    || crew.as_ref().and_then(|c| c.assumed_from).zip(item.crew).is_some_and(|(from, m)| m >= from)
                    || allowed_set.contains(item.name.as_str())
            });
        }
        if let Some(roster) = &input.roster { facility_counts.set_dispatch(roster.dispatch.clone(), &items); }
        Ok(PreparedInput { input, facility_counts, module_levels, items, setup, crew, requirements, grower_steps })
    }

    /// The result the web page shows for `plan`, with each row's Aniimo; `proof` is the exact
    /// planner's `(proven optimal, upper bound)`, if it made the plan.
    fn to_js(&self, plan: crate::models::ProductionPlan, proof: Option<(bool, f64)>) -> JsProductionPlan {
        let listed = embedded_unverified();
        let mut unverified: Vec<JsUnverified> = plan
            .coin_items
            .iter()
            .filter(|step| step.status == crate::models::PlanStepStatus::Producing)
            .filter_map(|step| {
                let item = step.item_name.as_ref()?;
                listed
                    .iter()
                    .any(|(name, facility)| name == item && *facility == step.facility)
                    .then(|| JsUnverified { facility: step.facility.clone(), item_name: item.clone() })
            })
            .collect();
        unverified.sort_by(|a, b| (&a.facility, &a.item_name).cmp(&(&b.facility, &b.item_name)));
        unverified.dedup_by(|a, b| a.facility == b.facility && a.item_name == b.item_name);
        let coin_items = plan
            .coin_items
            .into_iter()
            .map(|step| {
                // With the player's roster, the row names the member working it.
                let from_crew = match (&self.crew, step.crew, &step.item_name) {
                    (Some(crew), Some(member), Some(item)) => crew.members.get(member).and_then(|aniimo| {
                        let (ability, _) = self.requirements.get(item)?;
                        let bonus = crate::models::has_personality_bonus(&step.facility)
                            && crew.personalities.get(&step.facility).is_some_and(|p| aniimo.personalities.contains(p));
                        Some(JsAniimo { ability: ability.to_string(), level: aniimo.level(ability), personality_bonus: bonus })
                    }),
                    _ => None,
                };
                let aniimo = from_crew.or_else(|| match (&self.setup, &step.item_name) {
                    _ if step.electric_level.is_some() => None,
                    (Some(setup), Some(item)) if step.status == crate::models::PlanStepStatus::Producing => {
                        self.requirements.get(item).map(|(ability, _)| {
                            let worker = step.worker.unwrap_or_else(|| self.requirements.worker_for_at(item, &step.facility, setup));
                            JsAniimo {
                                ability: ability.to_string(),
                                level: worker.suitability,
                                personality_bonus: worker.personality_bonus,
                            }
                        })
                    }
                    _ => None,
                });
                let aniimo_tasks = self
                    .setup
                    .as_ref()
                    .map(|setup| aniimo_tasks_for(&step, setup, &self.requirements, &self.grower_steps))
                    .unwrap_or_default();
                JsPlanStep { aniimo, aniimo_tasks, ..step.into() }
            })
            .collect();
        let income_streams: Vec<JsPlanProduct> = plan
            .income_streams
            .into_iter()
            .map(|stream| {
                let points = self.items.iter().find(|i| i.name == stream.item_name).and_then(|i| i.season).map_or(0.0, |s| s.points);
                JsPlanProduct { points, ..stream.into() }
            })
            .collect();
        // The exact planner sets its own (see `exact_plan`); this is for the backup planner's.
        let season_points = self.input.season.is_some().then(|| income_streams.iter().map(|s| s.units_per_second * s.points).sum());
        let assumed_aniimo = self.crew.as_ref().and_then(|crew| {
            let first = crew.assumed_from?;
            Some(crew.members.iter().enumerate().skip(first).filter_map(|(index, member)| {
                let (ability, level) = member.abilities.iter().next()?;
                Some((index, ability.clone(), *level, member.count, member.family.clone()))
            }).collect())
        }).unwrap_or_default();
        JsProductionPlan {
            recipe_switching_candidate: self.input.recipe_switching_relaxation,
            schedule_sources: Vec::new(),
            success: true,
            error: None,
            currency: plan.currency,
            rate_per_second: plan.rate_per_second,
            coin_items,
            income_streams,
            byproduct_rates: plan.byproduct_rates,
            environment_assignments: plan.environment_assignments.into_iter().map(Into::into).collect(),
            candidates_evaluated: plan.candidates_evaluated,
            trial_solves: plan.trial_solves,
            proven_optimal: proof.map(|(proven, _)| proven),
            upper_bound: proof.map(|(_, bound)| bound),
            unverified,
            level_up: None,
            level_up_preview: None,
            priorities: vec![],
            season_points,
            staffing: Vec::new(),
            assumed_aniimo,
            power_used: None,
            power_generators: 0,
            power_generator_levels: Vec::new(),
            generator_tiers_by_lightning: Vec::new(),
            generator_watts_by_lightning: Vec::new(),
            power_generated: None,
            crop_staffing: false,
            crop_assignments: Vec::new(),
            roster_routes: Vec::new(),
            roster_dispatch: Default::default(),
            roster_posts: Vec::new(),
            movement_staffing: Vec::new(),
            workplace_anchors: Vec::new(),
            hauling_staffing: Vec::new(),
            roster_workload: Vec::new(),
            mobile_work: Vec::new(),
            fixed_site_jobs: Vec::new(),
        }
    }
}

/// JavaScript-friendly input for turning a plan plus a goal amount into a time-to-target. `plan`
/// is exactly what [`find_plan`] returned, round-tripped by the JS caller unmodified.
#[derive(Debug, Clone, Deserialize)]
pub struct JsGoalInput {
    pub plan: JsProductionPlan,
    #[serde(default)]
    pub target: f64,
    #[serde(default)]
    pub current: f64,
    /// Instead of a coin target: what the plan makes in this many seconds (a goal for something
    /// other than coins, whose time the page works out from its rate).
    #[serde(default)]
    pub seconds: Option<f64>,
}

/// JavaScript-friendly form of `crate::models::SeedRequirement`; how many times a Farmland or
/// Woodland crop needs to be replanted over the goal duration.
#[derive(Debug, Clone, Serialize)]
pub struct JsSeedRequirement {
    pub facility: String,
    pub item_name: String,
    pub facility_count: u32,
    pub seeds_per_plot: u64,
    pub total_seeds: u64,
}

impl From<crate::models::SeedRequirement> for JsSeedRequirement {
    fn from(s: crate::models::SeedRequirement) -> Self {
        JsSeedRequirement {
            facility: s.facility,
            item_name: s.item_name,
            facility_count: s.facility_count,
            seeds_per_plot: s.seeds_per_plot,
            total_seeds: s.total_seeds,
        }
    }
}

/// JavaScript-friendly output for the goal-timing calculation.
#[derive(Debug, Clone, Serialize)]
pub struct JsGoalResult {
    pub success: bool,
    pub error: Option<String>,
    pub total_time_seconds: f64,
    pub total_time_formatted: String,
    pub amount_produced: f64,
    /// Item-level production breakdown, sorted by `total_value` descending.
    pub products: Vec<JsPlanProduct>,
    /// Wood Blocks/Mineral Sand produced as a side effect; informational only. Serializes as
    /// `[[resource_name, amount], ...]`.
    pub byproducts: Vec<(String, f64)>,
    /// How many seeds to have ready for each grower crop actually being planted, sorted by
    /// total_seeds descending. Never includes processor facilities; they aren't planted.
    pub seed_requirements: Vec<JsSeedRequirement>,
}

fn empty_goal_result(success: bool, error: Option<String>) -> JsGoalResult {
    JsGoalResult {
        success,
        error,
        total_time_seconds: 0.0,
        total_time_formatted: "0s".to_string(),
        amount_produced: 0.0,
        products: vec![],
        byproducts: vec![],
        seed_requirements: vec![],
    }
}

/// Find how long a specific goal amount takes, given an already-computed plan. Cheap; no
/// facility-allocation re-solve; so this is safe to call on every keystroke of a goal input.
///
/// Takes a JSON string input ([`JsGoalInput`]) and returns a JSON string result
/// ([`JsGoalResult`]). See [`crate::optimizer::time_to_reach_goal`] for the algorithm.
#[wasm_bindgen]
pub fn time_to_reach(input_json: &str) -> String {
    let input: JsGoalInput = match serde_json::from_str(input_json) {
        Ok(i) => i,
        Err(e) => {
            return serde_json::to_string(&empty_goal_result(
                false,
                Some(format!("Invalid input: {}", e)),
            ))
            .unwrap_or_default();
        }
    };

    if !input.plan.success {
        return serde_json::to_string(&empty_goal_result(
            false,
            Some("No valid production plan to compute a goal from.".to_string()),
        ))
        .unwrap_or_default();
    }

    let plan = input.plan.into_plan();
    let goal = match input.seconds {
        Some(seconds) => Some(crate::optimizer::production_over(&plan, seconds.max(0.0))),
        None => time_to_reach_goal(&plan, input.target, input.current),
    };
    match goal {
        Some(goal) => {
            let result = JsGoalResult {
                success: true,
                error: None,
                total_time_seconds: goal.total_time,
                total_time_formatted: format_time(goal.total_time),
                amount_produced: goal.amount_produced,
                products: goal.products.into_iter().map(Into::into).collect(),
                byproducts: goal.byproducts,
                seed_requirements: goal.seed_requirements.into_iter().map(Into::into).collect(),
            };
            serde_json::to_string(&result).unwrap_or_default()
        }
        None => serde_json::to_string(&empty_goal_result(
            false,
            Some("This goal would take an unreasonably long time to reach.".to_string()),
        ))
        .unwrap_or_default(),
    }
}

/// Get the version of the optimizer.
#[wasm_bindgen]
pub fn get_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Get the list of available items for a given facility configuration.
/// Returns JSON array of item names and their facilities.
#[wasm_bindgen]
pub fn get_available_items(input_json: &str) -> String {
    #[derive(Serialize)]
    struct ItemInfo {
        name: String,
        facility: String,
        facility_level: u32,
        sell_currency: String,
    }

    let input: Result<JsOptimizeInput, _> = serde_json::from_str(input_json);
    let facility_counts = match input {
        Ok(i) => i.facility_counts(),
        Err(_) => FacilityCounts::show_all_levels(),
    };

    let items = get_embedded_items();
    let available: Vec<ItemInfo> = items
        .iter()
        .filter(|item| facility_counts.can_produce(&item.facility, item.facility_level))
        .map(|item| ItemInfo {
            name: item.name.clone(),
            facility: item.facility.clone(),
            facility_level: item.facility_level,
            sell_currency: item.sell_currency.clone(),
        })
        .collect();

    serde_json::to_string(&available).unwrap_or_default()
}

/// Full recipe info for one item, for the facilities reference page. Unlike
/// [`get_available_items`], this is never filtered by owned facility counts or levels; it lists
/// every recipe in the game data so the page can show what's needed to unlock each one.
#[derive(Serialize)]
struct RecipeInfo {
    food_energy_per_unit: Option<u32>,
    name: String,
    facility: String,
    facility_level: u32,
    sell_currency: String,
    sell_value: f64,
    production_time: f64,
    /// Set for Aniimo-worked items, whose real time depends on the Aniimo; see
    /// [`crate::models::Worker`].
    workload: Option<f64>,
    yield_amount: u32,
    cost: Option<f64>,
    raw_materials: Option<Vec<String>>,
    required_amount: Option<Vec<u32>>,
    module_requirement: Option<(String, u32)>,
    byproduct: Option<(String, u32)>,
    /// The Aniimo ability this recipe uses and the lowest ability level that can run it; `None`
    /// for crops and trees.
    aniimo: Option<(String, u32)>,
    family: Option<String>,
    /// `false` if the recipe's numbers haven't been checked in game yet (see
    /// `data/unverified.csv`).
    verified: bool,
    /// For crops and trees, each Aniimo job in growing order: `(step, ability, min level)`.
    jobs: Vec<(String, String, u32)>,
    /// Canonical job workloads; keep the existing jobs tuple API unchanged.
    job_workloads: Vec<(String, f64)>,
    /// The growing environment a crop or tree needs, if any.
    environment: Option<String>,
    /// The item its byproduct is used as in other recipes, e.g. `mineral_sand` for Mineral Sand
    /// (see [`crate::models::BYPRODUCT_ITEMS`]).
    byproduct_item: Option<String>,
    /// The season it belongs to, by id (see [`crate::data::SEASON_FILES`]); `None` for a recipe
    /// that's always available.
    season: Option<String>,
    /// For a season crop, the season currency its seeds cost a batch.
    season_seed_cost: Option<f64>,
}

/// Get the full recipe list for every item in the game data, every season's included, grouped by
/// nothing in particular (the caller groups by facility); used by the facilities reference page.
#[wasm_bindgen]
pub fn get_all_items() -> String {
    let mut items = get_embedded_items();
    let mut season_of: std::collections::HashMap<String, &str> = std::collections::HashMap::new();
    for (id, _) in crate::data::SEASON_FILES {
        let season = embedded_season_items(id);
        season_of.extend(season.iter().map(|item| (item.name.clone(), id)));
        items.extend(season);
    }
    let requirements = embedded_aniimo_requirements();
    let unverified = embedded_unverified();
    let grower_steps = embedded_grower_steps();
    let recipes: Vec<RecipeInfo> = items
        .iter()
        .filter(|item| !item.name.ends_with(crate::models::UNCOVERED_SUFFIX))
        .map(|item| RecipeInfo {
            food_energy_per_unit: crate::data::food_energy_per_unit(&item.name),
            name: item.name.clone(),
            facility: item.facility.clone(),
            facility_level: item.facility_level,
            sell_currency: item.sell_currency.clone(),
            sell_value: item.sell_value,
            production_time: item.production_time,
            workload: item.workload,
            yield_amount: item.yield_amount,
            cost: item.cost,
            raw_materials: item.raw_materials.clone(),
            required_amount: item.required_amount.clone(),
            module_requirement: item.module_requirement.clone(),
            byproduct: item.byproduct.clone(),
            aniimo: requirements.get(&item.name).map(|(ability, level)| (ability.to_string(), crate::models::minimum_worker_level(ability, level))),
            family: requirements.family(&item.name).map(str::to_string),
            verified: !unverified.iter().any(|(name, facility)| *name == item.name && *facility == item.facility),
            jobs: grower_steps.get(&item.name).iter().map(|s| (s.step.clone(), s.ability.clone(), s.min_level)).collect(),
            job_workloads: grower_steps.get(&item.name).iter().map(|s| (s.step.clone(), s.workload)).collect(),
            environment: item.environment.clone(),
            byproduct_item: item.byproduct.as_ref().and_then(|(resource, _)| crate::models::byproduct_item(resource)).map(str::to_string),
            season: season_of.get(&item.name).map(|id| id.to_string()),
            season_seed_cost: item.season.map(|s| s.seed_cost).filter(|&cost| cost > 0.0),
        })
        .collect();

    serde_json::to_string(&recipes).unwrap_or_default()
}

/// Returns all facility and module upgrade costs from `data/facility_upgrades.csv` as JSON.
#[wasm_bindgen]
pub fn facility_upgrades_json() -> String {
    serde_json::to_string(&crate::data::load_facility_upgrades()).unwrap_or_else(|_| "[]".to_string())
}

#[cfg(test)]
mod tests {
    use super::{embedded_aniimo_requirements, embedded_grower_steps, get_embedded_items};

    // Every crop and tree the web build knows has its Aniimo jobs listed.
    #[test]
    fn embedded_grower_steps_cover_farmland_and_woodland() {
        let steps = embedded_grower_steps();
        for item in get_embedded_items().iter().filter(|i| i.facility == "Farmland" || i.facility == "Woodland") {
            assert!(!steps.get(&item.name).is_empty(), "{} has no embedded grower steps", item.name);
        }
    }

    // Every Aniimo-worked recipe the web build knows has an embedded requirement row.
    #[test]
    fn embedded_aniimo_requirements_cover_embedded_items() {
        let reqs = embedded_aniimo_requirements();
        for item in get_embedded_items().iter().filter(|i| i.workload.is_some()) {
            assert!(reqs.get(&item.name).is_some(), "{} has no embedded Aniimo requirement", item.name);
        }
    }

    // The web build embeds its own copy of every CSV. A facility added to `load_all_data` but not
    // here (or the reverse) would silently disappear from the web app.
    #[test]
    fn embedded_items_match_the_data_directory() {
        let data_dir = std::path::Path::new("data");
        if !data_dir.exists() {
            return;
        }
        let describe = |items: Vec<crate::models::ProductionItem>| {
            let mut rows: Vec<String> = items.iter().map(|i| format!("{i:?}")).collect();
            rows.sort();
            rows
        };
        let from_files = describe(crate::data::load_all_data(data_dir).expect("Failed to load data"));
        let embedded = describe(get_embedded_items());
        let only_files: Vec<&String> = from_files.iter().filter(|r| !embedded.contains(r)).collect();
        let only_embedded: Vec<&String> = embedded.iter().filter(|r| !from_files.contains(r)).collect();
        assert!(
            only_files.is_empty() && only_embedded.is_empty(),
            "web build and data directory disagree.
only in data/: {only_files:#?}
only embedded: {only_embedded:#?}"
        );
    }

    // Every season in `SEASON_FILES` is embedded, matches its file, and has the same grower steps
    // and Aniimo requirements as everything else.
    #[test]
    fn test_embedded_seasons_match_the_data_directory() {
        let steps = embedded_grower_steps();
        let reqs = embedded_aniimo_requirements();
        for (id, file) in crate::data::SEASON_FILES {
            let embedded = super::embedded_season_csv(id).unwrap_or_else(|| panic!("season {id} is not embedded"));
            if let Ok(text) = std::fs::read_to_string(std::path::Path::new("data").join(file)) {
                assert_eq!(text.replace("\r\n", "\n"), embedded.replace("\r\n", "\n"), "{file} differs from its embedded copy");
            }
            let items = super::embedded_season_items(id);
            assert!(!items.is_empty(), "season {id} has no recipes");
            for item in &items {
                if item.facility == "Farmland" || item.facility == "Woodland" {
                    assert!(!steps.get(&item.name).is_empty(), "{} has no embedded grower steps", item.name);
                } else {
                    assert!(reqs.get(&item.name).is_some(), "{} has no embedded Aniimo requirement", item.name);
                }
            }
        }
        assert!(super::embedded_season_items("no_such_season").is_empty());
    }
}
