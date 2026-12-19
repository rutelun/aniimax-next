//! Tests for the exact planner (`aniimax::exact`). Each scenario checks that the plan is proven
//! optimal, passes the independent re-check, never earns less than the heuristic planner, and,
//! where worked out by hand, earns exactly what the arithmetic in the comments says.

use aniimax::data::{load_all_data, load_aniimo_requirements};
use aniimax::exact::{check_plan, net_rates, solve_exact, to_production_plan, ExactPlan, Goal, LevelUp, PACE_UNIT};
use aniimax::models::{AniimoSetup, FacilityCounts, ModuleLevels, ProductionItem};
use aniimax::optimizer::find_production_plan;
use std::path::Path;
use std::time::Duration;

#[test]
fn fixed_recipe_sites_shrink_the_capacity_product_at_equal_income() {
    use aniimax::exact::write_lp;
    let raw = walking_item("raw_input", "Mine", 10.0, "coins");
    let mut processed = walking_item("output", "Chimney Kiln", 10.0, "coins");
    processed.raw_materials = Some(vec!["raw_input".into()]);
    processed.required_amount = Some(vec![1]);
    processed.sell_value = 5.0;
    let items = vec![raw, processed];
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1), ("Chimney Kiln", 8, 1)]);
    counts.set_always_running(true);
    let modules = ModuleLevels::default();
    let model = |counts| write_lp(&items, "coins", counts, &modules, Goal::Earn { floors: &[] });
    let income = |counts| solve_exact(&items, "coins", counts, &modules,
        Goal::Earn { floors: &[] }, None, None).unwrap().rate_per_second;
    let full = model(&counts);
    let expected = income(&counts);
    let mut limited = counts.clone();
    limited.set_recipe_site_limits([("output".to_string(), 1)].into());
    assert!(model(&limited).variables < full.variables);
    assert!((income(&limited) - expected).abs() < 1e-9);
}

#[test]
fn external_values_are_checked_before_skipping_continuous_reoptimization() {
    use aniimax::exact::{plan_from_values, write_lp};
    let items = vec![walking_item("checked_external", "Mine", 10.0, "coins")];
    let counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    assert_eq!(write_lp(&items, "coins", &counts, &modules, goal).variables, 3);
    let direct = plan_from_values(&items, "coins", &counts, &modules, goal, &[0.05, 1.0, 0.05], false, 0.1).unwrap();
    assert!((direct.rate_per_second - 0.05).abs() < 1e-9);
    check_plan(&direct, &items, "coins", &counts, &modules, None).unwrap();
    // An infeasible flow still takes the repair path, rather than bypassing validation.
    let repaired = plan_from_values(&items, "coins", &counts, &modules, goal, &[1.0, 1.0, 1.0], false, 0.1).unwrap();
    assert!((repaired.rate_per_second - 0.1).abs() < 1e-9);
    let floors = [("coins".into(), 0.09)];
    let floor_goal = Goal::Earn { floors: &floors };
    let repaired = plan_from_values(&items, "coins", &counts, &modules, floor_goal, &[0.05, 1.0, 0.05], false, 0.1).unwrap();
    assert!(repaired.rate_per_second >= 0.09);
}

#[test]
fn final_sales_realize_the_surplus_of_the_checked_shift() {
    use aniimax::exact::{plan_from_values, target_rate, write_lp};
    let mut raw = walking_item("fruit", "Mine", 1.0, "coins");
    raw.yield_amount = 10;
    raw.sell_value = 3.0;
    raw.cost = Some(2.0);
    let mut pod = walking_item("pod", "Well", 1.0, "aniipods");
    pod.raw_materials = Some(vec!["fruit".into()]);
    pod.required_amount = Some(vec![4]);
    let items = [raw, pod];
    let counts = FacilityCounts::only(&[("Mine", 1, 1), ("Well", 1, 1)]);
    let modules = ModuleLevels::default();
    let floors = [("aniipods".into(), 0.1), ("coins".into(), 1.0)];
    let base = Goal::Earn { floors: &floors };
    let level = LevelUp { cost: vec![("fruit".into(), PACE_UNIT)], stock: vec![], ..Default::default() };
    let materials = Goal::UpgradeMaterials { base: &base, level_up: &level, minimum: Some(1.0) };
    let goal = Goal::MaterialWork { base: &materials, minimum: Some(0.0) };
    let lp = write_lp(&items, "coins", &counts, &modules, goal);
    let mut values = vec![0.0; lp.variables];
    for (key, amount) in [("rate:fruit", 0.5), ("units:fruit", 1.0), ("rate:pod", 0.25),
            ("units:pod", 1.0), ("sold:fruit", 1.0), ("sold:pod", 0.1), ("material_pace", 1.0)] {
        let index = lp.variable_keys.iter().position(|k| k == &format!("{key}#0")).unwrap();
        values[index] = amount;
    }
    let plan = plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 50.0).unwrap();
    // Five fruit made, one used by the pod recipe and one reserved for the upgrade.
    assert_eq!(plan.recipe_rates["fruit"], 0.5);
    assert_eq!(plan.recipe_rates["pod"], 0.25);
    assert_eq!(plan.sold["fruit"], 3.0);
    assert_eq!(plan.rate_per_second, 8.0);
    assert_eq!(target_rate(&plan, &items, "aniipods"), 0.25);
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
}

#[test]
fn selling_current_output_preserves_unused_starting_stock() {
    use aniimax::exact::{plan_from_values, write_lp};
    let items = [walking_item("fruit", "Mine", 1.0, "coins")];
    let counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    let modules = ModuleLevels::default();
    let level = LevelUp { cost: vec![("coins".into(), 1.0)], stock: vec![("fruit".into(), PACE_UNIT)], ..Default::default() };
    let goal = Goal::EarnWhileLevelingUp(&level, 1.0, &[]);
    let lp = write_lp(&items, "coins", &counts, &modules, goal);
    let values: Vec<_> = lp.variable_keys.iter().map(|k| match k.as_str() {
        "rate:fruit#0" => 0.5, "units:fruit#0" | "pace#0" => 1.0, "sold:fruit#0" => 0.1,
        other => panic!("unexpected column {other}"),
    }).collect();
    let plan = plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 2.0).unwrap();
    assert_eq!(plan.recipe_rates["fruit"], 0.5);
    assert_eq!(plan.sold["fruit"], 0.5);
    check_plan(&plan, &items, "coins", &counts, &modules, Some(&level)).unwrap();
}

#[test]
fn maximizing_a_byproduct_still_sells_every_spare_item() {
    let mut raw = walking_item("ore", "Mine", 10.0, "coins");
    raw.yield_amount = 5;
    raw.byproduct = Some(("Mineral Sand".into(), 2));
    let counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    let modules = ModuleLevels::default();
    let plan = solve_exact(&[raw], "coins", &counts, &modules, Goal::MostOf("Mineral Sand"), None, None).unwrap();
    assert!((plan.objective - 0.2).abs() < 1e-9);
    assert!((plan.rate_per_second - 0.5).abs() < 1e-9);
}

#[test]
fn warm_start_keys_keep_worker_identity_when_levels_and_reserve_indices_change() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    use aniimax::exact::write_lp;
    let recipe = walking_item("warm_identity", "Mine", 10.0, "coins");
    let mut requirements = AniimoRequirements::default(); requirements.insert(&recipe.name, "Earth", 1);
    let make = |upgraded: bool| {
        let mut crew = crew_of(&[(1, &[("Earth", if upgraded { 4 } else { 3 })])]);
        if upgraded { crew.members.push(aniimax::models::RosterAniimo {count:1,abilities:[("Water".into(),3)].into(),..Default::default()}); }
        crew.assumed_from = Some(crew.members.len());
        crew.members.push(aniimax::models::RosterAniimo {count:20,abilities:[("Earth".into(),3)].into(),..Default::default()});
        let items = crew_variants(vec![recipe.clone()], &crew, &requirements, &GrowerSteps::default());
        let mut counts = FacilityCounts::only(&[("Mine",1,1)]); counts.set_crew(crew); counts.set_movement_seconds(5.0);
        write_lp(&items,"coins",&counts,&ModuleLevels::default(),Goal::Earn{floors:&[]})
    };
    let old = make(false); let changed = make(true);
    assert_eq!(old.variable_keys.len(),old.variables);
    assert_eq!(old.variable_keys.iter().collect::<std::collections::BTreeSet<_>>().len(),old.variables);
    let relevant = |keys: &[String]| keys.iter().filter(|k| k.starts_with("rate:") || k.starts_with("units:"))
        .cloned().collect::<std::collections::BTreeSet<_>>();
    assert_eq!(relevant(&old.variable_keys),relevant(&changed.variable_keys));
    assert_ne!(old.lp,changed.lp);
}

#[test]
fn production_staff_pruning_requires_sufficient_reserves_and_keeps_final_choices() {
    use aniimax::models::{crew_variants,AniimoRequirements,GrowerSteps};
    use aniimax::power::{Electricity,PowerPlan,add_electric_variants};
    use aniimax::exact::write_lp;
    let original=vec![walking_item("staff_pruning","Mine",10.0,"coins")];
    let mut requirements=AniimoRequirements::default();requirements.insert("staff_pruning","Earth",1);
    for (capacity,limit,expected) in [(2,None,true),(1,None,false),(2,Some(2),false)] {
        let mut crew=crew_of(&[(1,&[("Lightning",4)])]);
        crew.add_reserve_workers([("Earth",1),("Lightning",1)],capacity);
        let mut counts=FacilityCounts::only(&[("Mine",1,1)]);counts.set_crew(crew.clone());counts.set_movement_seconds(5.0);
        let grid=Electricity{watts:600,percent:120,max_aniimo:limit};
        counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: GrowerSteps::default(), automatic: None });
        let mut items=crew_variants(original.clone(),&crew,&requirements,&GrowerSteps::default());
        add_electric_variants(&mut items,original.clone(),&counts,&requirements,&grid);
        let problem=write_lp(&items,"coins",&counts,&ModuleLevels::default(),Goal::Earn{floors:&[]});
        let staff=problem.variable_keys.iter().position(|key|key=="staff:Crackle Generator:owned:0#0").unwrap();
        let (_,terms,capacity)=problem.integer_groups.iter().find(|(name,_,_)|name=="staff_pruning").unwrap();
        let variants: Vec<_> = problem.variable_keys.iter().enumerate().filter(|(_,key)|key.starts_with("units:staff_pruning__"))
            .map(|(v,_)|(v,1.0)).collect();
        assert_eq!(*terms,variants,"worker and E-mode units belong to one physical recipe group");
        assert_eq!(*capacity,1);
        assert_eq!(problem.production_zero.contains(&staff),expected,"capacity={capacity}, limit={limit:?}");
        assert!(!problem.lp.contains(&format!(" 0 <= x{staff} <= 0\n")),"final staffing retains the owned worker");
    }
}

fn load_items() -> Option<Vec<ProductionItem>> {
    let data_dir = Path::new("data");
    data_dir.exists().then(|| load_all_data(data_dir).expect("Failed to load data"))
}

/// Solves `counts`/`modules` exactly and checks what every scenario should hold.
fn solve_and_check(items: &[ProductionItem], counts: &FacilityCounts, modules: &ModuleLevels) -> ExactPlan {
    let plan = solve_exact(items, "coins", counts, modules, Goal::Earn { floors: &[] }, Some(Duration::from_secs(60)), None)
        .expect("exact plan");
    assert!(plan.proven_optimal, "not proven optimal: {plan:?}");
    let recomputed = check_plan(&plan, items, "coins", counts, modules, None).expect("plan passes its re-check");
    assert!((recomputed - plan.rate_per_second).abs() < 1e-6);
    let heuristic = find_production_plan(items, "coins", counts, modules, false).map_or(0.0, |p| p.rate_per_second);
    assert!(
        plan.rate_per_second >= heuristic - 1e-6,
        "exact {} below heuristic {heuristic}",
        plan.rate_per_second
    );
    plan
}

// Six Farmland at level 2 with nothing else: watering takes a quarter off both, so wheat (5 per
// 180s, sells for 1) earns 6 x 5/180 = 0.1667/sec and potato (2 per 480s, sells for 8, seed 1)
// earns 6 x 15/480 = 0.1875; quick_wheat needs Ecological Module 1, which isn't owned. Potato wins.
#[test]
fn exact_picks_the_best_crop_on_its_own() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 6, 2)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    assert!((plan.rate_per_second - 6.0 * 15.0 / 480.0).abs() < 1e-9, "got {}", plan.rate_per_second);
    assert_eq!(plan.units.get("potato"), Some(&6));
}

fn solve_crop_variety(items: &[ProductionItem], counts: &FacilityCounts, modules: &ModuleLevels, expected: u32) -> ExactPlan {
    let solve = |goal| solve_exact(items, "coins", counts, modules, goal, Some(Duration::from_secs(10)), None).unwrap();
    let coverage = solve(Goal::CropVariety { seasonal_only: false });
    assert!(coverage.proven_optimal);
    assert_eq!(coverage.objective, expected as f64);
    let plan = solve(Goal::EarnWithCropVariety { minimum: expected, seasonal_only: false, floors: &[] });
    assert!(plan.proven_optimal);
    check_plan(&plan, items, "coins", counts, modules, None).unwrap();
    plan
}

#[test]
fn test_crop_variety_grows_available_level_six_resources() {
    let Some(items) = load_items() else { return };
    let mut counts = FacilityCounts::only(&[("Farmland", 4, 6), ("Woodland", 2, 6)]);
    let modules = ModuleLevels { ecological_module: 5, ..Default::default() };
    let neutral = solve_crop_variety(&items, &counts, &modules, 2);
    assert!(!neutral.units.contains_key("grape"));
    assert!(!neutral.units.contains_key("orange_flower"));

    counts.set("Sunlamp", 1, 1);
    counts.set("Heat Furnace", 1, 1);
    counts.set("Cooling Unit", 1, 1);
    let plan = solve_crop_variety(&items, &counts, &modules, 6);
    let planted: std::collections::BTreeSet<_> = plan.units.keys().map(|name| aniimax::models::base_item_name(name)).collect();
    assert_eq!(planted, ["ginseng", "grape", "premium_wheat", "quick_rice", "cocoa", "orange_flower"].into());
}

#[test]
fn test_crop_variety_counts_quick_and_regular_wheat_once_across_tiers() {
    let Some(items) = load_items() else { return };
    let mut counts = FacilityCounts::only(&[("Farmland", 1, 1)]);
    counts.add_tier("Farmland", 1, 2);
    let modules = ModuleLevels { ecological_module: 1, ..Default::default() };
    let plan = solve_crop_variety(&items, &counts, &modules, 2);
    assert_eq!(plan.units.get("wheat"), Some(&1));
    assert_eq!(plan.units.get("potato"), Some(&1));
    assert!(!plan.units.contains_key("quick_wheat"));
}

#[test]
fn test_crop_variety_uses_a_lower_level_crop_for_a_more_profitable_chain() {
    let Some(mut items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 2, 2), ("Carousel Mill", 1, 1)]);
    let modules = ModuleLevels::default();
    let wheatmeal = items.iter().position(|item| item.name == "wheatmeal").unwrap();
    items[wheatmeal].sell_value = 56.25; // The same profit per plot as potatoes.
    let baseline = solve_crop_variety(&items, &counts, &modules, 1);
    assert_eq!(baseline.units.get("potato"), Some(&2));

    items[wheatmeal].sell_value = 500.0;
    let plan = solve_crop_variety(&items, &counts, &modules, 1);
    assert_eq!(plan.units.get("potato"), Some(&1));
    assert_eq!(plan.units.get("wheat"), Some(&1));
    assert_eq!(plan.units.get("wheatmeal"), Some(&1));
    assert!(plan.rate_per_second > baseline.rate_per_second);
}

// rice_drink (Carousel Mill) needs milled_rice made at a Carousel Mill too; with two Mills, one
// makes each. 3 rice plots, watered, make a rice drink every 1200s: 0.000833/sec x (1860 - 2 x 12
// seed) = 1.53; 4 Wells with level-1 Aniimo make 0.014222 fresh_water/sec, the drinks use 16 each
// and the rest sells at 46.
#[test]
fn exact_matches_the_hand_worked_rice_drink_plan() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 3, 3), ("Well", 4, 2), ("Carousel Mill", 2, 4)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    let drinks = 3.0 * 18.0 / 1800.0 / 18.0 / 2.0;
    let expected = drinks * (1860.0 - 24.0) + (4.0 * 8.0 / 2250.0 - 16.0 * drinks) * 46.0;
    assert!((plan.rate_per_second - expected).abs() < 1e-6, "got {}, expected {expected}", plan.rate_per_second);
    assert_eq!(plan.units.get("rice_drink"), Some(&1));
    assert_eq!(plan.units.get("milled_rice"), Some(&1));
    // The rice seeds come off the rice drink they end up in.
    let shown = to_production_plan(&plan, &items, "coins", &counts);
    let drink = shown.income_streams.iter().find(|s| s.item_name == "rice_drink").expect("rice drink sold");
    assert!((drink.rate_per_second - drinks * (1860.0 - 24.0)).abs() < 1e-9, "rice drink earns {}", drink.rate_per_second);
}

// A mid-game setup with an Aniimo setup applied and a Cooling Unit, so environment coverage and
// whole processor units both matter: the exact plan is proven, re-checks, and beats or ties the
// heuristic planner; its rows cover every owned unit exactly once.
#[test]
fn exact_handles_environments_and_aniimo_speeds() {
    let Some(mut items) = load_items() else { return };
    load_aniimo_requirements(Path::new("data")).unwrap().apply(&AniimoSetup::Best(aniimax::models::AniimoLevels::all(aniimax::models::MAX_ANIIMO_LEVEL)), &mut items);
    let counts = FacilityCounts::only(&[
        ("Farmland", 14, 4),
        ("Woodland", 8, 3),
        ("Mine", 4, 2),
        ("Well", 1, 1),
        ("Cooling Unit", 1, 1),
        ("Carousel Mill", 1, 2),
        ("Crafting Table", 1, 3),
        ("Jukebox Dryer", 1, 3),
        ("Claw Game Cooker", 1, 3),
        ("Phonolfactory Table", 1, 2),
        ("Dewy House", 1, 1),
        ("Tidewhisper Sandcastle", 1, 1),
    ]);
    let modules = ModuleLevels { ecological_module: 2, kitchen_module: 2, resource_detector: 1, crafting_module: 2 };
    let plan = solve_and_check(&items, &counts, &modules);
    let shown = to_production_plan(&plan, &items, "coins", &counts);
    for facility in ["Farmland", "Woodland", "Mine", "Crafting Table", "Jukebox Dryer"] {
        let rows: u32 = shown.coin_items.iter().filter(|s| s.facility == facility).map(|s| s.facility_count).sum();
        assert_eq!(rows, counts.get_count(facility), "{facility} rows: {:?}", shown.coin_items);
    }
    let streams: f64 = shown.income_streams.iter().map(|s| s.rate_per_second).sum();
    assert!((streams - plan.rate_per_second).abs() < 1e-6, "income streams add to {streams}");
    // Seed costs follow a crop into what it's made into, so nothing the plan chose to sell loses
    // money.
    for stream in &shown.income_streams {
        assert!(stream.rate_per_second > 0.0, "{} earns {}", stream.item_name, stream.rate_per_second);
    }
}

// "Prioritize byproducts": the most Wood Blocks the Woodland can make is found first, and the
// earning plan must still make that much.
#[test]
fn exact_keeps_prioritized_byproducts_at_their_maximum() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Woodland", 4, 2), ("Jukebox Dryer", 1, 2)]);
    let modules = ModuleLevels::default();
    let most = solve_exact(&items, "coins", &counts, &modules, Goal::MostOf("Wood Blocks"), None, None).unwrap();
    assert!(most.proven_optimal && most.objective > 0.0);
    let floors = vec![("Wood Blocks".to_string(), most.objective)];
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &floors }, None, None).unwrap();
    assert!(plan.proven_optimal);
    let made: f64 = plan
        .recipe_rates
        .iter()
        .filter_map(|(name, rate)| {
            let item = items.iter().find(|i| &i.name == name)?;
            item.byproduct.as_ref().filter(|(r, _)| r == "Wood Blocks").map(|(_, amount)| rate * *amount as f64)
        })
        .sum();
    assert!(made >= most.objective * (1.0 - 1e-5), "made {made}, most {}", most.objective);
    let unfloored = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!(plan.rate_per_second <= unfloored.rate_per_second + 1e-9);
}

// Crops requiring a growing environment cannot be grown without their building.
#[test]
fn exact_grows_crops_without_their_environment() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Woodland", 4, 4)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    assert_eq!(plan.units.get("chestnut"), None);
    assert_eq!(plan.units.get("walnut"), None);

    // A Heat Furnace covers all four plots, and palm bark (Scorching, 673 a harvest over 1800s
    // once watered) is the best thing to put under it.
    let warmed = FacilityCounts::only(&[("Woodland", 4, 4), ("Heat Furnace", 1, 1)]);
    let covered = solve_and_check(&items, &warmed, &ModuleLevels::default());
    assert!((covered.rate_per_second - 4.0 * 673.0 / 1800.0).abs() < 1e-9, "got {}", covered.rate_per_second);
    assert_eq!(covered.units.get("palm_bark"), Some(&4));
    let mut full = to_production_plan(&covered,&items,"coins",&warmed);
    let summary = aniimax::exact::to_production_summary(&covered,&items,"coins",&warmed);
    assert!(!full.environment_assignments.is_empty());
    assert!(summary.environment_assignments.is_empty());
    full.environment_assignments.clear();
    assert_eq!(format!("{full:?}"),format!("{summary:?}"),"comparison reports retain every production metric");
}

fn level_up(cost: &[(&str, f64)], stock: &[(&str, f64)]) -> LevelUp {
    let list = |l: &[(&str, f64)]| l.iter().map(|(n, a)| (n.to_string(), *a)).collect();
    LevelUp { cost: list(cost), stock: list(stock), ..Default::default() }
}

#[test]
fn test_material_work_fills_both_facilities_up_to_their_supply() {
    let Some(mut items) = load_items() else { return };
    items.retain(|i| ["bamboo", "rock", "rough_lumber", "coarse_sifted_ore"].contains(&i.name.as_str()));
    for item in &mut items {
        if let Some((_, amount)) = item.byproduct.as_mut() {
            *amount = 2_000;
        }
    }
    let counts = FacilityCounts::only(&[
        ("Woodland", 1, 2), ("Mine", 1, 1), ("Woodworking Bench", 2, 1), ("Chimney Kiln", 2, 1),
    ]);
    let modules = ModuleLevels::default();
    let income = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    let floors = [("coins".into(), income.rate_per_second)];
    let base = Goal::Earn { floors: &floors };
    let work = Goal::MaterialWork { base: &base, minimum: None };
    let problem = aniimax::exact::write_lp(&items, "coins", &counts, &modules, work);
    for (index, item) in items.iter().enumerate() {
        let material = aniimax::exact::is_upgrade_material(item);
        assert_eq!(problem.material_fixed.contains(&(index * 2 + 1)), !material);
        assert_eq!(problem.primary_objective.iter().any(|&(v, _)| v == index * 2), material);
    }
    let full = solve_exact(&items, "coins", &counts, &modules, work, None, None).unwrap();
    assert!((full.objective - 4.0).abs() < 1e-6);
    assert_eq!(full.units.get("rough_lumber"), Some(&2));
    assert_eq!(full.units.get("coarse_sifted_ore"), Some(&2));
    assert!(full.rate_per_second >= income.rate_per_second * 0.9999 - 1e-9);
    check_plan(&full, &items, "coins", &counts, &modules, None).unwrap();

    let bamboo = items.iter_mut().find(|item| item.name == "bamboo").unwrap();
    let bamboo_time = bamboo.production_time;
    bamboo.byproduct.as_mut().unwrap().1 = 1;
    let limited = solve_exact(&items, "coins", &counts, &modules, work, None, None).unwrap();
    let lumber_rate = limited.recipe_rates["rough_lumber"];
    assert!((lumber_rate - 1.0 / (bamboo_time * 8.0)).abs() < 1e-9);
    assert_eq!(limited.units.get("coarse_sifted_ore"), Some(&2));
    check_plan(&limited, &items, "coins", &counts, &modules, None).unwrap();

    let mut continuous = counts.clone();
    continuous.set_always_running(true);
    let problem = aniimax::exact::write_lp(&items, "coins", &continuous, &modules, work);
    let availability: Vec<_> = problem.variable_keys.iter().enumerate()
        .filter(|(_, key)| key.starts_with("extra#")).map(|(v, _)| v).collect();
    assert!(!availability.is_empty());
    assert!(availability.iter().all(|v| !problem.material_fixed.contains(v)),
        "a different production rate must be able to change which inputs are exhausted");
}

#[test]
fn test_rv_materials_cannot_be_replaced_by_intermediate_workload() {
    let Some(mut items) = load_items() else { return };
    items.retain(|i| ["bamboo", "rock", "rough_lumber", "standard_planks", "coarse_sifted_ore", "sintered_ore_brick"].contains(&i.name.as_str()));
    for item in &mut items {
        if let Some((_, amount)) = item.byproduct.as_mut() { *amount = 2_000; }
    }
    let counts = FacilityCounts::only(&[("Woodland", 1, 2), ("Mine", 1, 1),
        ("Woodworking Bench", 2, 2), ("Chimney Kiln", 2, 2)]);
    let modules = ModuleLevels::default();
    let income = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    let floors = [("coins".into(), income.rate_per_second)];
    let base = Goal::Earn { floors: &floors };
    let target = level_up(&[("standard_planks", 100.0), ("sintered_ore_brick", 100.0)], &[]);
    let reserve = Goal::UpgradeMaterials { base: &base, level_up: &target, minimum: None };
    let stocked = solve_exact(&items, "coins", &counts, &modules, reserve, None, None).unwrap();
    assert!(stocked.objective > 0.0);
    let reserve = Goal::UpgradeMaterials { base: &base, level_up: &target, minimum: Some(stocked.objective) };
    let full = solve_exact(&items, "coins", &counts, &modules,
        Goal::MaterialWork { base: &reserve, minimum: None }, None, None).unwrap();
    let net = net_rates(&full, &items);
    for name in ["standard_planks", "sintered_ore_brick"] {
        assert!(net[name] * PACE_UNIT >= 100.0 * stocked.objective * 0.9998);
        assert_eq!(full.units[name], 1);
    }
    assert!(full.rate_per_second >= income.rate_per_second * 0.9999);
    check_plan(&full, &items, "coins", &counts, &modules, None).unwrap();
    let ordinary = aniimax::exact::write_lp(&items, "coins", &counts, &modules, base);
    let reserved = aniimax::exact::write_lp(&items, "coins", &counts, &modules, reserve);
    assert_eq!(reserved.variables, ordinary.variables + 1);
}

#[test]
fn test_electricity_uses_the_actual_building_level_and_keeps_faster_workers() {
    use aniimax::models::{AniimoLevels, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, PowerPlan};
    let Some(mut originals) = load_items() else { return };
    originals.retain(|item| matches!(item.name.as_str(), "rock" | "clay"));
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    counts.add_tier("Mine", 1, 2);
    let grid = Electricity { watts: 36, percent: 120, max_aniimo: None };
    counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: GrowerSteps::default(), automatic: None });
    let mut items = originals.clone();
    requirements.apply(&AniimoSetup::Minimum, &mut items);
    add_electric_variants(&mut items, originals.clone(), &counts, &requirements, &grid);
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert_eq!(plan.units.get("rock__electric1"), Some(&1));
    assert_eq!(plan.units.get("clay"), Some(&1));
    assert_eq!(aniimax::exact::rated_power_draw(&plan, &items), 30.0);
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();

    let mut faster = originals.clone();
    requirements.apply(&AniimoSetup::Best(AniimoLevels::all(4)), &mut faster);
    add_electric_variants(&mut faster, originals, &counts, &requirements, &grid);
    assert!(faster.iter().all(|item| aniimax::power::electric_level(&item.name).is_none()));
}

#[test]
fn test_electricity_in_best_can_run_a_recipe_above_its_workers_level() {
    use aniimax::models::{AniimoLevels, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, GeneratorLimits, PowerPlan};
    let mut originals = load_items().unwrap();
    originals.retain(|item| matches!(item.name.as_str(), "rock" | "copper_ore"));
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let mut levels = AniimoLevels::all(4);
    levels.by_ability.insert("Earth".into(), 1);
    let mut items = originals.clone();
    requirements.apply(&AniimoSetup::Best(levels), &mut items);
    let mut counts = FacilityCounts::only(&[("Mine", 5, 4)]);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let off = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    assert!(!off.units.contains_key("copper_ore"));
    let limits = GeneratorLimits::for_rv(12, 1).unwrap();
    let grid = Electricity { watts: limits.max_output(), percent: 120, max_aniimo: None };
    add_electric_variants(&mut items, originals, &counts, &requirements, &grid);
    counts.set_power(PowerPlan { grid, grower_steps: GrowerSteps::default(), automatic: Some(limits) });
    let on = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    // Four mines use 576 W at 120%, so the fifth must use an Earth Lv.1 recipe.
    assert_eq!(on.units.get("copper_ore__electric4"), Some(&4));
    assert_eq!(on.units.get("rock"), Some(&1));
    assert_eq!(limits.staffing(576.0), vec![1]);
    check_plan(&on, &items, "coins", &counts, &modules, None).unwrap();
}

#[test]
fn test_electricity_uses_spare_buildings_to_save_workers_at_the_same_output() {
    use aniimax::exact::prefer_electric_staffing;
    use aniimax::models::GrowerSteps;
    use aniimax::power::{Electricity, GeneratorLimits, PowerPlan};
    let normal = walking_item("fixed_ore", "Mine", 30.0, "coins");
    let mut electric = normal.clone();
    electric.name = "fixed_ore__electric1".into();
    electric.production_time = 45.0;
    let generator = GeneratorLimits::for_rv(12, 4).unwrap();
    let mut counts = FacilityCounts::only(&[("Mine", 3, 1)]);
    counts.set_power(PowerPlan {
        grid: Electricity { watts: generator.max_output(), percent: 120, max_aniimo: None },
        grower_steps: GrowerSteps::default(),
        automatic: Some(generator),
    });
    let modules = ModuleLevels::default();
    let mut source = solve_and_check(std::slice::from_ref(&normal), &counts, &modules);
    let rate = 2.0 / normal.production_time;
    source.recipe_rates.insert(normal.name.clone(), rate);
    source.units.insert(normal.name.clone(), 2);
    source.sold.insert(normal.name.clone(), rate);
    source.rate_per_second = rate;
    let items = vec![normal, electric];
    let powered = prefer_electric_staffing(&source, &items, "coins", &counts, &modules, None).unwrap();
    assert_eq!(powered.recipe_rates["fixed_ore__electric1"], rate);
    assert_eq!(powered.units["fixed_ore__electric1"], 3);
    assert_eq!(powered.rate_per_second, source.rate_per_second);
    check_plan(&powered, &items, "coins", &counts, &modules, None).unwrap();

    let mut tight = FacilityCounts::only(&[("Mine", 2, 1)]);
    tight.set_power(counts.power().unwrap().clone());
    assert!(prefer_electric_staffing(&source, &items, "coins", &tight, &modules, None).is_none());
}

#[test]
fn test_electricity_adds_a_generator_at_equal_headcount_when_shifts_get_shorter() {
    use aniimax::exact::{prefer_electric_staffing, rated_power_draw};
    use aniimax::models::GrowerSteps;
    use aniimax::power::{Electricity, GeneratorLimits, PowerPlan};
    let ore = walking_item("ore", "Mine", 30.0, "coins");
    let mut powered_mine = ore.clone();
    powered_mine.name = "ore__electric4".into();
    powered_mine.facility_level = 4;
    let normal = walking_item("board", "Woodworking Bench", 30.0, "coins");
    let mut powered_bench = normal.clone();
    powered_bench.name = "board__electric5".into();
    powered_bench.production_time = 20.0;
    powered_bench.facility_level = 5;
    let generator = GeneratorLimits::for_rv(15, 4).unwrap();
    let mut counts = FacilityCounts::only(&[("Mine", 5, 4), ("Woodworking Bench", 2, 5)]);
    counts.set_power(PowerPlan {
        grid: Electricity { watts: generator.count * generator.max_output(), percent: 120, max_aniimo: None },
        grower_steps: GrowerSteps::default(), automatic: Some(generator),
    });
    let modules = ModuleLevels::default();
    let mut source = solve_and_check(std::slice::from_ref(&normal), &counts, &modules);
    let rate = 1.5 / normal.production_time;
    let ore_rate = 5.0 / powered_mine.production_time;
    source.rate_per_second = rate + ore_rate;
    source.recipe_rates.insert("board".into(), rate);
    source.sold.insert("board".into(), rate);
    source.recipe_rates.insert(powered_mine.name.clone(), ore_rate);
    source.units.insert(powered_mine.name.clone(), 5);
    source.sold.insert("ore".into(), ore_rate);
    let items = vec![ore, powered_mine, normal, powered_bench];
    check_plan(&source, &items, "coins", &counts, &modules, None).unwrap();
    assert_eq!(generator.staffing(rated_power_draw(&source, &items) * 1.2).len(), 1);
    let result = prefer_electric_staffing(&source, &items, "coins", &counts, &modules, None).unwrap();
    assert_eq!(generator.staffing(rated_power_draw(&result, &items) * 1.2).len(), 2);
    assert_eq!(result.recipe_rates["board__electric5"], rate);
    assert_eq!(result.rate_per_second, source.rate_per_second);
    check_plan(&result, &items, "coins", &counts, &modules, None).unwrap();
}

#[test]
fn test_electricity_compares_bottlenecked_processors_and_the_generator_shift() {
    use aniimax::models::{AniimoLevels, AniimoRequirements, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, GeneratorLimits, PowerPlan};
    let mut source = walking_item("input", "Source", 30.0, "none");
    source.workload = None;
    let mut product = walking_item("output", "Carousel Mill", 30.0, "coins");
    product.raw_materials = Some(vec![source.name.clone()]);
    product.required_amount = Some(vec![1]);
    let originals = vec![source, product];
    let mut requirements = AniimoRequirements::default();
    requirements.insert("output", "Wind", 1);
    let mut items = originals.clone();
    requirements.apply(&AniimoSetup::Best(AniimoLevels::all(2)), &mut items);
    assert!(items[1].production_time < 10.0);
    let limits = GeneratorLimits::for_rv(12, 4).unwrap();
    let grid = Electricity { watts: limits.max_output(), percent: 120, max_aniimo: None };
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    for (sources, expected) in [(1, 0), (4, 4), (14, 0)] {
        let mut counts = FacilityCounts::only(&[("Source", sources, 1), ("Carousel Mill", 4, 1)]);
        let off = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
        let mut powered = items.clone();
        add_electric_variants(&mut powered, originals.clone(), &counts, &requirements, &grid);
        counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: GrowerSteps::default(), automatic: Some(limits) });
        let on = solve_exact(&powered, "coins", &counts, &modules, goal, None, None).unwrap();
        assert!((on.rate_per_second - off.rate_per_second).abs() < 1e-7);
        assert_eq!(on.units.get("output__electric1").copied().unwrap_or(0), expected);
        check_plan(&on, &powered, "coins", &counts, &modules, None).unwrap();
    }
}

#[test]
fn test_electricity_counts_lightning_workers_toward_the_roster_limit() {
    use aniimax::models::{Crew, GrowerSteps, RosterAniimo};
    use aniimax::power::{add_electric_variants, Electricity, PowerPlan, GENERATOR};
    let Some(mut originals) = load_items() else { return };
    originals.retain(|item| item.name == "rock");
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let crew = Crew {
        members: vec![RosterAniimo { count: 2, abilities: [("Lightning".into(), 1)].into(), ..Default::default() }],
        ..Default::default()
    };
    let steps = GrowerSteps::default();
    let mut counts = FacilityCounts::only(&[("Mine", 21, 1)]);
    counts.set_crew(crew.clone());
    let modules = ModuleLevels::default();
    for (limit, mines, watts) in [(1, 20, 600.0), (2, 21, 630.0)] {
        let grid = Electricity { watts: 650, percent: 100, max_aniimo: Some(limit) };
        let mut items = aniimax::models::crew_variants(originals.clone(), &crew, &requirements, &steps);
        add_electric_variants(&mut items, originals.clone(), &counts, &requirements, &grid);
        counts.set_power(PowerPlan { grid, grower_steps: steps.clone(), automatic: None });
        let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
        assert_eq!(plan.units.get("rock__electric1"), Some(&mines));
        assert_eq!(aniimax::exact::rated_power_draw(&plan, &items), watts);
        assert_eq!(plan.staffing, vec![(GENERATOR.into(), 0, limit as f64)]);
        check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    }
}

#[test]
fn test_automatic_electricity_uses_rv_limits_and_assigned_lightning_output() {
    use aniimax::models::{crew_variants, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, GeneratorLimits, PowerPlan, GENERATOR};
    assert!(GeneratorLimits::for_rv(11, 4).is_none());
    for (rv, count, tier, output) in [(12, 1, 1, 600), (14, 1, 2, 800), (15, 2, 2, 800),
        (16, 2, 3, 1000), (18, 3, 4, 1200), (20, 3, 5, 1500)] {
        let limits = GeneratorLimits::for_rv(rv, 4).unwrap();
        assert_eq!(limits.count, count);
        assert_eq!(limits.generator(4), (tier, output));
    }
    let automatic = GeneratorLimits::for_rv(20, 4).unwrap();
    assert_eq!(automatic.generator(2), (0, 0));
    assert_eq!(automatic.generator(3), (5, 1500));
    assert_eq!(GeneratorLimits::for_rv(21, 3).unwrap().max_output(), 1500);
    assert_eq!(automatic.staffing(1500.0), vec![3]);
    assert_eq!(automatic.staffing(1501.0), vec![3, 3]);
    let placed = automatic.with_placed(1, 1).unwrap();
    assert_eq!(placed.generator(3), (5, 1500));
    assert_eq!(placed.generator(4), (5, 1500));
    assert_eq!(automatic.staffing(1400.0), vec![3]);
    assert_eq!(automatic.staffing(2100.0), vec![3, 3]);

    let Some(mut originals) = load_items() else { return };
    originals.retain(|item| item.name == "rock");
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let automatic = GeneratorLimits::for_rv(14, 4).unwrap();
    let steps = GrowerSteps::default();
    let grid = Electricity { watts: 800, percent: 120, max_aniimo: None };
    let modules = ModuleLevels::default();
    // At RV 14 the level-2 generator needs Lightning 2. An ineligible crew runs mines manually.
    for (lightning, mines) in [(1, 0), (2, 20)] {
        let crew = crew_of(&[(2, &[("Lightning", lightning)])]);
        let mut counts = FacilityCounts::only(&[("Mine", 20, 1)]);
        counts.set_crew(crew.clone());
        counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: steps.clone(), automatic: Some(automatic) });
        let mut items = crew_variants(originals.clone(), &crew, &requirements, &steps);
        add_electric_variants(&mut items, originals.clone(), &counts, &requirements, &grid);
        let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
        assert_eq!(plan.units.get("rock__electric1").copied().unwrap_or(0), mines);
        if mines == 0 { assert!(plan.staffing.is_empty()); continue; }
        assert_eq!(plan.staffing, vec![(GENERATOR.into(), 0, 1.0)]);
        check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
        let mut invalid = plan.clone();
        invalid.staffing[0].2 = 2.0;
        assert!(check_plan(&invalid, &items, "coins", &counts, &modules, None).is_err());
    }
}

#[test]
fn test_roster_uses_electricity_when_its_faster_worker_is_already_busy() {
    use aniimax::models::{crew_variants, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, PowerPlan, GENERATOR};
    let Some(mut originals) = load_items() else { return };
    originals.retain(|item| item.name == "rock");
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let crew = crew_of(&[(1, &[("Earth", 4)]), (1, &[("Lightning", 1)])]);
    let steps = GrowerSteps::default();
    let grid = Electricity { watts: 60, percent: 100, max_aniimo: None };
    let modules = ModuleLevels::default();
    for mine_count in [1, 3] {
        let mut counts = FacilityCounts::only(&[("Mine", mine_count, 1)]);
        counts.set_crew(crew.clone());
        let mut items = crew_variants(originals.clone(), &crew, &requirements, &steps);
        add_electric_variants(&mut items, originals.clone(), &counts, &requirements, &grid);
        counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: steps.clone(), automatic: None });
        let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
        assert_eq!(plan.units.get("rock__by0"), Some(&1));
        assert_eq!(plan.units.get("rock__electric1").copied().unwrap_or(0), mine_count - 1);
        let staffing = if mine_count > 1 { vec![(GENERATOR.into(), 1, 1.0)] } else { vec![] };
        assert_eq!(plan.staffing, staffing);
        check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    }
}

/// Solves a level-up in both stages and checks the plan: the soonest level-up, then the most
/// coins at that pace. Returns the plan and the level-up time in seconds.
fn solve_level_up(items: &[ProductionItem], counts: &FacilityCounts, level_up: &LevelUp) -> (ExactPlan, f64) {
    let modules = ModuleLevels::default();
    let fastest = solve_exact(items, "coins", counts, &modules, Goal::LevelUp(level_up), None, None).expect("level-up plan");
    assert!(fastest.proven_optimal && fastest.objective > 0.0);
    let pace = fastest.objective;
    let plan = solve_exact(items, "coins", counts, &modules, Goal::EarnWhileLevelingUp(level_up, pace, &[]), None, None)
        .expect("earning plan");
    assert!(plan.proven_optimal);
    assert!(plan.pace.unwrap() >= pace * (1.0 - 2e-4), "pace {:?} below {pace}", plan.pace);
    check_plan(&plan, items, "coins", counts, &modules, Some(level_up)).expect("plan passes its re-check");
    // Then spare Bench and Kiln time, without giving up pace or coins.
    let stocked = solve_exact(items, "coins", counts, &modules, Goal::StockUp(level_up, pace, plan.rate_per_second, &[]), None, None)
        .expect("stocked plan");
    assert!(stocked.proven_optimal);
    assert!(stocked.rate_per_second >= plan.rate_per_second * (1.0 - 2e-3));
    check_plan(&stocked, items, "coins", counts, &modules, Some(level_up)).expect("stocked plan passes its re-check");
    // Nothing that sells for coins is left over: spare clay from a Mine kept for its Mineral Sand
    // still sells.
    for (name, spare) in net_rates(&stocked, items) {
        let sells = items.iter().any(|i| i.name == name && i.sell_currency == "coins" && i.sell_value > 0.0);
        assert!(!sells || spare < 1e-7, "{name}: {spare}/sec left unsold");
    }
    (stocked, PACE_UNIT / pace)
}

// With the items already in stock, a level-up is only coins: the time is the coins still needed
// over the best coin rate.
#[test]
fn exact_level_up_with_items_in_stock_is_only_coins() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 6, 2), ("Woodland", 3, 2), ("Mine", 2, 2)]);
    let best = solve_exact(&items, "coins", &counts, &ModuleLevels::default(), Goal::Earn { floors: &[] }, None, None).unwrap();
    let cost = [("coins", 69000.0), ("rough_lumber", 290.0), ("coarse_sifted_ore", 360.0)];
    let stock = [("coins", 9000.0), ("rough_lumber", 300.0), ("coarse_sifted_ore", 400.0)];
    let (plan, seconds) = solve_level_up(&items, &counts, &level_up(&cost, &stock));
    let expected = 60000.0 / best.rate_per_second;
    assert!((seconds - expected).abs() < 1e-4 * expected, "took {seconds}s, expected {expected}s");
    assert!((plan.rate_per_second - best.rate_per_second).abs() < 1e-6);
}

#[test]
fn level_up_priority_finds_the_bottleneck_and_preserves_the_pace_in_later_solves() {
    let mut ore = walking_item("level_ore", "Mine", 10.0, "coins");
    ore.sell_value = 0.0;
    let items = vec![ore, walking_item("coin_output", "Mine", 10.0, "coins"),
        walking_item("exp_output", "Well", 10.0, "aniimo_exp")];
    let counts = FacilityCounts::only(&[("Mine", 2, 1), ("Well", 1, 1)]);
    let modules = ModuleLevels::default();
    let cost = level_up(&[("coins", 1000.0), ("level_ore", 8640.0)], &[]);
    let base = Goal::Earn { floors: &[] };
    let fastest = solve_exact(&items, "coins", &counts, &modules,
        Goal::LevelUpPriority { base: &base, level_up: &cost, minimum: None }, None, None).unwrap();
    assert!((fastest.objective - 1.0).abs() < 1e-8);

    let retain = Goal::LevelUpPriority { base: &base, level_up: &cost, minimum: Some(fastest.objective) };
    let coins = solve_exact(&items, "coins", &counts, &modules, retain, None, None).unwrap();
    assert!((coins.rate_per_second - 0.1).abs() < 1e-8);
    check_plan(&coins, &items, "coins", &counts, &modules, Some(&cost)).unwrap();
    let exp = solve_exact(&items, "aniimo_exp", &counts, &modules, retain, None, None).unwrap();
    assert!((exp.rate_per_second - 0.1).abs() < 1e-8);
    assert!(exp.sold["coin_output"] >= 0.01);

    let floors = [("coins".into(), 0.2)];
    let coins_first = Goal::Earn { floors: &floors };
    let constrained = solve_exact(&items, "coins", &counts, &modules,
        Goal::LevelUpPriority { base: &coins_first, level_up: &cost, minimum: None }, None, None).unwrap();
    assert!(constrained.objective < 1e-8);
}

// The items come from Wood Blocks and Mineral Sand through the Woodworking Bench and Chimney
// Kiln, so the plan must run them, and has to give up some coins to make the byproducts.
#[test]
fn exact_level_up_makes_its_items_from_byproducts() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[
        ("Farmland", 6, 2),
        ("Woodland", 3, 2),
        ("Mine", 2, 2),
        ("Woodworking Bench", 1, 1),
        ("Chimney Kiln", 1, 1),
    ]);
    let cost = level_up(&[("coins", 69000.0), ("rough_lumber", 290.0), ("coarse_sifted_ore", 360.0)], &[]);
    let (plan, seconds) = solve_level_up(&items, &counts, &cost);
    assert!(plan.units.contains_key("rough_lumber") && plan.units.contains_key("coarse_sifted_ore"), "{plan:?}");
    let net = net_rates(&plan, &items);
    assert!(net["rough_lumber"] * seconds >= 290.0 * (1.0 - 2e-4));
    assert!(net["coarse_sifted_ore"] * seconds >= 360.0 * (1.0 - 2e-4));
    assert!(plan.rate_per_second * seconds >= 69000.0 * (1.0 - 2e-4));

    // Items in stock cut the time. Wood Blocks and Mineral Sand wouldn't: the Woodland and Mine
    // make plenty of both, and what sets the pace is the Bench and Kiln time to work them up.
    let stocked = level_up(
        &[("coins", 69000.0), ("rough_lumber", 290.0), ("coarse_sifted_ore", 360.0)],
        &[("rough_lumber", 145.0), ("coarse_sifted_ore", 180.0)],
    );
    let (_, sooner) = solve_level_up(&items, &counts, &stocked);
    assert!(sooner < seconds, "{sooner}s with half the items in stock, {seconds}s without");

    // Without the Bench the items can't be made at all.
    let no_bench = FacilityCounts::only(&[("Farmland", 6, 2), ("Woodland", 3, 2), ("Mine", 2, 2), ("Chimney Kiln", 1, 1)]);
    let fastest = solve_exact(&items, "coins", &no_bench, &ModuleLevels::default(), Goal::LevelUp(&cost), None, None).unwrap();
    assert!(fastest.objective < 1e-9, "pace {} without a Bench", fastest.objective);
}

// Each material recipe needs its own building, including ingredients of another recipe.
#[test]
fn exact_upgrade_chains_require_separate_recipe_buildings() {
    let Some(items) = load_items() else { return };
    let mut counts = FacilityCounts::only(&[
        ("Farmland", 6, 2), ("Woodland", 3, 2), ("Mine", 2, 2),
        ("Woodworking Bench", 1, 2), ("Chimney Kiln", 1, 2),
    ]);
    let cost = level_up(&[("coins", 680000.0), ("standard_planks", 320.0), ("sintered_ore_brick", 350.0)], &[]);
    let blocked = solve_exact(&items, "coins", &counts, &ModuleLevels::default(), Goal::LevelUp(&cost), None, None).unwrap();
    assert!(blocked.objective < 1e-9, "one building cannot run two recipes simultaneously");
    counts.set("Woodworking Bench", 2, 2); counts.set("Chimney Kiln", 2, 2);
    let (plan, _) = solve_level_up(&items, &counts, &cost);
    for name in ["rough_lumber", "standard_planks", "coarse_sifted_ore", "sintered_ore_brick"] {
        assert_eq!(plan.units.get(name), Some(&1));
    }
    let shown = to_production_plan(&plan, &items, "coins", &counts);
    for facility in ["Woodworking Bench", "Chimney Kiln"] {
        assert_eq!(shown.coin_items.iter().filter(|row| row.facility == facility).map(|row| row.facility_count).sum::<u32>(), 2);
    }
}

// Mineral Sand is plentiful here while Wood Blocks set the pace, so the Kiln turns the spare sand
// into Coarse-Sifted Ore and the ore is ready before the Rough Lumber.
#[test]
fn exact_level_up_processes_spare_byproducts() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[
        ("Woodland", 1, 1),
        ("Mine", 6, 3),
        ("Woodworking Bench", 1, 1),
        ("Chimney Kiln", 1, 1),
    ]);
    let cost = level_up(&[("coins", 1000.0), ("rough_lumber", 100.0), ("coarse_sifted_ore", 100.0)], &[]);
    let (plan, seconds) = solve_level_up(&items, &counts, &cost);
    let net = net_rates(&plan, &items);
    assert!((net["rough_lumber"] * seconds - 100.0).abs() < 0.05, "lumber {}", net["rough_lumber"] * seconds);
    assert!(net["coarse_sifted_ore"] * seconds > 150.0, "ore {}", net["coarse_sifted_ore"] * seconds);
}

/// Every item plus the Harvest Moon Festival's.
fn load_items_with_season() -> Option<Vec<ProductionItem>> {
    let mut items = load_items()?;
    let text = std::fs::read_to_string("data/harvest_moon_festival.csv").expect("season data");
    let mut season = aniimax::data::parse_season(&text).expect("season parses");
    aniimax::models::apply_watering(&mut season);
    items.extend(season);
    Some(items)
}

// Moonray Wheat is treated as unlimited, so season seeds cost nothing a plan counts and all six
// plots grow Moondew Radish or Waxing Moon Pepper (8 a batch, 74 coins each), far more per plot
// than potato.
#[test]
fn exact_season_crops_fill_every_plot() {
    let Some(items) = load_items_with_season() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 6, 2)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    let grow = items.iter().find(|i| i.name == "moondew_radish").unwrap().production_time;
    let expected = 6.0 * 8.0 * 74.0 / grow;
    assert!((plan.rate_per_second - expected).abs() < 1e-9, "got {}, expected {expected}", plan.rate_per_second);
}

// With 60 Moonray Wheat a day for seeds (4 a planting), the season crops are planted 15 times a
// day, which one plot covers (15 x 1800s), worth 8880 coins a day against a potato plot's 2700;
// the other five plots grow potato.
#[test]
fn test_exact_season_currency_budget_caps_seeds() {
    let Some(mut items) = load_items_with_season() else { return };
    for terms in items.iter_mut().filter_map(|i| i.season.as_mut()) {
        terms.currency_per_day = Some(60.0);
    }
    let counts = FacilityCounts::only(&[("Farmland", 6, 2)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    let time = |name: &str| items.iter().find(|i| i.name == name).unwrap().production_time;
    let expected = 15.0 * 8.0 * 74.0 / PACE_UNIT + 5.0 * (2.0 * 8.0 - 1.0) / time("potato");
    assert!((plan.rate_per_second - expected).abs() < 1e-9, "got {}, expected {expected}", plan.rate_per_second);

    // The re-check catches a plan spending more than the budget.
    let mut over = plan.clone();
    let crop = over.recipe_rates.keys().find(|n| n.starts_with("moondew") || n.starts_with("waxing")).unwrap().clone();
    *over.recipe_rates.get_mut(&crop).unwrap() *= 1.5;
    let err = check_plan(&over, &items, "coins", &counts, &ModuleLevels::default(), None).unwrap_err();
    assert!(err.contains("budget"), "{err}");
}

// Points as a priority: every season crop sold raw counts 1, which beats cooking 16 of them into
// something worth 8 at most, so the most points is all six plots sold raw. The coin plan that has
// to keep that many points is then the same as the best coin plan.
#[test]
fn exact_season_points_are_a_priority() {
    let Some(items) = load_items_with_season() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 6, 2), ("Simmering Pot", 1, 1), ("Tidewhisper Sandcastle", 1, 1)]);
    let modules = ModuleLevels::default();
    let points = aniimax::models::SEASON_POINTS;
    let most = solve_exact(&items, points, &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!(most.proven_optimal);
    let grow = items.iter().find(|i| i.name == "moondew_radish").unwrap().production_time;
    assert!((most.rate_per_second - 6.0 * 8.0 / grow).abs() < 1e-9, "{} points a second", most.rate_per_second);
    check_plan(&most, &items, points, &counts, &modules, None).expect("points plan passes its re-check");
    let floors = vec![(points.to_string(), most.rate_per_second)];
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &floors }, None, None).unwrap();
    assert!(plan.proven_optimal);
    check_plan(&plan, &items, "coins", &counts, &modules, None).expect("coin plan passes its re-check");
    let kept = aniimax::exact::target_rate(&plan, &items, points);
    // Floors leave 0.01% of slack for the solver's tolerances.
    assert!(kept >= most.rate_per_second * (1.0 - 1.01e-4), "kept {kept} of {} points a second", most.rate_per_second);
}

/// Every item plus Magical Wonder Night's.
fn load_items_with_wonder_night() -> Option<Vec<ProductionItem>> {
    let mut items = load_items()?;
    let text = std::fs::read_to_string("data/magical_wonder_night.csv").expect("season data");
    let mut season = aniimax::data::parse_season(&text).expect("season parses");
    aniimax::models::apply_watering(&mut season);
    items.extend(season);
    Some(items)
}

#[test]
fn test_crop_variety_keeps_season_crops_and_priority_on_higher_level_plots() {
    let Some(mut items) = load_items_with_wonder_night() else { return };
    items.iter_mut().filter(|item| item.season.is_some()).for_each(|item| item.sell_value = 1.0);
    let counts = FacilityCounts::only(&[("Farmland", 6, 6), ("Sunlamp", 1, 1), ("Heat Furnace", 1, 1), ("Cooling Unit", 1, 1)]);
    let modules = ModuleLevels::default();
    let solve = |currency, goal| solve_exact(&items, currency, &counts, &modules, goal, None, None).unwrap();
    let coverage = solve("coins", Goal::CropVariety { seasonal_only: false });
    let earn = |floors| Goal::EarnWithCropVariety {
        minimum: coverage.objective as u32,
        seasonal_only: false,
        floors,
    };
    let points = aniimax::models::SEASON_POINTS;
    let most_points = solve(points, earn(&[]));
    let floors = [(points.to_owned(), most_points.objective)];
    let plan = solve("coins", earn(&floors));
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    for name in ["magic_pumpkin", "memory_lanternfruit", "ginseng", "grape", "premium_wheat"] {
        assert!(plan.recipe_rates.keys().any(|recipe| aniimax::models::base_item_name(recipe) == name));
    }
    let points_kept = aniimax::exact::target_rate(&plan, &items, points);
    let coins_only = solve("coins", earn(&[]));
    assert!(points_kept >= most_points.objective * (1.0 - 1.01e-4));
    assert!(points_kept > aniimax::exact::target_rate(&coins_only, &items, points));
}

#[test]
fn test_season_planting_respects_the_seed_budget() {
    let Some(mut items) = load_items_with_wonder_night() else { return };
    for season in items.iter_mut().filter_map(|item| item.season.as_mut()) {
        season.currency_per_day = Some(4.0); // One batch of either event crop.
    }
    let counts = FacilityCounts::only(&[("Farmland", 4, 6), ("Sunlamp", 1, 1)]);
    let coverage = solve_exact(&items, "coins", &counts, &ModuleLevels::default(),
        Goal::CropVariety { seasonal_only: true }, None, None).unwrap();
    assert_eq!(coverage.objective, 1.0);
}

#[test]
fn test_season_crop_minimums_reserve_plots_even_when_budget_slows_harvest() {
    let Some(mut items) = load_items_with_wonder_night() else { return };
    let mut counts = FacilityCounts::only(&[("Farmland", 8, 6), ("Sunlamp", 1, 1)]);
    counts.set_season_crop_minimums([("magic_pumpkin".into(), 4), ("memory_lanternfruit".into(), 4)].into());
    for season in items.iter_mut().filter_map(|item| item.season.as_mut()) {
        season.currency_per_day = Some(1800.0); // Eight plots at full speed would cost 2048.
    }
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let plan = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    assert_eq!(plan.units.get("magic_pumpkin"), Some(&4));
    assert_eq!(plan.units.get("memory_lanternfruit"), Some(&4));
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();

    for season in items.iter_mut().filter_map(|item| item.season.as_mut()) {
        season.currency_per_day = Some(4.0);
    }
    assert!(solve_exact(&items, "coins", &counts, &modules, goal, None, None).is_none());
}

// Magic Pumpkin and Memory Lanternfruit are Adequate, so they grow only under a Sunlamp: without
// one the plan can't touch them, and with one it grows them (8 a batch at 61 coins, seeds paid in
// Weird Jelly Beans, beating lavender, the other Adequate crop at that level).
#[test]
fn test_exact_wonder_night_crops_need_a_sunlamp() {
    let Some(items) = load_items_with_wonder_night() else { return };
    let modules = ModuleLevels::default();
    let season_crop = |plan: &ExactPlan| plan.recipe_rates.keys().any(|n| n.starts_with("magic_pumpkin") || n.starts_with("memory_lanternfruit"));
    let without = solve_and_check(&items, &FacilityCounts::only(&[("Farmland", 4, 5)]), &modules);
    assert!(!season_crop(&without), "grew a season crop with no Sunlamp: {:?}", without.recipe_rates);
    let with = solve_and_check(&items, &FacilityCounts::only(&[("Farmland", 4, 5), ("Sunlamp", 1, 1)]), &modules);
    assert!(season_crop(&with), "no season crop under the Sunlamp: {:?}", with.recipe_rates);
    assert!(with.rate_per_second > without.rate_per_second);
}

// During a season, a level-up plan keeps the soonest level-up's pace and puts what that leaves
// over into the season's points before the coin solve, which keeps them: the plan still levels up
// as soon, and makes the season's items even where they pay too little for a coin plan to bother.
// That's Magical Wonder Night at RV 15, where going for coins at the level-up's pace grew none;
// here every season item sells for 1 coin, so a coin plan never makes one.
#[test]
fn test_exact_level_up_makes_season_points_at_its_pace() {
    let Some(mut items) = load_items_with_wonder_night() else { return };
    items.iter_mut().filter(|i| i.season.is_some()).for_each(|i| i.sell_value = 1.0);
    let counts = FacilityCounts::only(&[
        ("Farmland", 8, 5),
        ("Sunlamp", 1, 1),
        ("Woodland", 3, 2),
        ("Mine", 2, 2),
        ("Woodworking Bench", 1, 1),
        ("Chimney Kiln", 1, 1),
        ("Crafting Table", 1, 4),
        ("Simmering Pot", 1, 3),
        ("Well", 2, 2),
    ]);
    let modules = ModuleLevels::default();
    let points = aniimax::models::SEASON_POINTS;
    let cost = level_up(&[("coins", 69000.0), ("rough_lumber", 290.0), ("coarse_sifted_ore", 360.0)], &[]);
    let fastest = solve_exact(&items, "coins", &counts, &modules, Goal::LevelUp(&cost), None, None).unwrap();
    assert!(fastest.proven_optimal && fastest.objective > 0.0);
    let pace = fastest.objective;

    // Coins alone at that pace, as before: no season items.
    let coins_only = solve_exact(&items, "coins", &counts, &modules, Goal::EarnWhileLevelingUp(&cost, pace, &[]), None, None).unwrap();
    assert!(aniimax::exact::target_rate(&coins_only, &items, points) < 1e-12, "{:?}", coins_only.recipe_rates);

    let most = solve_exact(&items, "coins", &counts, &modules, Goal::MostWhileLevelingUp(&cost, pace, points), None, None).unwrap();
    assert!(most.proven_optimal);
    assert!(most.pace.unwrap() >= pace * (1.0 - 2e-4), "pace {:?} below {pace}", most.pace);
    check_plan(&most, &items, "coins", &counts, &modules, Some(&cost)).expect("points plan passes its re-check");
    let most_points = aniimax::exact::target_rate(&most, &items, points);
    assert!((most.objective - most_points).abs() < 1e-9, "objective {} is not its points {most_points}", most.objective);
    assert!(most_points > 0.0, "no season points at the level-up's pace: {:?}", most.recipe_rates);

    let floors = vec![(points.to_string(), most_points)];
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::EarnWhileLevelingUp(&cost, pace, &floors), None, None).unwrap();
    assert!(plan.proven_optimal);
    assert!(plan.pace.unwrap() >= pace * (1.0 - 2e-4), "pace {:?} below {pace}", plan.pace);
    check_plan(&plan, &items, "coins", &counts, &modules, Some(&cost)).expect("plan passes its re-check");
    let kept = aniimax::exact::target_rate(&plan, &items, points);
    assert!(kept >= most_points * (1.0 - 1.01e-4), "kept {kept} of {most_points} points a second");
    assert!(plan.recipe_rates.keys().any(|n| n.starts_with("magic_pumpkin") || n.starts_with("memory_lanternfruit")), "{:?}", plan.recipe_rates);

    // Spare Bench and Kiln time still goes to the level-up, keeping the points too.
    let stocked =
        solve_exact(&items, "coins", &counts, &modules, Goal::StockUp(&cost, pace, plan.rate_per_second, &floors), None, None).unwrap();
    check_plan(&stocked, &items, "coins", &counts, &modules, Some(&cost)).expect("stocked plan passes its re-check");
    assert!(aniimax::exact::target_rate(&stocked, &items, points) >= most_points * (1.0 - 1.01e-4));
}

// A goal counts each item from its first batch, so what makes a priority is split by item with
// its wait; the rates still add up to the priority's own rate, for a byproduct and for points.
#[test]
fn exact_target_streams_add_up_to_the_rate() {
    let Some(items) = load_items_with_season() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 6, 2), ("Woodland", 4, 2), ("Jukebox Dryer", 1, 2)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    for target in ["Wood Blocks", aniimax::models::SEASON_POINTS] {
        let streams = aniimax::exact::target_streams(&plan, &items, target);
        assert!(!streams.is_empty(), "nothing makes {target}");
        let total: f64 = streams.iter().map(|(rate, _)| rate).sum();
        let rate = aniimax::exact::target_rate(&plan, &items, target);
        assert!((total - rate).abs() < 1e-12, "{target}: streams {total}, rate {rate}");
        assert!(streams.iter().all(|&(_, lead)| lead > 0.0), "{target}: a stream with no wait");
    }
}

// Three plots of Sugarcane want Scorching, and one Heat Furnace covers all three, so a plan with
// two Furnaces owned sets up just the one: the second would earn nothing and need its own Aniimo.
#[test]
fn exact_uses_the_fewest_environment_buildings() {
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 3, 5), ("Heat Furnace", 2, 1)]);
    let plan = solve_and_check(&items, &counts, &ModuleLevels::default());
    assert_eq!(plan.units.get("sugarcane"), Some(&3), "units {:?}", plan.units);
    let buildings: u32 = plan.environment.iter().map(|e| e.count).sum::<u32>() + 2 * plan.pairs.iter().map(|p| p.count).sum::<u32>();
    assert_eq!(buildings, 1, "environment {:?}, pairs {:?}", plan.environment, plan.pairs);
    // What the plan reports earning leaves the tie-break out.
    let recomputed = check_plan(&plan, &items, "coins", &counts, &ModuleLevels::default(), None).unwrap();
    assert!((plan.objective - recomputed).abs() < 1e-9, "objective {} vs {recomputed}", plan.objective);
}

#[test]
fn repeated_climate_pairs_distribute_plots_across_individual_instances() {
    use aniimax::coverage::{building_size, Offset};
    use aniimax::exact::ExactPair;
    use aniimax::models::FacilityPlacement;

    let specs = [("Woodland", "Scorching", 7), ("Tidewhisper Sandcastle", "Warm", 1), ("Farmland", "Cool", 5)];
    let counts = FacilityCounts::only(&[("Woodland", 7, 1), ("Tidewhisper Sandcastle", 1, 1), ("Farmland", 5, 1)]);
    let mut items: Vec<_> = specs.iter().map(|(name, _, _)| walking_item(name, name, 10.0, "coins")).collect();
    let mut plan = solve_exact(&items, "coins", &counts, &ModuleLevels::default(), Goal::Earn { floors: &[] }, None, None).unwrap();
    for (item, (_, mode, _)) in items.iter_mut().zip(specs) {
        item.environment = Some(mode.into());
    }
    plan.pairs = vec![ExactPair {
        buildings: ("Heat Furnace".into(), "Cooling Unit".into()), modes: ("Scorching".into(), "Cool".into()),
        offset: Offset::new(6, 5), count: 2,
        zone_modes: specs.map(|(_, mode, _)| Some(mode.into())),
        zone_covers: specs.map(|(facility, _, total)| vec![(facility.into(), (total + 1) / 2)]),
    }];
    let touches = |p: &FacilityPlacement, x: f64, y: f64, size: f64| {
        p.x < x + size && x < p.x + p.size && p.y < y + size && y < p.y + p.size
    };
    for shared in [true, false] {
        if !shared { plan.units.remove("Tidewhisper Sandcastle"); }
        let report = to_production_plan(&plan, &items, "coins", &counts);
        let assignments = &report.environment_assignments;
        assert_eq!(assignments.len(), if shared { 3 } else { 2 });
        for (zone, (facility, mode, total)) in specs.iter().enumerate() {
            if !shared && zone == 1 { continue; }
            let row = assignments.iter().find(|row| row.mode == *mode).unwrap();
            assert_eq!(row.covered, vec![((*facility).to_string(), *total)]);
            assert_eq!(row.partner.is_some(), shared);
            assert_eq!(row.units, 2);
            assert_eq!(row.layouts.len(), 2);
            for (i, plots) in row.layouts.iter().enumerate() {
                assert_eq!(plots.len() as u32, total / 2 + u32::from(i < (total % 2) as usize));
                for plot in plots {
                    assert_eq!(plot.facility, *facility);
                    assert_eq!((plot.x * 4.0).fract(), 0.0);
                    assert_eq!((plot.y * 4.0).fract(), 0.0);
                    let size = building_size(&row.building);
                    assert!(!touches(plot, 0.0, 0.0, size));
                    let first = touches(plot, size / 2.0 - 4.5, size / 2.0 - 4.5, 9.0);
                    if shared {
                        assert!(!touches(plot, 6.0, 5.0, 2.0));
                        let second = touches(plot, 6.0 + 1.0 - 4.5, 5.0 + 1.0 - 4.5, 9.0);
                        assert_eq!((first, second), [(true, false), (true, true), (false, true)][zone]);
                    } else { assert!(first); }
                }
            }
        }
        for i in 0..2 {
            for row in assignments {
                let mut plots: Vec<_> = row.layouts[i].iter().collect();
                if shared {
                    plots = assignments.iter().flat_map(|r| r.layouts[i].iter()).collect();
                }
                for (j, p) in plots.iter().enumerate() {
                    assert!(plots[j+1..].iter().all(|q| !touches(p, q.x, q.y, q.size)));
                }
            }
        }
    }
}

/// The data's items reworked for `crew` (see `aniimax::models::crew_variants`).
fn crew_items(crew: &aniimax::models::Crew) -> Option<Vec<ProductionItem>> {
    let items = load_items()?;
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let steps = aniimax::data::load_grower_steps(Path::new("data")).unwrap();
    Some(aniimax::models::crew_variants(items, crew, &requirements, &steps))
}

/// A roster of `(count, [(ability, level)])`, with the game's environment buildings and no
/// personality bonuses.
fn crew_of(members: &[(u32, &[(&str, u32)])]) -> aniimax::models::Crew {
    aniimax::models::Crew {
        assumed_from: None,
        members: members
            .iter()
            .map(|(count, abilities)| aniimax::models::RosterAniimo {
                count: *count,
                abilities: abilities.iter().map(|(a, l)| (a.to_string(), *l)).collect(),
                personalities: Vec::new(),
                family: abilities.iter().any(|(a, _)| *a == "Leisure").then(|| "1017".to_string()),
                locked_facilities: Vec::new(),
            })
            .collect(),
        residents: ["Tidewhisper Sandcastle", "Dewy House", "Nimbus Bed", "Starfall Hammock", "Floral Windmill"]
            .into_iter()
            .map(String::from)
            .collect(),
        environment: [("Heat Furnace", "Fire"), ("Cooling Unit", "Ice"), ("Sunlamp", "Light")]
            .into_iter()
            .map(|(b, a)| (b.to_string(), a.to_string()))
            .collect(),
        personalities: Default::default(),
    }
}

fn solve_with_crew(counts: &FacilityCounts, crew: aniimax::models::Crew) -> (ExactPlan, Vec<ProductionItem>) {
    let items = crew_items(&crew).expect("data");
    let mut counts = counts.clone();
    counts.set_crew(crew);
    counts.set_grower_steps(aniimax::data::load_grower_steps(Path::new("data")).unwrap());
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, Some(Duration::from_secs(60)), None)
        .expect("exact plan");
    assert!(plan.proven_optimal, "not proven optimal");
    check_plan(&plan, &items, "coins", &counts, &modules, None).expect("plan passes its re-check");
    (plan, items)
}

// Four Mines, but only one level-4 Earth Aniimo to work them: it has one day to spread over the
// four, so the plan makes exactly a quarter of what four such Aniimo would.
#[test]
fn crew_one_aniimo_works_one_day() {
    if load_items().is_none() {
        return;
    }
    let counts = FacilityCounts::only(&[("Mine", 4, 3)]);
    let (one, _) = solve_with_crew(&counts, crew_of(&[(1, &[("Earth", 4)])]));
    let (four, _) = solve_with_crew(&counts, crew_of(&[(4, &[("Earth", 4)])]));
    assert!(four.rate_per_second > 0.0);
    assert!((one.rate_per_second * 4.0 - four.rate_per_second).abs() < 1e-9, "one {} vs four {}", one.rate_per_second, four.rate_per_second);
}

#[test]
fn versatile_crew_replaces_an_equally_fast_specialist_without_changing_production() {
    use aniimax::exact::{check_plan_with_workload, prefer_versatile_crew};
    let Some(originals) = load_items() else { return };
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let crew = crew_of(&[
        (1, &[("Earth", 4)]),
        (1, &[("Earth", 1), ("Water", 3), ("Fire", 3)]),
        (1, &[("Earth", 4), ("Hauling", 4)]),
    ]);
    let crops = aniimax::models::GrowerSteps::default();
    let items = aniimax::models::crew_variants(
        originals.into_iter().filter(|item| item.name == "rock").collect(), &crew, &requirements, &crops,
    );
    let starting_items = items.iter().filter(|item| item.crew.is_none_or(|member| member == 0)).cloned().collect::<Vec<_>>();
    let modules = ModuleLevels::default();
    for walking in [0.0, 15.0] {
        let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]);
        counts.set_crew(crew.clone());
        counts.set_movement_seconds(walking);
        let mut plan = solve_exact(&starting_items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
        let (income, mut workload) = check_plan_with_workload(&plan, &items, "coins", &counts, &modules, None).unwrap();
        let original_rate = plan.recipe_rates["rock__by0"];
        prefer_versatile_crew(&mut plan, &mut workload, &items, "coins", &counts, &modules, None);
        assert_eq!(plan.recipe_rates.get("rock__by2"), Some(&original_rate));
        assert_eq!(plan.recipe_rates.len(), 1);
        assert_eq!(workload[0], 0.0);
        assert!(workload[2] > 0.0);
        assert_eq!(check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap(), income);
    }
}

#[test]
fn versatile_crew_prefers_a_crop_specialist_to_an_equally_fast_courier() {
    use aniimax::exact::{check_plan_with_workload, prefer_versatile_crew};
    let items: Vec<_> = load_items().unwrap().into_iter().filter(|item| item.name == "wheat").collect();
    let mut counts = FacilityCounts::only(&[("Farmland", 4, 1)]);
    counts.set_grower_steps(aniimax::data::load_grower_steps(Path::new("data")).unwrap());
    counts.set_crew(crew_of(&[
        (1, &[("Earth", 1), ("Grass", 1), ("Dark", 1), ("Hauling", 3)]),
        (1, &[("Earth", 1), ("Grass", 1), ("Dark", 1)]),
    ]));
    let modules = ModuleLevels::default();
    let mut plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!(!plan.crop_staffing.is_empty());
    for (_, _, member, _) in &mut plan.crop_staffing { *member = 0; }
    let (income, mut busy) = check_plan_with_workload(&plan, &items, "coins", &counts, &modules, None).unwrap();
    prefer_versatile_crew(&mut plan, &mut busy, &items, "coins", &counts, &modules, None);
    assert!(plan.crop_staffing.iter().all(|(_, _, member, _)| *member == 1));
    assert_eq!(check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap(), income);
}

#[test]
fn reserve_crew_fills_open_shifts_and_prefers_equally_fast_owned_aniimo() {
    let mut crew = crew_of(&[(1, &[("Earth", 3)])]);
    crew.add_reserve_workers([("Earth", 1), ("Earth", 2), ("Fire", 4), ("Lightning", 1)], 4);
    assert_eq!(crew.assumed_from, Some(1));
    assert_eq!(crew.members.len(), 3);
    assert!(crew.can_work(0, "Earth", 1));
    assert!(crew.can_work(1, "Earth", 1));
    assert!(crew.can_work(1, "Earth", 2));
    assert!(!crew.can_work(1, "Earth", 4));
    assert!(crew.can_work(2, "Lightning", 1));
    assert_eq!(crew.members[1].level("Earth"), 3);
    assert_eq!(crew.members[1].count, 4);
    assert!(crew.members[1].personalities.is_empty());
    let counts = FacilityCounts::only(&[("Mine", 4, 1)]);
    let (plan, _) = solve_with_crew(&counts, crew);
    assert_eq!(plan.units.get("rock__by0"), Some(&1));
    assert_eq!(plan.units.get("rock__by1"), Some(&3));
}

// A Heat Furnace needs a Fire Aniimo on it all day. Without one, Sugarcane (which wants Scorching)
// can only grow uncovered; with one, it's covered and the plan says who staffs the Furnace.
// Farmland jobs need Earth, Grass and Dark, so the roster has someone for those too.
#[test]
fn crew_staffs_environment_buildings() {
    if load_items().is_none() {
        return;
    }
    let counts = FacilityCounts::only(&[("Farmland", 3, 5), ("Heat Furnace", 1, 1)]);
    let farmer: &[(&str, u32)] = &[("Earth", 1), ("Grass", 1), ("Dark", 1)];
    let (without, _) = solve_with_crew(&counts, crew_of(&[(1, farmer)]));
    assert!(without.environment.is_empty() && without.staffing.is_empty(), "no one to staff it: {:?}", without.environment);
    let crew = crew_of(&[(1, farmer), (1, &[("Fire", 2)])]); // Scorching needs Fire 2.
    let (with, items) = solve_with_crew(&counts, crew.clone());
    assert_eq!(with.environment.iter().map(|e| e.count).sum::<u32>(), 1);
    assert_eq!(with.staffing.len(), 1);
    assert_eq!(with.staffing[0].1, 1, "staffed by the Fire Aniimo");
    assert!((with.staffing[0].2 - 1.0).abs() < 1e-9);
    assert!(with.rate_per_second > without.rate_per_second);
    let mut half_shifts = with.clone();
    half_shifts.staffing = vec![("Heat Furnace".into(), 1, 0.5), ("Heat Furnace".into(), 1, 0.5)];
    let mut staffed_counts = counts.clone();
    staffed_counts.set_crew(crew);
    staffed_counts.set_grower_steps(aniimax::data::load_grower_steps(Path::new("data")).unwrap());
    let error = check_plan(&half_shifts, &items, "coins", &staffed_counts, &ModuleLevels::default(), None).unwrap_err();
    assert!(error.contains("requires whole dedicated Aniimo"), "{error}");
}

// Nobody to sow or reap: no crop can be grown at all.
#[test]
fn crew_crops_need_their_jobs_done() {
    if load_items().is_none() {
        return;
    }
    let counts = FacilityCounts::only(&[("Farmland", 3, 5)]);
    let (plan, _) = solve_with_crew(&counts, crew_of(&[(2, &[("Fire", 3)])]));
    assert!(plan.recipe_rates.is_empty(), "grew {:?}", plan.recipe_rates);
}


// Watering only speeds crops up: with nobody to water them they still grow, at their unwatered
// time. Six level-2 plots of potato (2 per batch, sells for 8, seed 1) take 640s unwatered and
// 480s watered.
#[test]
fn crew_without_water_grows_unwatered() {
    if load_items().is_none() {
        return;
    }
    let counts = FacilityCounts::only(&[("Farmland", 6, 2)]);
    let farmer: &[(&str, u32)] = &[("Earth", 1), ("Grass", 1), ("Dark", 1)];
    let (dry, _) = solve_with_crew(&counts, crew_of(&[(1, farmer)]));
    let (wet, _) = solve_with_crew(&counts, crew_of(&[(1, farmer), (1, &[("Water", 1)])]));
    assert!((dry.rate_per_second - 6.0 * 15.0 / 640.0).abs() < 1e-9, "unwatered {}", dry.rate_per_second);
    assert!((wet.rate_per_second - 6.0 * 15.0 / 480.0).abs() < 1e-9, "watered {}", wet.rate_per_second);
}

// A full production shift leaves no free time for even short per-harvest work.
// This holds without electricity and with electricity enabled but no team cap.
#[test]
fn crop_jobs_share_roster_time_without_a_team_limit() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerStep, GrowerSteps};
    use aniimax::power::{Electricity, PowerPlan};
    let originals = load_items().unwrap();
    for (ability, job) in [("Water", "Watering"), ("Grass", "Collecting"), ("Earth", "Reclaiming"), ("Dark", "Reaping")] {
        let mut crop = originals.iter().find(|i| i.name == "potato").unwrap().clone();
        crop.production_time = 10.0;
        crop.facility_level = 1;
        crop.yield_amount = 1;
        crop.sell_currency = "aniimo_exp".into();
        crop.sell_value = 1.0;
        crop.cost = None;
        let mut production = originals.iter().find(|i| i.name == "fresh_water").unwrap().clone();
        production.facility_level = 1;
        production.workload = Some(10.0);
        production.yield_amount = 1;
        production.sell_value = 20.0;
        let mut requirements = AniimoRequirements::default();
        requirements.insert("fresh_water", ability, 1);
        let mut steps = GrowerSteps::default();
        steps.insert("potato", GrowerStep { step: job.into(), ability: ability.into(), min_level: 1, workload: 3.0 });
        let crew = crew_of(&[(2, &[(ability, 3), ("Water", 3)])]);
        let items = crew_variants(vec![crop, production], &crew, &requirements, &steps);
        for electricity in [false, true] {
            let mut counts = FacilityCounts::only(&[("Farmland", 1, 1), ("Well", 2, 1)]);
            counts.set_crew(crew.clone());
            counts.set_grower_steps(steps.clone());
            if electricity { counts.set_power(PowerPlan {
                grid: Electricity { watts: 600, percent: 100, max_aniimo: None }, grower_steps: steps.clone(), automatic: None,
            }); }
            let modules = ModuleLevels::default();
            let floors = [("aniimo_exp".to_string(), 0.1)];
            let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &floors }, None, None).unwrap();
            check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
            let crop_busy: f64 = plan.crop_staffing.iter().map(|(_, _, _, busy)| busy).sum();
            let production_busy: f64 = plan.recipe_rates.iter().filter_map(|(name, rate)| {
                let recipe = items.iter().find(|i| &i.name == name)?;
                recipe.crew.map(|_| rate * recipe.production_time)
            }).sum();
            assert!(crop_busy > 0.0, "{job} was free");
            let harvests = plan.recipe_rates.get("potato").copied().unwrap_or(0.0);
            let job_seconds = aniimax::models::Worker::new(3, false).seconds_for(3.0, 1, true);
            assert!((crop_busy - harvests * job_seconds).abs() < 1e-6, "{job} ignores ability level");
            assert!(production_busy < 2.0 - 1e-5, "{job} added to two full production shifts");
            assert!((production_busy + crop_busy - 2.0).abs() < 1e-6);
            let mut unchecked = plan.clone();
            unchecked.crop_staffing.clear();
            assert!(check_plan(&unchecked, &items, "coins", &counts, &modules, None).is_err(), "missing {job} staffing passed re-check");
        }
    }
}

// Each roster member able to work a recipe gets a copy of it, timed for that member; the recipe
// itself stays for its price, can't be made as it is, and takes the fastest member's time.
#[test]
fn crew_copies_are_timed_per_member() {
    let crew = crew_of(&[(1, &[("Earth", 1)]), (1, &[("Earth", 4)])]);
    let Some(items) = crew_items(&crew) else { return };
    let rocks: Vec<&ProductionItem> = items.iter().filter(|i| aniimax::models::base_item_name(&i.name) == "rock").collect();
    let copy = |member: usize| rocks.iter().find(|i| i.crew == Some(member)).expect("a copy per member");
    assert_eq!(copy(0).name, "rock__by0");
    assert!(copy(1).production_time < copy(0).production_time, "the level-4 Aniimo is faster");
    let original = rocks.iter().find(|i| i.crew.is_none()).expect("the recipe itself stays");
    assert_eq!(original.facility_level, u32::MAX);
    assert!((original.production_time - copy(1).production_time).abs() < 1e-9);
}

// A resident facility keeps its Aniimo all day: two Sandcastles need two Leisure Aniimo.
#[test]
fn crew_residents_take_a_whole_aniimo() {
    if load_items().is_none() {
        return;
    }
    let counts = FacilityCounts::only(&[("Tidewhisper Sandcastle", 2, 1)]);
    let sandcastles = |plan: &ExactPlan, items: &[ProductionItem]| -> u32 {
        plan.units
            .iter()
            .filter(|(name, _)| items.iter().any(|i| &i.name == *name && i.facility == "Tidewhisper Sandcastle"))
            .map(|(_, &n)| n)
            .sum()
    };
    let (one, items) = solve_with_crew(&counts, crew_of(&[(1, &[("Leisure", 2)])]));
    assert_eq!(sandcastles(&one, &items), 1);
    let (two, items) = solve_with_crew(&counts, crew_of(&[(2, &[("Leisure", 2)])]));
    assert_eq!(sandcastles(&two, &items), 2);
}

#[test]
fn leisure_work_requires_the_recipes_family_even_at_level_four() {
    use aniimax::models::{crew_variants, GrowerSteps};
    let originals = load_items().unwrap();
    let requirements = load_aniimo_requirements(Path::new("data")).unwrap();
    let mut crew = crew_of(&[(1, &[("Leisure", 4)]), (1, &[("Leisure", 4)]), (2, &[("Leisure", 4)])]);
    crew.members[0].family = Some("1035".into()); // Dewy
    crew.members[1].family = Some("1026".into()); // Nimbi
    crew.members[2].family = None;
    let steps = GrowerSteps::default();
    let items = crew_variants(originals.clone(), &crew, &requirements, &steps);
    let workers = |item: &str| items.iter().filter(|r| aniimax::models::base_item_name(&r.name) == item)
        .filter_map(|r| r.crew).collect::<Vec<_>>();
    assert_eq!(workers("aromathyst"), vec![0]);
    assert_eq!(workers("quick_aromathyst"), vec![0]);
    assert_eq!(workers("wool"), vec![1]);
    assert!(workers("petals").is_empty(), "Iris is required even in the same Nimbus Bed");
    assert!(workers("pearl").is_empty());
    let mut counts = FacilityCounts::only(&[("Nimbus Bed", 1, 3), ("Tidewhisper Sandcastle", 1, 3)]);
    counts.set_crew(crew.clone());
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert!(plan.recipe_rates.keys().all(|name| name == "wool__by1" || name == "quick_wool__by1"));
    assert!(!plan.recipe_rates.is_empty());

    crew.add_reserve_workers([("Leisure", 1)], 2);
    assert_eq!(crew.members.len(), 3, "no universal Leisure reserve");
    let families: std::collections::BTreeSet<_> =
        originals.iter().filter_map(|r| requirements.family(&r.name)).collect();
    crew.add_reserve_families(families.iter().copied(), 2);
    assert_eq!(crew.assumed_from, Some(3));
    let reserves = &crew.members[3..];
    assert_eq!(reserves.len(), families.len());
    assert_eq!(reserves.iter().filter_map(|member| member.family.as_deref()).collect::<std::collections::BTreeSet<_>>(), families);
    assert!(reserves.iter().all(|member| member.count == 2 && member.level("Leisure") == 3));
    let assumed = crew_variants(originals, &crew, &requirements, &steps);
    for r in assumed.iter().filter(|r| r.crew.is_some()) {
        if let Some(family) = requirements.family(&r.name) {
            assert_eq!(crew.members[r.crew.unwrap()].family.as_deref(), Some(family));
        }
    }
}

fn walking_item(name: &str, facility: &str, seconds: f64, currency: &str) -> ProductionItem {
    let mut item = load_items().unwrap().into_iter().find(|r| r.name == "fresh_water").unwrap();
    item.name = name.into(); item.facility = facility.into(); item.production_time = seconds;
    item.workload = Some(seconds); item.sell_currency = currency.into(); item.sell_value = 1.0;
    item.yield_amount = 1; item.facility_level = 1; item.module_requirement = None;
    item.byproduct = None; item.environment = None; item.cost = None;
    item
}

#[test]
fn profitable_processing_uses_spare_owned_worker_time_before_selling_raw_surplus() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let mut raw = walking_item("spare_raw", "Raw Source", 1000.0, "coins");
    raw.workload = None;
    let mut processed = walking_item("spare_processed", "Spare Processor", 100.0, "coins");
    processed.raw_materials = Some(vec![raw.name.clone()]);
    processed.required_amount = Some(vec![1]);
    processed.sell_value = 30.0;
    let mut occupied = walking_item("spare_other_job", "Other Processor", 100.0, "aniimo_exp");
    occupied.raw_materials = Some(vec![]);
    occupied.required_amount = Some(vec![]);
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&processed.name, "Artisanship", 1).insert(&occupied.name, "Artisanship", 1);
    for walking in [0.0, 5.0] {
        for occupied_rate in [0.005, 0.01] {
            // The same owned Aniimo has either half a day free or a full-day priority job.
            let crew = crew_of(&[(1, &[("Artisanship", 1)])]);
            let items = crew_variants(vec![raw.clone(), processed.clone(), occupied.clone()],
                &crew, &requirements, &GrowerSteps::default());
            let raw_capacity = 1.0 / items.iter().find(|item| item.name == raw.name).unwrap().production_time;
            let mut counts = FacilityCounts::only(&[("Raw Source", 1, 1), ("Spare Processor", 1, 1), ("Other Processor", 1, 1)]);
            counts.set_crew(crew); counts.set_movement_seconds(walking);
            let floors = [("aniimo_exp".into(), occupied_rate)];
            let goal = Goal::Earn { floors: &floors };
            let modules = ModuleLevels::default();
            let plan = solve_exact(&items, "coins", &counts, &modules, goal, Some(Duration::from_secs(5)), None).unwrap();
            assert!(plan.proven_optimal);
            check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
            let raw_sold = plan.sold.get(&raw.name).copied().unwrap_or(0.0);
            let processed_sold = plan.sold.get(&processed.name).copied().unwrap_or(0.0);
            if occupied_rate < 0.01 {
                assert!(raw_sold < 1e-8, "walking={walking}: spare worker must process the surplus");
                assert!((processed_sold - raw_capacity).abs() < 1e-8);
            } else {
                // Currency floors have 1e-4 relative slack; only that numerical allowance
                // can be used by another job when the main job occupies the full day.
                assert!(processed_sold <= 1.01e-6, "a full-day worker cannot also process surplus");
                assert!((raw_sold + processed_sold - raw_capacity).abs() < 1e-8);
            }
        }
    }
}

#[test]
fn idle_dedicated_posts_are_removed_together_with_idle_machines() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let first = walking_item("active_post", "Mine", 10.0, "coins");
    let second = walking_item("idle_post", "Well", 10.0, "none");
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&first.name, "Fire", 1).insert(&second.name, "Fire", 1);
    let crew = crew_of(&[(2, &[("Fire", 1)])]);
    let items = crew_variants(vec![first, second], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1), ("Well", 1, 1)]);
    counts.set_crew(crew); counts.set_movement_seconds(5.0);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let problem = aniimax::exact::write_lp(&items, "coins", &counts, &modules, goal);
    assert_eq!(problem.variables, 11);
    // Rate/unit pairs, sold, then dedicated/local/mobile for each workplace. The idle
    // machine and its dedicated post are feasible allocations, but perform no actual work.
    let values = [0.1, 1.0, 0.0, 1.0, 0.1, 1.0, 0.1, 0.0, 1.0, 0.0, 0.0];
    let plan = aniimax::exact::plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 0.1).unwrap();
    assert_eq!(plan.work_posts.len(), 1);
    assert!(plan.work_posts[0].0.contains("active_post"));
    assert!(!plan.units.keys().any(|name| name.contains("idle_post")));
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    let mut invalid = plan.clone();
    invalid.work_posts[0].2 = 2.0;
    assert!(check_plan(&invalid, &items, "coins", &counts, &modules, None)
        .unwrap_err().contains("dedicated workers exceed physical workplaces"));
}

#[test]
fn switching_recipe_keeps_only_the_dedicated_posts_its_active_sites_can_use() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let ore = walking_item("shared_ore", "Chimney Kiln", 10.0, "coins");
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&ore.name, "Fire", 1);
    let crew = crew_of(&[(3, &[("Fire", 1)])]);
    let items = crew_variants(vec![ore], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Chimney Kiln", 3, 1)]);
    counts.set_crew(crew);
    counts.set_movement_seconds(5.0);
    counts.set_recipe_switching_relaxation(true);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let problem = aniimax::exact::write_lp(&items, "coins", &counts, &modules, goal);
    let values: Vec<f64> = problem.variable_keys.iter().map(|key| {
        if key.starts_with("units:") { 1.3 }
        else if key.starts_with("post:") { 3.0 }
        else if key.starts_with("rate:") || key.starts_with("sold:") || key.ends_with(":false#0") { 0.13 }
        else { 0.0 }
    }).collect();
    let plan = aniimax::exact::plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 0.13).unwrap();
    assert_eq!(plan.work_posts.len(), 1);
    assert_eq!(plan.work_posts[0].2, 2.0);
    assert!((plan.work_routes.iter().map(|route| route.rate).sum::<f64>() - 0.13).abs() < 1e-9);
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
}

#[test]
fn consolidates_light_crop_work_for_reserves_when_they_can_walk() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerStep, GrowerSteps};
    let mut crop = walking_item("reserve_crop", "Farmland", 200.0, "coins");
    crop.workload = None;
    let mut steps = GrowerSteps::default();
    steps.insert(&crop.name, GrowerStep { step: "Reaping".into(), ability: "Dark".into(), min_level: 3, workload: 1.4 });
    let mut crew = crew_of(&[(20, &[("Dark", 3)])]);
    crew.assumed_from = Some(0);
    let items = crew_variants(vec![crop], &crew, &AniimoRequirements::default(), &steps);
    let mut counts = FacilityCounts::only(&[("Farmland", 20, 1)]);
    counts.set_crew(crew);
    counts.set_grower_steps(steps);
    counts.set_movement_seconds(5.0);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let problem = aniimax::exact::write_lp(&items, "coins", &counts, &modules, goal);
    // Twenty identical crops, each with its own local Dark worker.
    let values = [0.1, 20.0, 0.1, 20.0, 0.1, 0.0];
    assert_eq!(problem.variables, values.len());
    let plan = aniimax::exact::plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 0.1).unwrap();
    let (_, load) = aniimax::exact::check_plan_with_workload(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert_eq!(plan.work_posts[0].2, 20.0);
    let shared = aniimax::exact::consolidate_reserve_workplaces(&plan, &load, &items, &counts).unwrap();
    let (_, shared_load) = aniimax::exact::check_plan_with_workload(&shared, &items, "coins", &counts, &modules, None).unwrap();
    assert!(shared.work_posts.is_empty());
    assert!(shared_load[0] > load[0] && shared_load[0] < 1.0);
    assert_eq!(shared.sold, plan.sold);
    assert_eq!(shared.recipe_rates, plan.recipe_rates);
    counts.set_movement_seconds(300.0);
    assert!(aniimax::exact::consolidate_reserve_workplaces(&plan, &load, &items, &counts).is_none());
}

#[test]
fn material_work_uses_spare_owned_artisans_before_slower_reserves() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let mut source = walking_item("artisan_wood", "Woodland", 1_000.0, "none");
    source.workload = None; source.byproduct = Some(("Wood Blocks".into(), 80));
    let mut income = walking_item("artisan_income", "Crafting Table", 100.0, "coins");
    income.raw_materials = Some(vec![]); income.required_amount = Some(vec![]);
    let mut lumber = walking_item("artisan_lumber", "Woodworking Bench", 34.0, "none");
    lumber.raw_materials = Some(vec!["wood_block".into()]); lumber.required_amount = Some(vec![8]);
    let mut planks = walking_item("artisan_planks", "Woodworking Bench", 34.0, "none");
    planks.raw_materials = Some(vec![lumber.name.clone()]); planks.required_amount = Some(vec![8]);
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&income.name, "Artisanship", 4)
        .insert(&lumber.name, "Artisanship", 2).insert(&planks.name, "Artisanship", 2);
    let modules = ModuleLevels::default();
    for walking in [0.0, 5.0] {
        for (owned, coin_floor, material_worker) in [(1, 0.01, 1), (2, 0.01, 0), (1, 0.006, 0)] {
            let floors = [("coins".into(), coin_floor)];
            let base = Goal::Earn { floors: &floors };
            let goal = Goal::MaterialWork { base: &base, minimum: None };
            let mut crew = crew_of(&[(owned, &[("Artisanship", 4), ("Water", 3)])]);
            crew.add_reserve_workers([("Artisanship", 2)], 4);
            let items = crew_variants(vec![source.clone(), income.clone(), lumber.clone(), planks.clone()],
                &crew, &requirements, &GrowerSteps::default());
            let mut counts = FacilityCounts::only(&[("Woodland", 1, 1), ("Crafting Table", 1, 1), ("Woodworking Bench", 2, 1)]);
            counts.set_crew(crew); counts.set_movement_seconds(walking);
            let plan = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
            check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
            for recipe in [&lumber.name, &planks.name] {
                let assigned = format!("{recipe}__by{material_worker}");
                assert!(plan.recipe_rates.get(&assigned).copied().unwrap_or(0.0) > 0.0,
                    "owned={owned}, walking={walking}: {recipe} allocated to {:?}", plan.recipe_rates);
            }
            let income_rate = plan.recipe_rates.get("artisan_income__by0").copied().unwrap_or(0.0);
            assert!(income_rate >= coin_floor * (1.0 - 1e-4) - 1e-9,
                "owned={owned}, walking={walking}: income rate {income_rate} below {coin_floor}");
            assert!((plan.objective - 0.3825).abs() < 1e-6);
        }
    }
}

#[test]
fn shortlisting_recipes_keeps_the_unrestricted_climate_layout_catalogue() {
    use aniimax::exact::write_lp;
    let mut fruit = walking_item("fruit", "Woodland", 10.0, "coins");
    fruit.environment = Some("Cool".into());
    let mut herb = walking_item("herb", "Farmland", 15.0, "coins");
    herb.environment = Some("Cool".into());
    let items = [fruit, herb];
    let mut counts = FacilityCounts::only(&[("Woodland", 12, 1), ("Farmland", 20, 1), ("Cooling Unit", 1, 1)]);
    counts.set_always_running(true);
    counts.set_always_running_recipes(Some(vec!["fruit".into()]));
    let build = |counts: &FacilityCounts| write_lp(&items, "coins", counts, &ModuleLevels::default(), Goal::Earn { floors: &[] });
    let full = build(&counts);
    counts.restrict_to_checked_recipes(true);
    let small = build(&counts);
    assert!(!small.variable_keys.iter().any(|key| key.starts_with("rate:herb")));
    let layouts = |keys: &[String]| keys.iter().filter(|key| key.starts_with("environment:")).cloned().collect::<Vec<_>>();
    assert!(!layouts(&full.variable_keys).is_empty());
    assert_eq!(layouts(&small.variable_keys), layouts(&full.variable_keys));
}

#[test]
fn primary_material_and_crop_objectives_exclude_staffing_tie_breaks() {
    use aniimax::exact::write_lp;
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let mut requirements = AniimoRequirements::default();
    requirements.insert("ore", "Earth", 1);
    let crew = crew_of(&[(1, &[("Earth", 1)])]);
    let items = crew_variants(vec![walking_item("ore", "Mine", 10.0, "coins")],
        &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    counts.set_crew(crew);
    counts.set_movement_seconds(5.0);
    let modules = ModuleLevels::default();
    let base = Goal::Earn { floors: &[] };
    let level = LevelUp { cost: vec![("ore".into(), PACE_UNIT)], stock: vec![], ..Default::default() };
    let pace = write_lp(&items, "coins", &counts, &modules,
        Goal::UpgradeMaterials { base: &base, level_up: &level, minimum: None });
    let pace_column = pace.variable_keys.iter().position(|key| key == "material_pace#0").unwrap();
    assert!(!pace.tiebreak.is_empty());
    assert_eq!(pace.primary_objective, vec![(pace_column, 1.0)]);
    for goal in [Goal::MaterialWork { base: &base, minimum: None }, Goal::CropVariety { seasonal_only: false }] {
        let empty = write_lp(&items, "coins", &counts, &modules, goal);
        // This mine produces neither an upgrade material at a workshop nor a crop.
        assert!(empty.primary_objective.is_empty());
    }
}

#[test]
fn walking_costs_shared_jobs_but_not_a_dedicated_station() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let mut requirements = AniimoRequirements::default();
    requirements.insert("walking_coins", "Earth", 1).insert("walking_exp", "Earth", 1);
    let crew = crew_of(&[(1, &[("Earth", 1)])]);
    let items = crew_variants(vec![walking_item("walking_coins", "Mine", 10.0, "coins"),
        walking_item("walking_exp", "Well", 10.0, "aniimo_exp")], &crew, &requirements, &GrowerSteps::default());
    let modules = ModuleLevels::default();
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1), ("Well", 1, 1)]);
    counts.set_crew(crew);
    let floors = [("aniimo_exp".to_string(), 0.02)];
    let goal = Goal::Earn { floors: &floors };
    let free = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    counts.set_movement_seconds(5.0);
    let shared = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    check_plan(&shared, &items, "coins", &counts, &modules, None).unwrap();
    assert!((shared.rate_per_second - (free.rate_per_second - 0.009999)).abs() < 1e-6);
    assert!(shared.movement_staffing.iter().any(|(_, walking)| *walking > 0.09));
    counts.set_member_movement([(0, 0.0)].into());
    let colocated = solve_exact(&items, "coins", &counts, &modules, goal, None, None).unwrap();
    check_plan(&colocated, &items, "coins", &counts, &modules, None).unwrap();
    assert!((colocated.rate_per_second - free.rate_per_second).abs() < 1e-6);
    counts.set_member_movement([(0, 5.0)].into());
    let mut invalid = shared.clone(); invalid.work_routes.clear();
    assert!(check_plan(&invalid, &items, "coins", &counts, &modules, None).is_err());
    let dedicated = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&dedicated, &items, "coins", &counts, &modules, None).unwrap();
    assert!((dedicated.rate_per_second - 0.1).abs() < 1e-6);
    assert!(dedicated.movement_staffing.iter().all(|(_, walking)| *walking < 1e-8));
}

#[test]
fn two_bench_recipes_use_separate_buildings_and_require_walking() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let first = walking_item("walking_first", "Woodworking Bench", 10.0, "none");
    let mut second = walking_item("walking_second", "Woodworking Bench", 10.0, "none");
    second.raw_materials = Some(vec![first.name.clone()]); second.required_amount = Some(vec![1]);
    let mut sold = walking_item("walking_sold", "Crafting Table", 1.0, "coins");
    sold.raw_materials = Some(vec![second.name.clone()]); sold.required_amount = Some(vec![1]);
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&first.name, "Artisanship", 1).insert(&second.name, "Artisanship", 1).insert(&sold.name, "Fire", 1);
    let crew = crew_of(&[(1, &[("Artisanship", 1)]), (1, &[("Fire", 1)])]);
    let items = crew_variants(vec![first, second, sold], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Woodworking Bench", 2, 1), ("Crafting Table", 1, 1)]);
    counts.set_crew(crew);
    let modules = ModuleLevels::default();
    let free = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    counts.set_movement_seconds(20.0);
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert!((free.rate_per_second - 0.05).abs() < 1e-6);
    assert!(plan.rate_per_second < free.rate_per_second - 1e-6);
    assert!(plan.work_routes.iter().any(|r| r.member == 0 && r.mobile));
    assert!(plan.movement_staffing.iter().any(|(member, seconds)| *member == 0 && *seconds > 0.0));
}

#[test]
fn hauling_shares_the_couriers_production_time_and_is_checked() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let recipe = walking_item("courier_output", "Mine", 10.0, "coins");
    let mut requirements = AniimoRequirements::default();
    requirements.insert(&recipe.name, "Earth", 1);
    let crew = crew_of(&[(1, &[("Earth", 1), ("Hauling", 1)])]);
    let items = crew_variants(vec![recipe], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]);
    counts.set_crew(crew);
    let modules = ModuleLevels::default();
    let free = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    counts.set_hauling(0.0, [("Mine|courier_output".into(), 10.0)].into());
    let delivered = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    let (_, workload) = aniimax::exact::check_plan_with_workload(&delivered, &items, "coins", &counts, &modules, None).unwrap();
    assert!((workload[0] - 0.5).abs() < 1e-6);
    assert!((delivered.rate_per_second - free.rate_per_second / 2.0).abs() < 1e-6);
    assert!((delivered.hauling_staffing[0].1 - 0.5).abs() < 1e-6);
    let mut invalid = delivered.clone(); invalid.hauling_staffing.clear();
    assert!(check_plan(&invalid, &items, "coins", &counts, &modules, None).is_err());
}

#[test]
fn delivery_work_is_assigned_to_hauling_aniimo_only() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let recipe = walking_item("courier_only", "Mine", 10.0, "coins");
    let mut requirements = AniimoRequirements::default(); requirements.insert(&recipe.name, "Earth", 1);
    let crew = crew_of(&[(1, &[("Earth", 1)]), (1, &[("Hauling", 3)])]);
    let items = crew_variants(vec![recipe], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]); counts.set_crew(crew);
    counts.set_hauling(10.0, Default::default());
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert!(plan.hauling_staffing.iter().all(|(member, _)| *member == 1));
    let mut invalid = plan.clone(); invalid.hauling_staffing[0].0 = 0;
    assert!(check_plan(&invalid, &items, "coins", &counts, &modules, None).is_err());
    for limit in [1, 2] {
        counts.set_power(aniimax::power::PowerPlan {
            grid: aniimax::power::Electricity { watts: 0, percent: 100, max_aniimo: Some(limit) },
            grower_steps: GrowerSteps::default(),
            automatic: None,
        });
        let limited = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
        check_plan(&limited, &items, "coins", &counts, &modules, None).unwrap();
        assert!((limited.rate_per_second - if limit == 1 { 0.0 } else { 0.1 }).abs() < 1e-6);
    }
}

#[test]
fn climate_staffing_frees_the_higher_level_courier_without_losing_output() {
    use aniimax::exact::{check_plan_with_workload, free_better_couriers};
    use aniimax::models::{FixedHomeland, FixedSiteGroup};

    let mut crop = walking_item("lamp_courier_crop", "Farmland", 10.0, "coins");
    crop.workload = None;
    crop.environment = Some("Adequate".into());
    let items = [crop];
    let mut counts = FacilityCounts::from_fixed_homeland(FixedHomeland {
        groups: vec![FixedSiteGroup {
            facility: "Farmland".into(), level: 1, count: 1,
            temperature: None, lit: true, powered: false,
        }],
        climate: [("Sunlamp".into(), 1)].into(),
        generators: 0,
        generator_level: None,
    });
    counts.set_crew(crew_of(&[(1, &[("Light", 3), ("Hauling", 4)]), (1, &[("Light", 3), ("Hauling", 3)])]));
    counts.set_hauling(0.0, [
        ("Farmland|lamp_courier_crop".into(), 8.0),
        ("Farmland|lamp_courier_crop|3".into(), 8.0),
        ("Farmland|lamp_courier_crop|4".into(), 4.0),
    ].into());
    let modules = ModuleLevels::default();
    let mut plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    plan.staffing = vec![("Sunlamp".into(), 0, 1.0)];
    let rate = plan.recipe_rates["lamp_courier_crop"];
    assert!(rate > 0.0);
    plan.hauling_routes = vec![("lamp_courier_crop".into(), 1, rate)];
    plan.hauling_staffing = vec![(1, 8.0 * rate)];
    let (_, mut load) = check_plan_with_workload(&plan, &items, "coins", &counts, &modules, None).unwrap();

    free_better_couriers(&mut plan, &mut load, &items, "coins", &counts, &modules, None);

    assert_eq!(plan.staffing, vec![("Sunlamp".into(), 1, 1.0)]);
    assert_eq!(plan.hauling_routes, vec![("lamp_courier_crop".into(), 0, rate)]);
    assert_eq!(plan.hauling_staffing, vec![(0, 4.0 * rate)]);
    assert_eq!(plan.recipe_rates["lamp_courier_crop"], rate);
    assert_eq!(load, [0.0, 1.0]);
}

#[test]
fn hauling_level_changes_delivery_capacity_under_a_shared_headcount_limit() {
    use aniimax::models::{crew_variants, AniimoRequirements, GrowerSteps};
    let recipe = walking_item("courier_levels", "Mine", 10.0, "coins");
    let mut requirements = AniimoRequirements::default(); requirements.insert(&recipe.name, "Earth", 1);
    let crew = crew_of(&[(1, &[("Earth", 1)]), (1, &[("Hauling", 1)]), (1, &[("Hauling", 3)])]);
    let items = crew_variants(vec![recipe], &crew, &requirements, &GrowerSteps::default());
    let mut counts = FacilityCounts::only(&[("Mine", 1, 1)]); counts.set_crew(crew);
    counts.set_hauling(0.0, [("Mine|courier_levels".into(), 10.0),
        ("Mine|courier_levels|1".into(), 20.0), ("Mine|courier_levels|3".into(), 10.0)].into());
    counts.set_power(aniimax::power::PowerPlan {
        grid: aniimax::power::Electricity { watts: 0, percent: 100, max_aniimo: Some(2) },
        grower_steps: GrowerSteps::default(),
        automatic: None,
    });
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert!((plan.rate_per_second - 0.1).abs() < 1e-6);
    assert!(plan.hauling_staffing.iter().all(|(member, _)| *member == 2));
}

#[test]
fn crop_visits_include_walking_and_resident_leisure_workers_stay_put() {
    use aniimax::models::{crew_variants, GrowerStep, GrowerSteps, AniimoRequirements};
    let mut crop = walking_item("walking_crop", "Farmland", 10.0, "coins"); crop.workload = None;
    let mut steps = GrowerSteps::default();
    steps.insert(&crop.name, GrowerStep { step: "Watering".into(), ability: "Water".into(), min_level: 1, workload: 3.0 });
    let crew = crew_of(&[(1, &[("Water", 1)])]);
    let items = crew_variants(vec![crop], &crew, &AniimoRequirements::default(), &steps);
    let mut counts = FacilityCounts::only(&[("Farmland", 20, 1)]);
    counts.set_crew(crew); counts.set_grower_steps(steps); counts.set_movement_seconds(5.0);
    let modules = ModuleLevels::default();
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    // Ten local visits per hundred seconds take 30% of a shift. Other visits
    // cost eight seconds apiece, so the free 70% can water additional plots.
    assert!((plan.rate_per_second - 0.1875).abs() < 1e-6);
    assert!(plan.movement_staffing.iter().any(|(_, walking)| *walking > 0.4));

    counts = FacilityCounts::only(&[("Tidewhisper Sandcastle", 1, 1)]);
    let leisure = crew_of(&[(1, &[("Leisure", 3)])]);
    let items = crew_items(&leisure).unwrap(); counts.set_crew(leisure); counts.set_movement_seconds(300.0);
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap();
    assert!(plan.movement_staffing.is_empty());
}

#[test]
fn versatile_crew_keeps_crop_workers_separate_when_route_detail_is_unavailable() {
    use aniimax::exact::{check_plan_with_workload, prefer_versatile_couriers};
    let items: Vec<_> = load_items().unwrap().into_iter().filter(|item| item.name == "wheat").collect();
    let mut counts = FacilityCounts::only(&[("Farmland", 4, 1)]);
    counts.set_grower_steps(aniimax::data::load_grower_steps(Path::new("data")).unwrap());
    counts.set_crew(crew_of(&[
        (1, &[("Earth", 3), ("Hauling", 3)]),
        (3, &[("Earth", 3), ("Grass", 3), ("Water", 3), ("Dark", 3), ("Hauling", 3)]),
    ]));
    counts.set_hauling(10.0, Default::default());
    let modules = ModuleLevels::default();
    let mut plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!(plan.work_routes.is_empty());
    for (_, _, member, _) in &mut plan.crop_staffing { *member = 1; }
    for (_, member, _) in &mut plan.hauling_routes { *member = 0; }
    let delivery: f64 = plan.hauling_staffing.iter().map(|(_, n)| n).sum();
    assert!(delivery > 0.0);
    plan.hauling_staffing = vec![(0, delivery)];
    let (income, mut busy) = check_plan_with_workload(&plan, &items, "coins", &counts, &modules, None).unwrap();
    prefer_versatile_couriers(&mut plan, &mut busy, &items, "coins", &mut counts, &modules, None);
    assert!(plan.hauling_routes.iter().all(|(_, id, _)| *id == 0));
    assert!(plan.crop_staffing.iter().all(|(_, _, id, _)| *id == 1));
    assert_eq!(check_plan(&plan, &items, "coins", &counts, &modules, None).unwrap(), income);
}

#[test]
fn daily_coin_expense_no_sell_stock_and_fixed_pace() {
    use aniimax::exact::PACE_UNIT;
    let Some(items) = load_items() else { return };
    let mut counts = FacilityCounts::only(&[("Farmland", 8, 2), ("Carousel Mill", 1, 2)]);
    let modules = ModuleLevels { kitchen_module: 1, ..Default::default() };

    // 1. no_sell_stock: excess wheat in stock cannot be sold directly, but can be milled into wheatmeal.
    let lu = LevelUp {
        cost: vec![("coins".into(), 500.0)],
        stock: vec![("wheat".into(), 1000.0)],
        no_sell_stock: true,
        fixed_pace: Some(1.0),
        ..Default::default()
    };
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::EarnWhileLevelingUp(&lu, 1.0, &[]), None, None).unwrap();
    check_plan(&plan, &items, "coins", &counts, &modules, Some(&lu)).unwrap();
    assert_eq!(plan.pace, Some(1.0));
    assert!(plan.sold.get("wheat").copied().unwrap_or(0.0) <= 1e-6, "wheat stock should not be sold directly");

    // 2. daily_coin_expense: must be feasible and pass check_plan when affordable, fail when impossible.
    counts.set_daily_coin_expense(100.0);
    let steady = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    check_plan(&steady, &items, "coins", &counts, &modules, None).unwrap();
    assert!(steady.rate_per_second * PACE_UNIT >= 100.0 - 1e-3);

    counts.set_daily_coin_expense(1e11);
    assert!(solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).is_none());
}

#[test]
fn joint_multi_stage_lp_structure_and_zero_proc_case() {
    use aniimax::exact::{write_multi_stage_lp, MultiStageSpec, ProcStageSpec};
    let Some(items) = load_items() else { return };
    let counts1 = FacilityCounts::only(&[("Farmland", 6, 2), ("Carousel Mill", 1, 2)]);
    let counts2 = FacilityCounts::only(&[("Farmland", 8, 2), ("Carousel Mill", 1, 2)]);
    let modules = ModuleLevels { kitchen_module: 1, ..Default::default() };

    let stages = vec![
        MultiStageSpec {
            items: &items,
            currency: "coins",
            facility_counts: &counts1,
            module_levels: &modules,
            floors: Vec::new(),
            duration_days: 2.0,
            rv_cost: vec![("wheat".into(), 100.0)],
            rv_and_upgrade_coins: 50.0,
            relax_work_posts: false,
        },
        MultiStageSpec {
            items: &items,
            currency: "coins",
            facility_counts: &counts2,
            module_levels: &modules,
            floors: Vec::new(),
            duration_days: 3.0,
            rv_cost: vec![("wheat".into(), 200.0)],
            rv_and_upgrade_coins: 100.0,
            relax_work_posts: false,
        },
    ];
    let proc = ProcStageSpec {
        items: &items,
        currency: "coins",
        facility_counts: &counts2,
        module_levels: &modules,
        floors: Vec::new(),
        final_coins_per_sec: 0.1,
        max_days: 10.0,
    };

    let prob_with_proc = write_multi_stage_lp(&stages, Some(&proc), &[("wheat".into(), 50.0)]);
    assert!(!prob_with_proc.lp.is_empty());
    assert!(prob_with_proc.proc_days_var.is_some());
    assert_eq!(prob_with_proc.stage_var_ranges.len(), 2);
    assert!(prob_with_proc.lp.contains("Maximize"));
    assert!(prob_with_proc.lp.contains("General"));

    let prob_no_proc = write_multi_stage_lp(&stages, None, &[]);
    assert!(prob_no_proc.proc_days_var.is_none());
    assert_eq!(prob_no_proc.stage_var_ranges.len(), 2);
}

#[test]
fn priced_stage_lp_builds_and_forbids_unimportable_deficit() {
    use aniimax::exact::{write_priced_stage_lp, PricedStageSpec};
    let Some(items) = load_items() else { return };
    let counts = FacilityCounts::only(&[("Farmland", 4, 2), ("Carousel Mill", 1, 2)]);
    let modules = ModuleLevels { kitchen_module: 1, ..Default::default() };

    let spec = PricedStageSpec {
        items: &items,
        currency: "coins",
        facility_counts: &counts,
        module_levels: &modules,
        floors: Vec::new(),
        coin_weight: 1.0,
        item_prices: vec![("wheat".into(), 10.0)],
        item_caps: Vec::new(),
        importable_items: vec!["wheat".into()],
        min_net_rates: Vec::new(),
    };
    let prob = write_priced_stage_lp(&spec);
    assert!(!prob.lp.is_empty());
    assert!(prob.lp.contains("Maximize"));
    assert!(prob.lp.contains("General"));
    assert!(prob.variables > 0);
}

#[test]
fn mixed_tier_facilities_do_not_prune_base_recipe_when_quick_requires_higher_level() {
    use aniimax::exact::write_lp;
    let base = walking_item("wheat", "Farmland", 10.0, "coins");
    let mut quick = walking_item("quick_wheat", "Farmland", 5.0, "coins");
    quick.facility_level = 2;
    let items = [base, quick];
    let mut counts = FacilityCounts::only(&[("Farmland", 1, 1)]);
    counts.add_tier("Farmland", 1, 2);
    let modules = ModuleLevels::default();
    let lp = write_lp(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] });
    assert!(lp.variable_keys.iter().any(|k| k == "rate:wheat#0"), "lower-tier base recipe pruned: {:?}", lp.variable_keys);
    let plan = solve_exact(&items, "coins", &counts, &modules, Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!((plan.rate_per_second - 0.3).abs() < 1e-9, "expected 0.3/s using both tiers, got {}", plan.rate_per_second);
}

#[test]
fn locked_facilities_restrict_roster_member_to_selected_stations() {
    let items = vec![
        aniimax::models::ProductionItem {
            name: "dish_a".into(),
            facility: "Blazing Stove".into(),
            raw_materials: None,
            required_amount: None,
            cost: None,
            sell_currency: "coins".into(),
            sell_value: 100.0,
            production_time: 10.0,
            yield_amount: 1,
            energy: None,
            facility_level: 1,
            module_requirement: None,
            workload: Some(10.0),
            byproduct: None,
            environment: None,
            season: None,
            crew: None,
        },
        aniimax::models::ProductionItem {
            name: "dish_b".into(),
            facility: "Simmering Pot".into(),
            raw_materials: None,
            required_amount: None,
            cost: None,
            sell_currency: "coins".into(),
            sell_value: 500.0,
            production_time: 10.0,
            yield_amount: 1,
            energy: None,
            facility_level: 1,
            module_requirement: None,
            workload: Some(10.0),
            byproduct: None,
            environment: None,
            season: None,
            crew: None,
        },
    ];
    let mut reqs = aniimax::models::AniimoRequirements::default();
    reqs.insert("dish_a", "Fire", 1);
    reqs.insert("dish_b", "Fire", 1);
    let crew = aniimax::models::Crew {
        members: vec![aniimax::models::RosterAniimo {
            count: 1,
            abilities: [("Fire".into(), 3)].into(),
            personalities: Vec::new(),
            family: None,
            locked_facilities: vec!["Blazing Stove".into()],
        }],
        ..Default::default()
    };
    let variants = aniimax::models::crew_variants(items, &crew, &reqs, &Default::default());
    let mut counts = FacilityCounts::only(&[("Blazing Stove", 1, 1), ("Simmering Pot", 1, 1)]);
    counts.set_crew(crew);
    let plan = solve_exact(&variants, "coins", &counts, &ModuleLevels::default(), Goal::Earn { floors: &[] }, None, None).unwrap();
    assert!(plan.recipe_rates.keys().any(|k| k.starts_with("dish_a")), "locked worker should work Blazing Stove");
    assert!(!plan.recipe_rates.keys().any(|k| k.starts_with("dish_b")), "locked worker must NOT work Simmering Pot: {:?}", plan.recipe_rates);
}

#[test]
fn relaxed_env_coverage_reduces_integers_and_reconstructs_exact_plan() {
    use aniimax::exact::write_lp;
    let mut warm_a = walking_item("warm_a", "Farmland", 10.0, "coins");
    warm_a.environment = Some("Warm".into());
    warm_a.sell_value = 40.0;
    let mut warm_b = walking_item("warm_b", "Woodland", 10.0, "coins");
    warm_b.environment = Some("Warm".into());
    warm_b.sell_value = 35.0;
    let mut warm_c = walking_item("warm_c", "Tidewhisper Sandcastle", 10.0, "coins");
    warm_c.environment = Some("Warm".into());
    warm_c.sell_value = 50.0;
    let items = vec![warm_a, warm_b, warm_c];
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };

    let exact_counts = FacilityCounts::only(&[
        ("Farmland", 32, 1),
        ("Woodland", 12, 1),
        ("Tidewhisper Sandcastle", 3, 1),
        ("Heat Furnace", 2, 1),
    ]);
    let exact_lp = write_lp(&items, "coins", &exact_counts, &modules, goal);
    let exact_env_vars = exact_lp.variable_keys.iter().filter(|k| k.starts_with("environment:")).count();

    let mut relaxed_counts = exact_counts.clone();
    relaxed_counts.set_relax_env_coverage(true);
    let relaxed_lp = write_lp(&items, "coins", &relaxed_counts, &modules, goal);
    let relaxed_env_vars = relaxed_lp.variable_keys.iter().filter(|k| k.starts_with("environment:")).count();
    assert!(exact_env_vars >= 20, "expected many exact 3D env vars, got {exact_env_vars}");
    assert_eq!(relaxed_env_vars, 1);
    assert!(relaxed_lp.variable_keys.iter().any(|k| k.contains(":relaxed#")));

    let exact_plan = solve_exact(&items, "coins", &exact_counts, &modules, goal, None, None).unwrap();
    let relaxed_plan = solve_exact(&items, "coins", &relaxed_counts, &modules, goal, None, None).unwrap();
    assert!((relaxed_plan.rate_per_second - exact_plan.rate_per_second).abs() < 1e-6);
    check_plan(&relaxed_plan, &items, "coins", &exact_counts, &modules, None).unwrap();
}

#[test]
fn relaxed_env_coverage_rejects_infeasible_hull_gap_point() {
    use aniimax::exact::{plan_from_values, write_lp};
    // 1 Heat Furnace cannot pack (5x5=2, 4x4=10, 2x2=4) — it lies inside the 3D convex hull
    // of valid options in data/single_coverage.csv, but is not physically packable.
    let mut big = walking_item("big", "Tidewhisper Sandcastle", 10.0, "coins");
    big.environment = Some("Warm".into());
    let mut med = walking_item("med", "Woodland", 10.0, "coins");
    med.environment = Some("Warm".into());
    let mut small = walking_item("small", "Farmland", 10.0, "coins");
    small.environment = Some("Warm".into());
    let items = vec![big, med, small];
    let mut counts = FacilityCounts::only(&[
        ("Tidewhisper Sandcastle", 3, 1),
        ("Woodland", 12, 1),
        ("Farmland", 32, 1),
        ("Heat Furnace", 1, 1),
    ]);
    counts.set_relax_env_coverage(true);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };
    let lp = write_lp(&items, "coins", &counts, &modules, goal);
    let mut values = vec![0.0; lp.variables];
    for (i, k) in lp.variable_keys.iter().enumerate() {
        if k == "environment:Heat Furnace:Warm:relaxed#0" { values[i] = 1.0; }
        else if k == "env_alloc:Heat Furnace:Warm:Tidewhisper Sandcastle#0" || k == "units:big#0" { values[i] = 2.0; }
        else if k == "env_alloc:Heat Furnace:Warm:Woodland#0" || k == "units:med#0" { values[i] = 10.0; }
        else if k == "env_alloc:Heat Furnace:Warm:Farmland#0" || k == "units:small#0" { values[i] = 4.0; }
    }
    assert!(
        plan_from_values(&items, "coins", &counts, &modules, goal, &values, false, 100.0).is_none(),
        "hull gap point (2, 10, 4) for 1 Heat Furnace must be rejected for exact fallback"
    );
}

#[test]
fn prune_slower_electric_reduces_integers_without_losing_optimality() {
    use aniimax::exact::write_lp;
    use aniimax::models::{AniimoLevels, GrowerSteps};
    use aniimax::power::{add_electric_variants, Electricity, GeneratorLimits, PowerPlan};
    let Some(mut originals) = load_items() else { return };
    originals.retain(|item| matches!(item.facility.as_str(), "Blazing Stove" | "Simmering Pot" | "Farmland"));
    let reqs = load_aniimo_requirements(Path::new("data")).unwrap();
    let mut counts = FacilityCounts::only(&[
        ("Blazing Stove", 4, 4),
        ("Simmering Pot", 4, 4),
        ("Farmland", 12, 5),
        ("Crackle Generator", 2, 5),
    ]);
    let grid = Electricity { watts: 360, percent: 120, max_aniimo: Some(5) };
    let auto = GeneratorLimits::for_rv(20, 4).unwrap();
    counts.set_power(PowerPlan { grid: grid.clone(), grower_steps: GrowerSteps::default(), automatic: Some(auto) });
    let mut prepared = originals.clone();
    reqs.apply(&AniimoSetup::Best(AniimoLevels::all(4)), &mut prepared);
    add_electric_variants(&mut prepared, originals, &counts, &reqs, &grid);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };

    let full_lp = write_lp(&prepared, "coins", &counts, &modules, goal);
    let mut pruned_counts = counts.clone();
    pruned_counts.set_prune_slower_electric(true);
    let pruned_lp = write_lp(&prepared, "coins", &pruned_counts, &modules, goal);
    let full_units = full_lp.variable_keys.iter().filter(|k| k.starts_with("units:")).count();
    let pruned_units = pruned_lp.variable_keys.iter().filter(|k| k.starts_with("units:")).count();
    assert!(pruned_units < full_units, "expected pruned units ({pruned_units}) < full ({full_units})");

    let full_plan = solve_exact(&prepared, "coins", &counts, &modules, goal, None, None).unwrap();
    let pruned_plan = solve_exact(&prepared, "coins", &pruned_counts, &modules, goal, None, None).unwrap();
    assert!((pruned_plan.rate_per_second - full_plan.rate_per_second).abs() < 1e-6);
}

#[test]
fn relax_crew_units_is_a_valid_upper_bound() {
    use aniimax::exact::write_lp;
    let count_integers = |lp: &str| -> usize {
        lp.split("General\n").nth(1)
            .and_then(|s| s.split("\nEnd").next())
            .map(|s| s.split_whitespace().count())
            .unwrap_or(0)
    };
    let mut a = walking_item("dish_a", "Blazing Stove", 10.0, "coins");
    a.sell_value = 100.0;
    let items = vec![a];
    let mut reqs = aniimax::models::AniimoRequirements::default();
    reqs.insert("dish_a", "Fire", 1);
    let crew = aniimax::models::Crew {
        members: vec![
            aniimax::models::RosterAniimo { count: 1, abilities: [("Fire".into(), 3)].into(), ..Default::default() },
            aniimax::models::RosterAniimo { count: 1, abilities: [("Fire".into(), 2)].into(), ..Default::default() },
        ],
        ..Default::default()
    };
    let variants = aniimax::models::crew_variants(items, &crew, &reqs, &Default::default());
    let mut counts = FacilityCounts::only(&[("Blazing Stove", 2, 1)]);
    counts.set_crew(crew);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };

    let exact_lp = write_lp(&variants, "coins", &counts, &modules, goal);
    let mut relaxed_counts = counts.clone();
    relaxed_counts.set_relax_crew_units(true);
    let relaxed_lp = write_lp(&variants, "coins", &relaxed_counts, &modules, goal);
    let exact_ints = count_integers(&exact_lp.lp);
    let relaxed_ints = count_integers(&relaxed_lp.lp);
    assert!(relaxed_ints < exact_ints, "expected pooled crew ints ({relaxed_ints}) < exact ({exact_ints})");

    let exact_plan = solve_exact(&variants, "coins", &counts, &modules, goal, None, None).unwrap();
    let relaxed_plan = solve_exact(&variants, "coins", &relaxed_counts, &modules, goal, None, None).unwrap();
    assert!(relaxed_plan.rate_per_second + 1e-6 >= exact_plan.rate_per_second);
}

#[test]
fn relaxed_pair_coverage_reconstructs_exact_overlapping_pairs() {
    use aniimax::exact::write_lp;
    let mut scorching = walking_item("hot_crop", "Farmland", 10.0, "coins");
    scorching.environment = Some("Scorching".into());
    scorching.sell_value = 90.0;
    let mut warm = walking_item("warm_crop", "Farmland", 10.0, "coins");
    warm.environment = Some("Warm".into());
    warm.sell_value = 80.0;
    let mut cool = walking_item("cool_crop", "Woodland", 10.0, "coins");
    cool.environment = Some("Cool".into());
    cool.sell_value = 70.0;
    let items = vec![scorching, warm, cool];
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };

    let exact_counts = FacilityCounts::only(&[
        ("Farmland", 16, 1),
        ("Woodland", 8, 1),
        ("Heat Furnace", 1, 1),
        ("Cooling Unit", 1, 1),
    ]);
    let exact_lp = write_lp(&items, "coins", &exact_counts, &modules, goal);
    let exact_pairs = exact_lp.variable_keys.iter().filter(|k| k.starts_with("pair:")).count();

    let mut relaxed_counts = exact_counts.clone();
    relaxed_counts.set_relax_pair_coverage(true);
    relaxed_counts.set_relax_env_coverage(true);
    let relaxed_lp = write_lp(&items, "coins", &relaxed_counts, &modules, goal);
    let relaxed_pairs = relaxed_lp.variable_keys.iter().filter(|k| k.starts_with("pair_relax:")).count();
    assert!(exact_pairs >= 5, "expected exact pair options, got {exact_pairs}");
    assert!(relaxed_pairs >= 1, "expected pair_relax variable");
    assert!(relaxed_lp.variable_keys.iter().any(|k| k.starts_with("pair_alloc:")));

    let exact_plan = solve_exact(&items, "coins", &exact_counts, &modules, goal, None, None).unwrap();
    let relaxed_plan = solve_exact(&items, "coins", &relaxed_counts, &modules, goal, None, None).unwrap();
    assert!((relaxed_plan.rate_per_second - exact_plan.rate_per_second).abs() < 1e-6);
    check_plan(&relaxed_plan, &items, "coins", &exact_counts, &modules, None).unwrap();
}

#[test]
fn relax_crew_units_pools_resident_variants_as_valid_upper_bound() {
    use aniimax::exact::write_lp;
    let mut ore = walking_item("ore_a", "Mine", 10.0, "coins");
    ore.sell_value = 100.0;
    let items = vec![ore];
    let mut reqs = aniimax::models::AniimoRequirements::default();
    reqs.insert("ore_a", "Earth", 1);
    let mut crew = aniimax::models::Crew {
        members: vec![
            aniimax::models::RosterAniimo { count: 1, abilities: [("Earth".into(), 3)].into(), ..Default::default() },
            aniimax::models::RosterAniimo { count: 1, abilities: [("Earth".into(), 2)].into(), ..Default::default() },
        ],
        ..Default::default()
    };
    crew.residents.insert("Mine".into());
    let variants = aniimax::models::crew_variants(items, &crew, &reqs, &Default::default());
    let mut counts = FacilityCounts::only(&[("Mine", 2, 1)]);
    counts.set_crew(crew);
    let modules = ModuleLevels::default();
    let goal = Goal::Earn { floors: &[] };

    let mut relaxed_counts = counts.clone();
    relaxed_counts.set_relax_crew_units(true);
    let relaxed_lp = write_lp(&variants, "coins", &relaxed_counts, &modules, goal);
    assert!(relaxed_lp.variable_keys.iter().any(|k| k.starts_with("pooled_units:Mine:ore_a#")));

    let exact_plan = solve_exact(&variants, "coins", &counts, &modules, goal, None, None).unwrap();
    let relaxed_plan = solve_exact(&variants, "coins", &relaxed_counts, &modules, goal, None, None).unwrap();
    assert!(
        relaxed_plan.rate_per_second + 1e-6 >= exact_plan.rate_per_second,
        "exact={} relaxed={}\nLP:\n{}",
        exact_plan.rate_per_second,
        relaxed_plan.rate_per_second,
        relaxed_lp.lp
    );
}

#[test]
fn joint_multi_stage_prunes_dead_inventory_variables() {
    use aniimax::exact::{write_multi_stage_lp, MultiStageSpec};
    let Some(items) = load_items() else { return };
    let counts1 = FacilityCounts::only(&[("Farmland", 4, 1)]);
    let counts2 = FacilityCounts::only(&[("Farmland", 6, 1), ("Carousel Mill", 1, 2)]);
    let modules = ModuleLevels::default();
    let stages = vec![
        MultiStageSpec {
            items: &items,
            currency: "coins",
            facility_counts: &counts1,
            module_levels: &modules,
            floors: Vec::new(),
            duration_days: 2.0,
            rv_cost: vec![("wheat".into(), 50.0)],
            rv_and_upgrade_coins: 0.0,
            relax_work_posts: false,
        },
        MultiStageSpec {
            items: &items,
            currency: "coins",
            facility_counts: &counts2,
            module_levels: &modules,
            floors: Vec::new(),
            duration_days: 3.0,
            rv_cost: vec![("wheatmeal".into(), 50.0)],
            rv_and_upgrade_coins: 0.0,
            relax_work_posts: false,
        },
    ];
    let prob = write_multi_stage_lp(&stages, None, &[]);
    assert!(prob.variable_keys.iter().any(|k| k == "inv0:wheat"), "stage 0 should carry wheat");
    assert!(
        !prob.variable_keys.iter().any(|k| k == "inv0:wheatmeal"),
        "stage 0 cannot produce or carry in wheatmeal, so inv0:wheatmeal should be pruned"
    );
}
