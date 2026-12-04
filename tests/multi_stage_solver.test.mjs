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
    assert.ok(route.stages[0].carry.length > 0, 'look-ahead should carry stockpiled items to next stage');
    assert.ok(route.summary.optimality, 'should report joint optimality metrics');
    assert.ok(route.summary.optimality.gap < 0.001, `expected gap < 0.1%, got ${route.summary.optimality.gap}`);

    // 2. daily_coin_expense reduces surplus / increases level-up time
    const withExp = await planMultiStage({ pkg, highs, baseInput, targetRv: 18, includeProcessing: false, dailyCoinExpense: 500000 });
    assert.equal(withExp.success, true, withExp.error);
    assert.ok(withExp.stages[0].days >= route.stages[0].days - 1e-6);

    // 3. C6 processing phase: empty stock vs raw stock -> positive gain
    const noStockC6 = await planMultiStage({ pkg, highs, baseInput, targetRv: 18, includeProcessing: true, stock: {} });
    assert.equal(noStockC6.success, true, noStockC6.error);
    assert.ok(noStockC6.summary.processingDays >= 0);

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

test('computeStageSwitches schedules timed transitions for fractional workshop shares', () => {
    const plan = {
        coin_items: [
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'rough_lumber', busy_units: 1.25 },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'standard_planks', busy_units: 0.75 },
            { status: 'producing', facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', busy_units: 2.0 },
        ],
    };
    const switches = computeStageSwitches(plan, 8);
    assert.equal(switches.length, 1);
    assert.equal(switches[0].facility, 'Woodworking Bench');
    assert.equal(switches[0].buildingNum, 2);
    assert.equal(switches[0].fromItem, 'rough_lumber');
    assert.equal(switches[0].toItem, 'standard_planks');
    assert.equal(switches[0].afterHours, 48);
    assert.equal(switches[0].recurringDaily, false);
});
