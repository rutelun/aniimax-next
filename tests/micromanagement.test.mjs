import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import highsModule from '../web/vendor/highs/highs.mjs';
import { simpleSetup, SPECIAL_RECIPES, SEASONS } from '../web/facility-config.js';
import {
    NO_REPLANT_SWITCHABLE,
    augmentLpWith2PhaseControl,
    computePhaseTransitionSwitches,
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
    assert.equal(resNoFields.stages[0].phases?.length, 2, 'expected 2 phases');
    assert.equal(resNoFields.stages[0].phaseDays?.length, 2, 'expected phaseDays tuple');
    assert.ok(Math.abs((resNoFields.stages[0].phaseDays[0] + resNoFields.stages[0].phaseDays[1]) - 30) < 1e-6);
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
    assert.equal(microStage.phases?.length, 2, 'expected 2 phases on micromanaged stage');
    assert.equal(microStage.phaseDays?.length, 2, 'expected phaseDays on micromanaged stage');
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
    assert.ok(st?.phases?.length === 2, 'expected expanded 2-phase custom roster stage');
    assert.ok(st.switches?.length > 0, 'expected switches on custom roster stage');
});
