import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import { simpleSetup } from '../web/facility-config.js';
import { computeUpgradeCost, computeStageDiff, planMultiStage, computeStageSwitches } from '../web/multi-stage-plan.js';

const wasmPath = new URL('../web/pkg/aniimax_bg.wasm', import.meta.url);

async function loadSolver() {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasmPath) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {},
        printErr() {},
    });
    return { pkg, highs };
}

test('computeUpgradeCost matches highest owned to highest needed and sums module upgrades', () => {
    const rows = [
        { kind: 'facility', name: 'Blazing Stove', level: 3, rv_unlock: 13, buy_coins: 83200, upgrade_coins: 61000 },
        { kind: 'facility', name: 'Blazing Stove', level: 4, rv_unlock: 16, buy_coins: 323200, upgrade_coins: 240000 },
        { kind: 'facility', name: 'Blazing Stove', level: 5, rv_unlock: 18, buy_coins: 1003200, upgrade_coins: 680000 },
        { kind: 'module', name: 'Kitchen Module', level: 5, rv_unlock: 13, buy_coins: null, upgrade_coins: 12000 },
    ];
    const res = computeUpgradeCost(
        { 'Blazing Stove': [{ count: 1, level: 3 }] },
        { 'Blazing Stove': [{ count: 1, level: 5 }, { count: 1, level: 4 }] },
        { kitchen_module: 4 },
        { kitchen_module: 5 },
        rows,
    );
    assert.equal(res.facilityCoins, 240000 + 680000 + 323200);
    assert.equal(res.moduleCoins, 12000);
    assert.equal(res.totalCoins, 240000 + 680000 + 323200 + 12000);
    assert.equal(res.nextOwnedModules.kitchen_module, 5);
    assert.ok(res.upgrades.some(u => u.kind === 'facility' && u.fromLevel === 3 && u.toLevel === 5));
    assert.ok(res.upgrades.some(u => u.kind === 'facility' && u.fromLevel === 0 && u.toLevel === 4));
    assert.ok(res.upgrades.some(u => u.kind === 'module' && u.name === 'Kitchen Module' && u.auto));
});

test('computeStageDiff groups upgrades and pairs recipe/team swaps', () => {
    const prev = {
        recipes: [
            { name: 'rose_freshener', facility: 'Crafting Table', rate_per_second: 0.1, units: 1 },
            { name: 'wheat', facility: 'Farmland', rate_per_second: 0.5, units: 4 },
        ],
        aniimo: [{ name: 'Bubbeep', facility: 'Crafting Table' }],
    };
    const curr = {
        recipes: [
            { name: 'densified_timber_component', facility: 'Crafting Table', rate_per_second: 0.1, units: 1 },
            { name: 'wheat', facility: 'Farmland', rate_per_second: 0.5, units: 4 },
        ],
        aniimo: [{ name: 'Bouldus', facility: 'Crafting Table' }],
    };
    const diff = computeStageDiff(prev, curr, [{ kind: 'facility', name: 'Crafting Table', fromLevel: 4, toLevel: 5, count: 1, cost: 143000 }]);
    assert.equal(diff.upgrades.length, 1);
    assert.deepEqual(diff.team, [{ kind: 'swap', from: 'Bubbeep', to: 'Bouldus', facility: 'Crafting Table' }]);
    assert.deepEqual(diff.recipes, [{ kind: 'swap', facility: 'Crafting Table', fromId: 'rose_freshener', toId: 'densified_timber_component', count: 1, level: null }]);
});

test('multi-stage solver: RV 17 -> 19, no_sell_stock, daily_coin_expense, C6 processing & non-first level_up',
    { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    const setup17 = simpleSetup(17);
    const baseInput = {
        home_level: 17,
        e_mode_rv: 17,
        currency: 'coins',
        aniimo: 'best',
        facilities: setup17.facilities,
        modules: setup17.modules,
        priorities: ['level_up', 'coins'],
        quest_income_per_day: {},
    };

    // 1. End-to-end RV 17 -> 19 without processing
    const route = await planMultiStage({ pkg, highs, baseInput, targetRv: 19, includeProcessing: false });
    assert.equal(route.success, true, route.error);
    assert.equal(route.stages.length, 3); // RV 17->18, RV 18->19, Final RV 19
    assert.equal(route.stages[0].kind, 'level_up');
    assert.equal(route.stages[1].kind, 'level_up');
    assert.equal(route.stages[2].kind, 'steady_state');
    assert.ok(route.summary.totalLevelUpDays > 0);
    assert.ok(route.summary.totalCostsCoins >= 11600000 + 17100000);
    assert.equal(route.summary.processingDays, 0);
    assert.ok(route.stages[0].plan.rate_per_second > 0);

    // 2. daily_coin_expense reduces surplus / increases level-up time
    const withExp = await planMultiStage({ pkg, highs, baseInput, targetRv: 18, includeProcessing: false, dailyCoinExpense: 500000 });
    assert.equal(withExp.success, true, withExp.error);
    assert.ok(withExp.stages[0].days >= route.stages[0].days - 1e-6);

    // 3. C6 processing phase: empty stock vs raw stock -> positive gain
    const noStockC6 = await planMultiStage({ pkg, highs, baseInput, targetRv: 18, includeProcessing: true, stock: {} });
    assert.equal(noStockC6.success, true, noStockC6.error);
    assert.ok(noStockC6.summary.processingDays >= 0);
    assert.ok(noStockC6.summary.optimality, 'should report joint optimality metrics');
    assert.ok(noStockC6.summary.optimality.gap < 0.01, `expected gap < 1%, got ${noStockC6.summary.optimality.gap}`);

    const withStockC6 = await planMultiStage({
        pkg,
        highs,
        baseInput,
        targetRv: 18,
        includeProcessing: true,
        stock: { strawberry: 5000, chestnut: 3000, wheat: 5000 },
    });
    assert.equal(withStockC6.success, true, withStockC6.error);
    assert.ok(withStockC6.summary.processingDays > 0, 'C6 should schedule processing when profitable stock exists');
    assert.ok(withStockC6.summary.c6NetGain > 0, 'C6 net gain should be positive');
    assert.ok(withStockC6.stages.some(s => s.kind === 'processing'));

    // 4. Non-first Fastest Level-Up performs horizon comparison
    const nonFirst = await planMultiStage({
        pkg,
        highs,
        baseInput: { ...baseInput, priorities: ['coins', 'level_up'] },
        targetRv: 18,
        horizonDays: 20,
    });
    assert.equal(nonFirst.success, true, nonFirst.error);
    assert.ok(nonFirst.strategyComparison);
    assert.equal(nonFirst.strategyComparison.horizonDays, 20);
    assert.ok(['rush', 'stay'].includes(nonFirst.strategyComparison.recommended));
});

test('computeStageSwitches schedules rare causal transitions for fractional material chains', () => {
    const plan = {
        coin_items: [
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'rough_lumber', busy_units: 1.25 },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'standard_planks', busy_units: 0.75 },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', busy_units: 2.0 },
        ],
    };
    const switches = computeStageSwitches(plan, 8);
    assert.ok(switches.length >= 1 && switches.length <= 2);
    assert.ok(switches.every(s => s.facility === 'Woodworking Bench' && !s.recurringDaily));
    assert.ok(switches.some(s => s.fromItem === 'rough_lumber' && s.toItem === 'standard_planks'));
    assert.ok(switches[0].afterHours >= 1 && switches[0].afterHours <= 8 * 24 + 24);
});

test('computeStageSwitches produces a rare causal schedule that processes 100% of ore in discrete-time simulation and counts only physical machines at Day 0', () => {
    const plan = {
        coin_items: [
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', facility_count: 4, busy_units: 3.347111, cycle_time: 22.666667, electric_level: 4, reason: 'Used for sintered_ore_brick; takes turns with sintered_ore_brick, refined_ore, microcrystalline_ore_plate' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'sintered_ore_brick', facility_count: 1, busy_units: 0.418389, cycle_time: 22.666667, electric_level: 4, reason: 'Used for refined_ore; takes turns with coarse_sifted_ore' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'refined_ore', facility_count: 1, busy_units: 0.052555, cycle_time: 22.777778, electric_level: 4, reason: 'Used for microcrystalline_ore_plate; takes turns with coarse_sifted_ore' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'microcrystalline_ore_plate', facility_count: 1, busy_units: 0.013139, cycle_time: 22.777778, electric_level: 4, reason: 'For the level-up; takes turns with coarse_sifted_ore' },
        ],
    };
    const switches = computeStageSwitches(plan, 26.491, ['Chimney Kiln']);
    // Rare schedule: only a handful of events across the whole 27-day stage (not daily micro-windows).
    assert.ok(switches.length >= 3 && switches.length <= 9, `expected 3..9 rare switch events, got ${switches.length}`);
    assert.ok(switches.every(s => !s.recurringDaily && s.facility === 'Chimney Kiln'));
    // Final 3 switches should cascade all 4 Kilns together (T1 -> T2 -> T3 -> T4).
    const tail = switches.slice(-3);
    assert.deepEqual(tail.map(s => [s.fromItem, s.toItem, s.count]), [
        ['coarse_sifted_ore', 'sintered_ore_brick', 4],
        ['sintered_ore_brick', 'refined_ore', 4],
        ['refined_ore', 'microcrystalline_ore_plate', 4],
    ]);
    // Timestamps must be strictly increasing and finish before causalDoneDays.
    const causalDoneDays = Math.max(...switches.map(s => s.causalDoneDays || 0));
    assert.ok(causalDoneDays >= 26.49 && causalDoneDays < 27.6, `expected causalDoneDays ~27.3d, got ${causalDoneDays}`);
    for (let i = 1; i < switches.length; i++) {
        assert.ok(switches[i].afterMinutes > switches[i - 1].afterMinutes);
    }

    // Independent 1-minute discrete-time inventory verification following the UI whole-hour timestamps.
    const chain = ['coarse_sifted_ore', 'sintered_ore_brick', 'refined_ore', 'microcrystalline_ore_plate'];
    const reqs = [8, 8, 8, 4];
    const ratesHr = [3600 / 22.666667, 3600 / 22.666667, 3600 / 22.777778, 3600 / 22.777778];
    const rawRateHr = 3.347111 * ratesHr[0] * 8; // 4252.8 Mineral Sand/hr
    const assign = [4, 0, 0, 0];
    const inv = [0, 0, 0, 0, 0];
    let si = 0;
    const totalMins = Math.ceil(causalDoneDays * 24 * 60);
    for (let m = 0; m < totalMins; m++) {
        while (si < switches.length && m >= switches[si].afterHours * 60) {
            const sw = switches[si++];
            assign[chain.indexOf(sw.fromItem)] -= sw.count;
            assign[chain.indexOf(sw.toItem)] += sw.count;
        }
        inv[0] += rawRateHr / 60;
        for (let t = 0; t < 4; t++) {
            if (assign[t] <= 0) continue;
            const made = Math.min(assign[t] * ratesHr[t] / 60, inv[t] / reqs[t]);
            inv[t] -= made * reqs[t];
            inv[t + 1] += made;
        }
    }
    assert.ok(inv[4] >= 1320, `expected >= 1320 Microcrystalline Ore Plates processed causally, got ${inv[4].toFixed(1)}`);

    // Initial Day-0 recipe diff must only assign the 4 physical Kilns (all starting on coarse_sifted_ore), not 7.
    const diff = computeStageDiff(null, plan);
    const kilnAdds = diff.recipes.filter(r => r.facility === 'Chimney Kiln');
    const totalKilns = kilnAdds.reduce((s, r) => s + (r.count || 0), 0);
    assert.equal(totalKilns, 4, `expected 4 physical Kilns, got ${JSON.stringify(kilnAdds)}`);
    assert.deepEqual(kilnAdds.map(r => [r.toId, r.count]), [['coarse_sifted_ore', 4]]);
});

test('dedicated-head + tail-merge eliminates bench switches and cuts Fire-4 kiln switching to 1 switch on #4', () => {
    const owned = {
        'Chimney Kiln': [{ count: 4, level: 4 }],
        'Woodworking Bench': [{ count: 4, level: 4 }],
    };
    const plan = {
        coin_items: [
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', facility_count: 1, busy_units: 1.0, cycle_time: 7.083333, reason: 'Used for sintered_ore_brick; takes turns with sintered_ore_brick' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', facility_count: 1, busy_units: 0.045, cycle_time: 7.083333, reason: 'Used for sintered_ore_brick; takes turns with sintered_ore_brick' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'sintered_ore_brick', facility_count: 1, busy_units: 0.131, cycle_time: 7.083333, electric_level: 4, reason: 'Used for refined_ore; takes turns with coarse_sifted_ore' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'refined_ore', facility_count: 1, busy_units: 0.026, cycle_time: 11.388889, electric_level: 4, reason: 'Used for microcrystalline_ore_plate; takes turns with coarse_sifted_ore' },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'microcrystalline_ore_plate', facility_count: 1, busy_units: 0.007, cycle_time: 11.388889, electric_level: 4, reason: 'For the level-up; takes turns with coarse_sifted_ore' },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'rough_lumber', facility_count: 1, busy_units: 0.942, cycle_time: 7.083333, reason: 'Used for standard_planks; takes turns with standard_planks' },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'standard_planks', facility_count: 1, busy_units: 0.118, cycle_time: 7.083333, electric_level: 4, reason: 'Used for laminated_beams; takes turns with rough_lumber' },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'laminated_beams', facility_count: 1, busy_units: 0.024, cycle_time: 11.388889, electric_level: 4, reason: 'Used for densified_timber_component; takes turns with rough_lumber' },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'densified_timber_component', facility_count: 1, busy_units: 0.006, cycle_time: 11.388889, electric_level: 4, reason: 'For the level-up; takes turns with rough_lumber' },
        ],
    };
    const switches = computeStageSwitches(plan, 26.5, ['Chimney Kiln', 'Woodworking Bench'], null, owned);
    // Woodworking Bench fits 1+1+1+1 = 4 -> ZERO switches!
    assert.equal(switches.filter(s => s.facility === 'Woodworking Bench').length, 0);
    // Chimney Kiln keeps #1-2 on T0 (manual), #3 on T1 (E-mode), and switches ONLY #4 once (T2 -> T3 inside E-mode).
    const kilnSw = switches.filter(s => s.facility === 'Chimney Kiln');
    assert.equal(kilnSw.length, 1, `expected 1 tail-merge switch on #4, got ${JSON.stringify(kilnSw)}`);
    assert.deepEqual(kilnSw.map(s => [s.buildingNum, s.count, s.fromItem, s.toItem]), [
        [4, 1, 'refined_ore', 'microcrystalline_ore_plate'],
    ]);
    const doneDays = Math.max(...kilnSw.map(s => s.causalDoneDays));
    assert.ok(doneDays >= 26.5 && doneDays < 26.8, `expected doneDays ~26.69d, got ${doneDays}`);

    // Day-0 diff assigns 4 physical machines for both Kiln ([2,1,1,0]) and Bench ([1,1,1,1]).
    const diff = computeStageDiff(null, plan, [], null, null, owned);
    const kilnDiff = diff.recipes.filter(r => r.facility === 'Chimney Kiln');
    assert.equal(kilnDiff.reduce((s, r) => s + r.count, 0), 4);
    assert.equal(diff.recipes.filter(r => r.facility === 'Woodworking Bench').reduce((s, r) => s + r.count, 0), 4);

    // Independent 1-minute discrete-time verification following UI afterHours & Day-0 diff.
    const chain = ['coarse_sifted_ore', 'sintered_ore_brick', 'refined_ore', 'microcrystalline_ore_plate'];
    const reqs = [8, 8, 8, 4];
    const ratesHr = [3600 / 7.083333, 3600 / 7.083333, 3600 / 11.388889, 3600 / 11.388889];
    const rawRateHr = 1.045 * ratesHr[0] * 8;
    const assign = chain.map(it => kilnDiff.find(r => r.toId === it)?.count || 0);
    const inv = [0, 0, 0, 0, 0];
    let si = 0;
    for (let m = 0; m < Math.ceil(doneDays * 24 * 60); m++) {
        while (si < kilnSw.length && m >= kilnSw[si].afterHours * 60) {
            const sw = kilnSw[si++];
            assign[chain.indexOf(sw.fromItem)] -= sw.count;
            assign[chain.indexOf(sw.toItem)] += sw.count;
        }
        inv[0] += rawRateHr / 60;
        for (let t = 0; t < 4; t++) {
            if (assign[t] <= 0) continue;
            const made = Math.min(assign[t] * ratesHr[t] / 60, inv[t] / reqs[t]);
            inv[t] -= made * reqs[t];
            inv[t + 1] += made;
        }
    }
    const expectedPlates = (1.045 * ratesHr[0] * 24 * 26.5) / 256;
    assert.ok(inv[4] >= expectedPlates - 1, `expected >= ${expectedPlates.toFixed(1)} plates, got ${inv[4].toFixed(1)}`);
});

test('planMultiStage: Stockpile ON with rare workshop switching yields positive c6NetGain on RV 20->22 and RV 23->25',
    { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    for (const [fromRv, targetRv] of [[20, 22], [23, 25]]) {
        const setup = simpleSetup(fromRv);
        const res = await planMultiStage({
            pkg,
            highs,
            baseInput: {
                home_level: fromRv,
                e_mode_rv: fromRv,
                currency: 'coins',
                aniimo: 'best',
                facilities: setup.facilities,
                modules: setup.modules,
                always_running: true,
                compact_dispatch: true,
                priorities: ['level_up', 'coins'],
            },
            targetRv,
            includeProcessing: true,
        });
        assert.equal(res.success, true, `RV ${fromRv}->${targetRv} failed: ${res.error}`);
        assert.ok(res.summary.optimality, `RV ${fromRv}->${targetRv} must solve joint MILP (optimality != null)`);
        assert.ok(res.summary.optimality.gap < 0.01, `RV ${fromRv}->${targetRv} gap ${res.summary.optimality.gap} >= 1%`);
        assert.ok(res.summary.processingDays > 1, `RV ${fromRv}->${targetRv} expected processingDays > 1, got ${res.summary.processingDays}`);
        assert.ok(res.summary.c6NetGain > 1e7, `RV ${fromRv}->${targetRv} expected c6NetGain > 10M, got ${res.summary.c6NetGain}`);
        assert.ok(res.stages.some(st => st.kind === 'processing'), `RV ${fromRv}->${targetRv} expected processing stage`);
    }
});
