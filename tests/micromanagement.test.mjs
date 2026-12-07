import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import highsModule from '../web/vendor/highs/highs.mjs';
import { simpleSetup, SPECIAL_RECIPES, SEASONS } from '../web/facility-config.js';
import { solveWithIncumbent } from '../web/highs-solve.js';
import {
    NO_REPLANT_SWITCHABLE,
    MICRO_MIN_MOMENT_GAIN_RATIO,
    augmentLpWith2PhaseControl,
    augmentLpWithMultiPhaseControl,
    collapseRedundantPhases,
    computePhaseTransitionSwitches,
    computeMultiPhaseSwitches,
    planMultiStage,
} from '../web/multi-stage-plan.js';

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

test('computePhaseTransitionSwitches pairs swaps, starts, and stops in order', () => {
    const p0 = {
        coin_items: [
            { status: 'producing', facility: 'Carousel Mill', item_name: 'cocoa_powder', facility_count: 1 },
            { status: 'producing', facility: 'Carousel Mill', item_name: 'gold_dust', facility_count: 1 },
            { status: 'producing', facility: 'Blazing Stove', item_name: 'bread', facility_count: 2 },
        ],
    };
    const p1 = {
        coin_items: [
            { status: 'producing', facility: 'Carousel Mill', item_name: 'cocoa_powder', facility_count: 1 },
            { status: 'producing', facility: 'Carousel Mill', item_name: 'pearl_powder', facility_count: 1 },
            { status: 'producing', facility: 'Blazing Stove', item_name: 'bread', facility_count: 1 },
            { status: 'producing', facility: 'Crafting Table', item_name: 'glitter_powder', facility_count: 1 },
        ],
    };
    const sw = computePhaseTransitionSwitches(p0, p1, 15);
    assert.equal(sw.length, 3);
    const stove = sw.find(x => x.facility === 'Blazing Stove');
    assert.equal(stove.fromItem, 'bread');
    assert.equal(stove.toItem, null);
    assert.equal(stove.afterHours, 360);
    const mill = sw.find(x => x.facility === 'Carousel Mill');
    assert.equal(mill.fromItem, 'gold_dust');
    assert.equal(mill.toItem, 'pearl_powder');
    assert.equal(mill.buildingNum, 2);
    const craft = sw.find(x => x.facility === 'Crafting Table');
    assert.equal(craft.fromItem, null);
    assert.equal(craft.toItem, 'glitter_powder');
});

test('augmentLpWith2PhaseControl locks Farmland/Woodland when noReplant is true', () => {
    const prob = {
        lp: 'Maximize\n obj: + 1 x0 + 1 x1 + 1 x2 + 1 x3\nSubject To\n c0: + 1 x0 <= 10\nBounds\n 0 <= x0 <= 10\n 0 <= x1 <= 10\n 0 <= x2 <= 10\n 0 <= x3 <= 10\nEnd',
        variables: 4,
        variable_keys: ['s0:units:wheat', 's1:units:wheat', 's0:units:cocoa_powder', 's1:units:cocoa_powder'],
    };
    const itemsByName = new Map([
        ['wheat', { name: 'wheat', facility: 'Farmland' }],
        ['cocoa_powder', { name: 'cocoa_powder', facility: 'Carousel Mill' }],
    ]);
    const lpNoReplant = augmentLpWith2PhaseControl(prob, itemsByName, { noReplant: true });
    assert.ok(lpNoReplant.includes('sw_lock_0: + 1 x1 - 1 x0 = 0'));
    assert.ok(lpNoReplant.includes('sw_diff_1: + 1 x3 - 1 x2 - 1 x4 + 1 x5 = 0'));

    const lpWithFields = augmentLpWith2PhaseControl(prob, itemsByName, { noReplant: false });
    assert.ok(!lpWithFields.includes('sw_lock_'));
    assert.ok(lpWithFields.includes('sw_diff_0:'));
    assert.ok(lpWithFields.includes('sw_diff_1:'));
});

test('augmentLpWith2PhaseControl locks both units and rates for lockFacilities', () => {
    const prob = {
        lp: 'Maximize\n obj: + 1 x0 + 1 x1 + 1 x2 + 1 x3\nSubject To\n c0: + 1 x0 <= 10\nBounds\n 0 <= x0 <= 10\n 0 <= x1 <= 10\n 0 <= x2 <= 10\n 0 <= x3 <= 10\nEnd',
        variables: 4,
        variable_keys: ['s0:units:wood_plank', 's1:units:wood_plank', 's0:rate:wood_plank', 's1:rate:wood_plank'],
    };
    const itemsByName = new Map([
        ['wood_plank', { name: 'wood_plank', facility: 'Woodworking Bench' }],
    ]);
    const lp = augmentLpWith2PhaseControl(prob, itemsByName, {
        noReplant: false,
        lockFacilities: new Set(['Woodworking Bench']),
    });
    assert.ok(lp.includes('sw_lock_0: + 1 x1 - 1 x0 = 0'));
    assert.ok(lp.includes('sw_rlock_1: + 1 x3 - 1 x2 = 0'));
});

test('computePhaseTransitionSwitches excludes lockFacilities and records toElectric', () => {
    const p0 = {
        coin_items: [
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'wood_plank', facility_count: 2 },
            { status: 'producing', facility: 'Carousel Mill', item_name: 'gold_dust', facility_count: 1 },
        ],
    };
    const p1 = {
        coin_items: [
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'refined_wood_plank', facility_count: 2 },
            { status: 'producing', facility: 'Carousel Mill', item_name: 'bright_silver_powder', facility_count: 1, electric_level: 3 },
        ],
    };
    const sw = computePhaseTransitionSwitches(p0, p1, 24, {
        excludeFacilities: new Set(['Woodworking Bench']),
    });
    assert.equal(sw.length, 1);
    assert.equal(sw[0].facility, 'Carousel Mill');
    assert.equal(sw[0].toElectric, true);
    assert.equal(sw[0].microPhase, true);
});

test('augmentLpWithMultiPhaseControl links consecutive boundaries for K=3 phases', () => {
    const prob = {
        lp: 'Maximize\n obj: + 1 x0 + 1 x1 + 1 x2 + 1 x3 + 1 x4 + 1 x5\nSubject To\n c0: + 1 x0 <= 10\nBounds\n 0 <= x0 <= 10\n 0 <= x1 <= 10\n 0 <= x2 <= 10\n 0 <= x3 <= 10\n 0 <= x4 <= 10\n 0 <= x5 <= 10\nEnd',
        variables: 6,
        variable_keys: [
            's0:units:wheat', 's1:units:wheat', 's2:units:wheat',
            's0:units:cocoa_powder', 's1:units:cocoa_powder', 's2:units:cocoa_powder',
        ],
    };
    const itemsByName = new Map([
        ['wheat', { name: 'wheat', facility: 'Farmland' }],
        ['cocoa_powder', { name: 'cocoa_powder', facility: 'Carousel Mill' }],
    ]);
    const lp = augmentLpWithMultiPhaseControl(prob, itemsByName, { numPhases: 3, noReplant: true });
    assert.ok(lp.includes('sw_lock_0: + 1 x1 - 1 x0 = 0'));
    assert.ok(lp.includes('sw_lock_1: + 1 x2 - 1 x1 = 0'));
    assert.ok(lp.includes('sw_diff_2: + 1 x4 - 1 x3'));
    assert.ok(lp.includes('sw_diff_3: + 1 x5 - 1 x4'));
    assert.equal(MICRO_MIN_MOMENT_GAIN_RATIO, 0.003);
});

test('collapseRedundantPhases merges identical adjacent phases and computeMultiPhaseSwitches assigns phaseIndex', () => {
    const pA = {
        rate_per_second: 10,
        coin_items: [{ status: 'producing', facility: 'Carousel Mill', item_name: 'cocoa_powder', facility_count: 1 }],
    };
    const pA2 = {
        rate_per_second: 12,
        coin_items: [{ status: 'producing', facility: 'Carousel Mill', item_name: 'cocoa_powder', facility_count: 1 }],
    };
    const pB = {
        rate_per_second: 20,
        coin_items: [{ status: 'producing', facility: 'Carousel Mill', item_name: 'gold_dust', facility_count: 1 }],
    };
    const pC = {
        rate_per_second: 25,
        coin_items: [{ status: 'producing', facility: 'Carousel Mill', item_name: 'pearl_powder', facility_count: 1 }],
    };
    const collapsed = collapseRedundantPhases([pA, pA2, pB, pC], [6, 6, 12, 6]);
    assert.equal(collapsed.phases.length, 3);
    assert.deepEqual(collapsed.phaseDays, [12, 12, 6]);
    assert.equal(collapsed.phases[0].rate_per_second, 11);

    const switches = computeMultiPhaseSwitches(collapsed.phases, collapsed.phaseDays, {
        existingWorkshopSwitches: [{ afterHours: 240, facility: 'Chimney Kiln', fromItem: 'coarse_sifted_ore', toItem: 'sintered_ore_brick', count: 1 }],
    });
    const micro = switches.filter(sw => sw.microPhase);
    assert.equal(micro.length, 2);
    assert.equal(micro[0].afterHours, 288);
    assert.equal(micro[0].phaseIndex, 1);
    assert.equal(micro[0].toItem, 'gold_dust');
    assert.equal(micro[1].afterHours, 576);
    assert.equal(micro[1].phaseIndex, 2);
    assert.equal(micro[1].toItem, 'pearl_powder');
    assert.equal(switches.length, 3);
});

test('planMultiStage: RV 22 (30d) micromanagement without and with fields', { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    const setup22 = simpleSetup(22);
    const locked = [...SPECIAL_RECIPES, ...SEASONS.flatMap(s => s.recipeNotes)].map(r => r.name);
    const baseInput = {
        home_level: 22,
        e_mode_rv: 22,
        currency: 'coins',
        aniimo: 'best',
        facilities: setup22.facilities,
        modules: setup22.modules,
        exclude: [...new Set(locked)],
        always_running: true,
        compact_dispatch: true,
        priorities: ['coins'],
    };

    const resNoFields = await planMultiStage({
        pkg,
        highs,
        baseInput,
        targetRv: 22,
        micromanagement: true,
        micromanagementIncludeFields: false,
    });
    assert.equal(resNoFields.success, true, resNoFields.error);
    assert.equal(resNoFields.route.fromRv, 22);
    assert.equal(resNoFields.route.toRv, 22);
    assert.equal(resNoFields.stages[0].kind, 'horizon');
    assert.ok(resNoFields.summary.microNetGain > 0, `expected positive microNetGain, got ${resNoFields.summary.microNetGain}`);
    assert.ok(resNoFields.stages[0].switches.length > 0, 'expected switches');
    assert.ok(resNoFields.stages[0].diff.recipes.length > 0, 'expected Day-0 diff recipes on horizon stage');
    assert.ok(resNoFields.stages[0].phases?.length >= 2 && resNoFields.stages[0].phases.length <= 5, 'expected 2..5 phases');
    assert.equal(resNoFields.stages[0].phaseDays?.length, resNoFields.stages[0].phases.length, 'expected phaseDays matching phases');
    assert.equal(resNoFields.stages[0].microMoments, resNoFields.stages[0].phases.length - 1);
    assert.ok(resNoFields.stages[0].phaseDays.every(d => d >= 30 * 0.2 - 1e-6), 'every phase must be >= 20% of stage time');
    assert.ok(Math.abs(resNoFields.stages[0].phaseDays.reduce((a, b) => a + b, 0) - 30) < 1e-3);
    assert.ok(
        resNoFields.stages[0].switches.every(sw => NO_REPLANT_SWITCHABLE.has(sw.facility)),
        'noReplant must not switch Farmland/Woodland',
    );

    const resWithFields = await planMultiStage({
        pkg,
        highs,
        baseInput,
        targetRv: 22,
        micromanagement: true,
        micromanagementIncludeFields: true,
    });
    assert.equal(resWithFields.success, true, resWithFields.error);
    assert.ok(resWithFields.summary.microNetGain > 0, `expected positive microNetGain with fields, got ${resWithFields.summary.microNetGain}`);
    assert.ok(resWithFields.stages[0].switches.length > 0, 'expected switches with fields');
});

test('planMultiStage: RV 20 -> 22 + Stockpile ON + micromanagement', { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    const setup20 = simpleSetup(20);
    const locked = [...SPECIAL_RECIPES, ...SEASONS.flatMap(s => s.recipeNotes)].map(r => r.name);
    const baseInput = {
        home_level: 20,
        e_mode_rv: 20,
        currency: 'coins',
        aniimo: 'best',
        facilities: setup20.facilities,
        modules: setup20.modules,
        exclude: [...new Set(locked)],
        always_running: true,
        compact_dispatch: true,
        priorities: ['level_up', 'coins'],
    };

    const res = await planMultiStage({
        pkg,
        highs,
        baseInput,
        targetRv: 22,
        includeProcessing: true,
        micromanagement: true,
        micromanagementIncludeFields: false,
    });
    assert.equal(res.success, true, res.error);
    assert.equal(res.summary.micromanagement, true);
    assert.ok(res.summary.microNetGain > 0, `expected microNetGain > 0, got ${res.summary.microNetGain}`);
    assert.ok(res.stages.some(st => st.kind === 'level_up' && st.switches?.length > 0));
    const microStage = res.stages.find(st => st.microGain > 0);
    assert.ok(microStage, 'expected at least one micromanaged level_up stage');
    assert.ok(microStage.phases?.length >= 2 && microStage.phases.length <= 5, 'expected 2..5 phases on micromanaged stage');
    assert.equal(microStage.phaseDays?.length, microStage.phases.length, 'expected phaseDays matching phases');
    assert.ok(microStage.phaseDays.every(d => d >= microStage.days * 0.2 - 0.05), 'every phase must be >= 20% of stage time');
    assert.ok(Math.abs(microStage.phaseDays.reduce((a, b) => a + b, 0) - microStage.days) < 0.05, 'phaseDays must sum to stage days');
});

test('planMultiStage: RV 21 -> 22 custom roster + Stockpile ON + micromanagement', { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    const fixtures = JSON.parse(fs.readFileSync(new URL('./fixtures/session-configs.json', import.meta.url), 'utf8'));
    const entry = fixtures.find(e => e.id === 'rv21-custom31-mwn');
    assert.ok(entry, 'rv21-custom31-mwn fixture must exist');
    const cfg = JSON.parse(zlib.gunzipSync(Buffer.from(entry.share, 'base64url')));
    const setup21 = simpleSetup(21);
    const unlocked = new Set(cfg.unlockedSpecial || []);
    const excl = new Set([
        ...SPECIAL_RECIPES.filter(r => !unlocked.has(r.name)).map(r => r.name),
        ...SEASONS.filter(s => s.id !== 'magical_wonder_night').flatMap(s => s.recipeNotes.map(r => r.name)),
        ...(cfg.skippedRecipes || []),
    ]);
    const members = (cfg.roster || []).map(m => ({
        name: m.name,
        form: m.form || '',
        abilities: m.abilities || {},
        personalities: (m.personalities || []).filter(Boolean),
    }));
    const res = await planMultiStage({
        pkg,
        highs,
        baseInput: {
            home_level: 21,
            e_mode_rv: 21,
            currency: 'coins',
            aniimo: 'roster',
            roster: { members, slots: cfg.rosterSlots || 18, reserve_level: 0, dispatch: {} },
            season: 'magical_wonder_night',
            facilities: setup21.facilities,
            modules: setup21.modules,
            exclude: [...excl],
            always_running: true,
            compact_dispatch: true,
            priorities: ['level_up', 'coins'],
        },
        targetRv: 22,
        includeProcessing: true,
        micromanagement: true,
        micromanagementIncludeFields: false,
    });
    assert.equal(res.success, true, res.error);
    assert.ok(res.summary.microNetGain > 0, `expected positive microNetGain on custom roster, got ${res.summary.microNetGain}`);
    const st = res.stages.find(s => s.microGain > 0);
    assert.ok(st?.phases?.length >= 2 && st.phases.length <= 5, 'expected expanded multi-phase custom roster stage');
    assert.equal(st.phaseDays?.length, st.phases.length, 'expected phaseDays matching phases');
    assert.ok(st.phaseDays.every(d => d >= st.days * 0.2 - 0.05), 'every phase must be >= 20% of stage time');
    assert.ok(Math.abs(st.phaseDays.reduce((a, b) => a + b, 0) - st.days) < 0.05, 'phaseDays must sum to stage days');
    assert.ok(st.switches?.length > 0, 'expected switches on custom roster stage');
});

test('planMultiStage: Stockpile OFF keeps rare Woodworking Bench & Chimney Kiln switching (micro off & on)', { skip: !fs.existsSync(wasmPath) }, async () => {
    const { pkg, highs } = await loadSolver();
    const setup21 = simpleSetup(21);
    const baseInput = {
        home_level: 21,
        e_mode_rv: 21,
        currency: 'coins',
        aniimo: 'best',
        facilities: setup21.facilities,
        modules: setup21.modules,
        always_running: true,
        compact_dispatch: true,
        priorities: ['level_up', 'coins'],
    };
    for (const micro of [false, true]) {
        const res = await planMultiStage({
            pkg,
            highs,
            baseInput,
            targetRv: 22,
            includeProcessing: false,
            micromanagement: micro,
            micromanagementIncludeFields: false,
        });
        assert.equal(res.success, true, res.error);
        const st = res.stages.find(s => s.kind === 'level_up');
        assert.ok(st, 'expected level_up stage');
        assert.ok(st.days < 23, `expected workshop-switched pace < 23d with Stockpile OFF (micro=${micro}), got ${st.days}`);
        assert.ok(st.useWorkshopSwitching?.includes('Woodworking Bench'), 'expected Woodworking Bench switching');
        assert.ok(st.useWorkshopSwitching?.includes('Chimney Kiln'), 'expected Chimney Kiln switching');
        const wsSwitches = (st.switches || []).filter(sw => !sw.microPhase && (sw.facility === 'Woodworking Bench' || sw.facility === 'Chimney Kiln'));
        assert.ok(wsSwitches.length >= 2, `expected rare Woodworking/Chimney switches (micro=${micro}), got ${wsSwitches.length}`);
        assert.ok((st.plan?.rate_per_second || 0) * 86400 > 1e7, 'expected coin-optimized stage rate');
    }
});

test('solveWithIncumbent completes extra sw_diff columns via pure LP for valid extra# warm starts', { skip: !fs.existsSync(wasmPath) }, async () => {
    const { highs } = await loadSolver();
    // 4 base variables (x0=s0:units:a, x1=s1:units:a, x2=s0:extra#0, x3=s1:rate:a) plus augmented x4,x5 (sw_diff).
    // Valid incumbent switches x0=1 -> x1=2 (requiring x4=1, x5=0) with x2=1.
    const lp = [
        'Maximize',
        ' obj: + 10 x0 + 20 x1 + 5 x3 - 0.1 x4 - 0.1 x5',
        'Subject To',
        ' c_extra: + 1 x0 - 1 x2 <= 0',
        ' c_rate: + 1 x3 - 2 x1 <= 0',
        ' sw_diff_0: + 1 x1 - 1 x0 - 1 x4 + 1 x5 = 0',
        'Bounds',
        ' 0 <= x0 <= 2',
        ' 0 <= x1 <= 2',
        ' 0 <= x2 <= 1',
        ' 0 <= x3 <= 10',
        ' 0 <= x4 <= 1000',
        ' 0 <= x5 <= 1000',
        'General',
        ' x0 x1 x2',
        'End',
    ].join('\n');
    const problem = {
        lp,
        variables: 4,
        variable_keys: ['s0:units:a', 's1:units:a', 's0:extra#0', 's1:rate:a'],
    };
    const incumbent = [1, 2, 1, 4]; // obj = 10 + 40 + 20 - 0.1 = 69.9
    const res = solveWithIncumbent(highs, problem, {
        exactPureLpWarm: true,
        mip_rel_gap: 0.01,
        mip_max_nodes: 0,
        mip_heuristic_effort: 0,
        mip_heuristic_run_feasibility_jump: false,
    }, incumbent, true);
    assert.ok(Number.isFinite(res.ObjectiveValue), `expected feasible warm-started solution, got ${res.Status}`);
    assert.ok(res.ObjectiveValue >= 69.89, `expected warm start objective >= 69.9, got ${res.ObjectiveValue}`);
});
