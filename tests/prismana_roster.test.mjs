import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import { buildPrismanaSearchRoster, substituteOwnedInPlan, substituteOwnedNonPrismanas, bestPersonalitiesForCard } from '../web/prismana-roster.js';
import { compactMeasuredTeam } from '../web/measured-team.js';
import { buildReactiveDispatch, measuredDispatchWork, permanentWorkers } from '../web/reactive-dispatch.js';
import { cropPeakInput, selectCropPeakTeam } from '../web/crop-peaks.js';
import { FACILITIES } from '../web/facility-config.js';

const wasm = new URL('../web/pkg/aniimax_bg.wasm', import.meta.url);
const catalog = JSON.parse(fs.readFileSync(new URL('../web/aniimo-catalog.json', import.meta.url), 'utf8')).entries;
const RESIDENT_FACILITIES = new Set(FACILITIES.filter(f => f.category === 'Aniimo Materials').map(f => f.name));
const ENVIRONMENT_BUILDING_ABILITY = { 'Heat Furnace': 'Fire', 'Cooling Unit': 'Ice', 'Sunlamp': 'Light' };
const PERSONALITIES = Object.fromEntries(FACILITIES.filter(f => f.personality).map(f => [f.name, f.personality]));

test('buildPrismanaSearchRoster keeps owned Prismanas, zeroes owned non-Prismanas, and builds compact optimal non-Prismana templates',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));

    const userRoster = [
        { name: 'Royalby (Prismana Form)', catalogId: 'royalby-prismana', count: 1, abilities: { Wind: 4, Light: 3, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1019' },
        { name: 'Sparki (Forest Form)', catalogId: 'sparki-forest', count: 1, abilities: { Fire: 2 }, personalities: [], family: null },
    ];
    const facilities = {
        Farmland: [{ count: 4, level: 3 }],
        'Tidewhisper Sandcastle': [{ count: 1, level: 3 }],
        'Heat Furnace': [{ count: 1, level: 1 }],
        'Blazing Stove': [{ count: 1, level: 3 }],
        'Chimney Kiln': [{ count: 1, level: 3 }],
    };

    const { members, templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities, recipes, exclude: [], limit: 20, season: null,
    });

    assert.equal(members[0].count, 1, 'owned Prismana keeps its count');
    assert.equal(members[1].count, 0, 'owned non-Prismana Sherro zeroed in Stage 1');
    assert.equal(members[2].count, 0, 'owned non-Prismana Sparki zeroed in Stage 1');

    const tplList = Object.values(templates);
    assert.ok(tplList.length > 0 && tplList.length <= 20, `template pool stays compact (${tplList.length})`);
    assert.ok(tplList.every(t => !t.catalogId.includes('prismana')), 'no Prismana in catalog templates');

    // Sherro (1019) gets Judicious for Tidewhisper Sandcastle
    const sherroTpl = tplList.find(t => t.family === '1019');
    assert.ok(sherroTpl, 'includes Tidewhisper Sandcastle family 1019 template');
    assert.ok(sherroTpl.personalities.includes('Judicious'), 'gives optimal Judicious trait to 1019 template');

    // Fire splits into Practical (Chimney Kiln) and Nimble (Blazing Stove) because they are opposed
    const fireTpls = tplList.filter(t => (t.abilities.Fire || 0) >= 3 && Object.keys(t.abilities).length === 1);
    assert.equal(fireTpls.length, 2, 'splits Fire into two conflict-free trait templates');
    assert.ok(fireTpls.some(t => t.personalities.includes('Practical')));
    assert.ok(fireTpls.some(t => t.personalities.includes('Nimble')));
});

test('Stage 1 + Stage 2 substitutes owned climate/crop non-Prismanas while keeping optimal trait Suggested resident when owned lacks trait',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));

    // Owned roster:
    // 0: Infergon (Prismana) - kept from Stage 1
    // 1: Panpanta (NO Judicious trait) -> MUST NOT replace Panpanta [Judicious] because income would drop!
    // 2: Sparki (Fire 2) -> SHOULD replace catalog Fire worker on Heat Furnace (no degradation!)
    // 3: Shrubclaw (Grass 2, Earth 3, Hauling 3) -> SHOULD replace catalog crop worker if crops stay < 21s!
    // 4: Erlath (Water 3) -> SHOULD replace catalog Water worker on crops!
    // 5: Stellarys (Dark 3, Leisure 3, family 1001) -> SHOULD replace catalog Dark worker on crops!
    const userRoster = [
        { name: 'Royalby (Prismana Form)', catalogId: 'royalby-prismana', count: 1, abilities: { Wind: 4, Light: 3, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Panpanta', catalogId: 'panpanta', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1017' },
        { name: 'Sparki (Forest Form)', catalogId: 'sparki-forest', count: 1, abilities: { Fire: 2 }, personalities: [], family: null },
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 1, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Erlath', catalogId: 'erlath', count: 1, abilities: { Water: 3 }, personalities: [], family: null },
        { name: 'Stellarys', catalogId: 'stellarys', count: 1, abilities: { Dark: 3, Leisure: 3 }, personalities: [], family: '1001' },
    ];

    const sandcastleRecipe = recipes.find(r => r.facility === 'Tidewhisper Sandcastle' && r.name === 'sea_salt');
    assert.ok(sandcastleRecipe, 'finds 1017 Tidewhisper Sandcastle recipe');
    const keep = new Set(['wheat', sandcastleRecipe.name]);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const facilities = {
        Farmland: [{ count: 2, level: 1 }],
        'Tidewhisper Sandcastle': [{ count: 1, level: 1 }],
        'Heat Furnace': [{ count: 1, level: 1 }],
    };

    const { members: stage1Members, templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities, recipes, exclude, limit: 10, season: null,
    });

    const baseInput = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 2, level: 1, lit: false, powered: false },
                { facility: 'Tidewhisper Sandcastle', count: 1, level: 1, lit: false, powered: false },
            ],
            climate: { 'Heat Furnace': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: stage1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };

    // Solve Stage 1 draft
    const draftPayload = JSON.stringify(baseInput);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    assert.equal(draftPlan.success, true, draftPlan.error);

    // Verify Stage 1 used the catalog Panpanta [Judicious] template (higher income than traitless owned Panpanta!)
    const sandcastleStep = draftPlan.coin_items.find(s => s.status === 'producing' && s.facility === 'Tidewhisper Sandcastle');
    assert.ok(sandcastleStep && templates[sandcastleStep.crew]?.family === '1017', 'Stage 1 staffs Sandcastle with catalog 1017 [Judicious]');

    // Build layout & measured Stage-1 dispatch
    const sites = [
        { facility: 'Farmland', crop: 'wheat', x: 0, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Farmland', crop: 'wheat', x: 4, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Tidewhisper Sandcastle', crop: sandcastleRecipe.name, x: 8, y: 0, w: 5, h: 5, cycle: 600, batchWeight: 6 },
    ];
    const layout = { storages: [{ x: 14, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = stage1Members.map((m, i) => templates[i] ? { ...templates[i], assumed: true, catalogTemplate: true } : m);
    const dispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    const measuredInput = { ...baseInput, compact_dispatch: true, roster: { ...baseInput.roster, dispatch } };
    const mPayload = JSON.stringify(measuredInput);
    const mModel = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const stage1Plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(stage1Plan.success, true, stage1Plan.error);

    const m0 = measuredDispatchWork(stage1Plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: stage1Plan.roster_workload,
        permanent: permanentWorkers(stage1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: stage1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(stage1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        continuous_upper_bounds: [[JSON.stringify(['coins', { floors: [] }]), stage1Plan.rate_per_second]],
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    // Run Stage 2 substitution!
    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: stage1Plan,
        context: s1Context,
        input: baseInput,
        userRoster,
        templates,
        limit: 10,
    });
    assert.ok(stage2, 'Stage 2 returns substituted plan');
    assert.ok(stage2.rate_per_second >= stage1Plan.rate_per_second - 1e-9, 'Stage 2 preserves exact Stage-1 income');
    assert.ok(stage2.crop_peaks.completion < stage2.crop_peaks.targetSeconds, 'Stage 2 preserves <21s crop regrowth');

    // Owned Sparki (index 2) MUST have replaced the catalog Fire worker on Heat Furnace!
    const heatStaff = stage2.staffing.find(([b]) => b === 'Heat Furnace');
    assert.equal(heatStaff?.[1], 2, 'owned Sparki substituted onto Heat Furnace');

    // Traitless owned Sherro (index 1) MUST NOT replace catalog Sherro [Judicious] on Tidewhisper Sandcastle!
    const finalSandcastle = stage2.coin_items.find(s => s.status === 'producing' && s.facility === 'Tidewhisper Sandcastle');
    assert.ok(finalSandcastle && finalSandcastle.crew !== 1, 'traitless owned Sherro does not replace optimal Judicious template');
    assert.ok(stage2.suggested_templates[finalSandcastle.crew]?.personalities.includes('Judicious'),
        'remaining suggested Sandcastle template keeps required Judicious trait');

    // Owned non-Prismana crop workers (Shrubclaw/Erlath/Stellarys) should be substituted in place of templates,
    // preferring versatile multi-crop Shrubclaw (Grass 2 + Earth 3 + Hauling 3) on plot tasks.
    assert.ok(stage2.active_owned_counts[3] > 0,
        'versatile multi-crop Shrubclaw substituted into crop tasks');
});

test('Stage 2 substitutes owned resident with trait and idle Prismana copy while preserving tight Stage-1 upper bound',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const dewyRecipe = recipes.find(r => r.facility === 'Dewy House' && r.family === '1035');
    assert.ok(dewyRecipe, 'finds Dewy House family 1035 recipe');

    const userRoster = [
        // 0: Owned Prismana with 2 copies (only 0-1 needed for work; spare copy can staff 2nd Heat Furnace!)
        { name: 'Ignitis (Prismana Form)', catalogId: 'ignitis-prismana', count: 2, abilities: { Fire: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        // 1: Owned Fragrancier WITH Instinctive trait -> MUST replace Stage-1 Dewy House template!
        { name: 'Fragrancier', catalogId: 'fragrancier', count: 1, abilities: { Dark: 3, Leisure: 3, Perfumery: 3 }, personalities: ['Instinctive'], family: '1035' },
        // 2: Owned Sparki -> MUST be preferred for 1st Heat Furnace before spare Ignitis!
        { name: 'Sparki (Forest Form)', catalogId: 'sparki-forest', count: 1, abilities: { Fire: 2 }, personalities: [], family: null },
    ];

    const keep = new Set(['wheat', dewyRecipe.name]);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const rosterNoSparki = userRoster.slice(0, 2);
    const fac = {
        Farmland: [{ count: 2, level: 1 }],
        'Dewy House': [{ count: 1, level: 3 }],
        'Heat Furnace': [{ count: 1, level: 1 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster: rosterNoSparki, catalog, facilities: fac, recipes, exclude, limit: 10, season: null,
    });
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 2, level: 1, lit: false, powered: false },
                { facility: 'Dewy House', count: 1, level: 3, lit: false, powered: false },
            ],
            climate: { 'Heat Furnace': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    assert.equal(draftPlan.success, true, draftPlan.error);

    const sites = [
        { facility: 'Farmland', crop: 'wheat', x: 0, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Farmland', crop: 'wheat', x: 4, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Dewy House', crop: dewyRecipe.name, x: 8, y: 0, w: 2, h: 2, cycle: 600, batchWeight: 6 },
    ];
    const layout = { storages: [{ x: 12, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const dispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    const measuredInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch } };
    const mPayload = JSON.stringify(measuredInput);
    const mModel = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const stage1Plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(stage1Plan.success, true, stage1Plan.error);

    const m0 = measuredDispatchWork(stage1Plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: stage1Plan.roster_workload,
        permanent: permanentWorkers(stage1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: stage1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    const tightBound = stage1Plan.rate_per_second * 1.0005;
    Object.assign(stage1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        upper_bound: tightBound,
        continuous_upper_bounds: [[JSON.stringify(['coins', { floors: [] }]), tightBound]],
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: stage1Plan,
        context: s1Context,
        input,
        userRoster: rosterNoSparki,
        templates: s1Templates,
        limit: 10,
    });
    assert.ok(stage2, 'Stage 2 returns substituted plan');
    assert.ok(stage2.rate_per_second >= stage1Plan.rate_per_second - 1e-9, 'preserves Stage-1 income');
    assert.ok(stage2.upper_bound <= tightBound + 1e-9, 'never loosens tight Stage-1 upper bound');

    const finalDewy = stage2.coin_items.find(s => s.status === 'producing' && s.facility === 'Dewy House');
    assert.equal(finalDewy?.crew, 1, 'owned Fragrancier [Instinctive] substituted onto Dewy House');

    const heatStaff = stage2.staffing.find(([b]) => b === 'Heat Furnace');
    assert.equal(heatStaff?.[1], 0, 'idle owned Ignitis (Prismana Form) copy substituted onto Heat Furnace');
});

test('Stage 2 Phase 2D relieves a workshop-distracted crop grower using an idle pure-crop owned worker',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['willow_wood', 'wood_sculpture']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const userRoster = [
        // 0: Owned Prismana holding Artisanship 4 + Grass 3 + Dark 4 (will share Crafting Table + Woodland)
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        // 1: Owned pure-crop Dark + Water worker (idle in Stage 1 because non-Prismana)
        { name: 'Stellarys (Rainfall Form)', catalogId: 'stellarys-rainfall', count: 1, abilities: { Water: 2, Dark: 3, Leisure: 3 }, personalities: [], family: '1001' },
        // 2: Owned pure-crop Grass + Water worker (idle in Stage 1)
        { name: 'Glameep', catalogId: 'glameep', count: 1, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
    ];
    const fac = {
        Woodland: [{ count: 24, level: 1 }],
        'Crafting Table': [{ count: 1, level: 1 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities: fac, recipes, exclude, limit: 12, season: null,
    });
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Woodland', count: 24, level: 1, lit: false, powered: false },
                { facility: 'Crafting Table', count: 1, level: 1, lit: false, powered: false },
            ],
            climate: {},
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const sites = [
        ...Array.from({ length: 24 }, (_, k) => ({
            facility: 'Woodland', crop: 'willow_wood', x: (k % 6) * 3, y: Math.floor(k / 6) * 3, w: 2, h: 2, cycle: 180, batchWeight: 20,
        })),
        { facility: 'Crafting Table', crop: 'wood_sculpture', x: 20, y: 0, w: 2, h: 2, cycle: 54, batchWeight: 260 },
    ];
    const layout = { storages: [{ x: 6, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);

    // Seed a Stage-1 dispatch where Hexxin (0) holds both Crafting Table AND Dark/Grass crops.
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    const baseDispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    // Force Hexxin onto wood_sculpture + Dark + Grass to reproduce the workshop-distracted grower state.
    const distractedDispatch = {
        ...baseDispatch,
        'Crafting Table|wood_sculpture|Production': [{ member: 0, share: 1, travel_seconds: 0 }],
        'Woodland|willow_wood|Dark': [{ member: 0, share: 1, travel_seconds: 0 }],
        'Woodland|willow_wood|Grass': [{ member: 0, share: 1, travel_seconds: 0 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: distractedDispatch } };
    const mPayload = JSON.stringify(mInput);
    const mModel = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const stage1Plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(stage1Plan.success, true, stage1Plan.error);

    const m0 = measuredDispatchWork(stage1Plan, distractedDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: stage1Plan.roster_workload,
        permanent: permanentWorkers(stage1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: stage1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    assert.ok(peaks.growerOutsideLoad > 0.10, `expected distracted grower outside load >10%, got ${peaks.growerOutsideLoad}`);
    Object.assign(stage1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: distractedDispatch,
        roster_dispatch: distractedDispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: stage1Plan,
        context: s1Context,
        input,
        userRoster,
        templates: s1Templates,
        limit: 12,
    });
    assert.ok(stage2, 'Stage 2 returns relieved plan');
    assert.ok(stage2.rate_per_second >= stage1Plan.rate_per_second - 1e-9, 'Stage 2 preserves Stage-1 income');
    assert.ok(stage2.crop_peaks.growerOutsideLoad <= 0.01,
        `expected Phase 2D to drop growerOutsideLoad near 0, got ${stage2.crop_peaks.growerOutsideLoad}`);
    assert.ok(stage2.active_owned_counts[1] > 0 && stage2.active_owned_counts[2] > 0,
        'idle pure-crop Stellarys and Glameep activated to relieve Hexxin of Dark and Grass crops');
});

test('trimSuggestedTraits drops irrelevant and non-bottleneck traits while keeping traits that affect output',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const saltRecipe = recipes.find(r => r.facility === 'Tidewhisper Sandcastle' && r.name === 'sea_salt');
    assert.ok(saltRecipe, 'finds sea_salt recipe');
    const keep = new Set(['wheat', saltRecipe.name]);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const fac = {
        Farmland: [{ count: 1, level: 1 }],
        'Tidewhisper Sandcastle': [{ count: 1, level: 1 }],
        'Heat Furnace': [{ count: 1, level: 1 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster: [], catalog, facilities: fac, recipes, exclude, limit: 10, season: null,
    });
    // Add an irrelevant trait (Tenacious) to the Heat Furnace Fire template and ensure
    // trimSuggestedTraits drops it unconditionally while keeping Judicious on Sandcastle.
    const fireTplId = Object.keys(s1Templates).map(Number).find(i => (s1Templates[i].abilities?.Fire || 0) > 0);
    assert.ok(fireTplId != null, 'finds catalog Fire template');
    s1Members[fireTplId].personalities = ['Practical', 'Tenacious'];
    s1Templates[fireTplId].personalities = ['Practical', 'Tenacious'];

    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 1, level: 1, lit: false, powered: false },
                { facility: 'Tidewhisper Sandcastle', count: 1, level: 1, lit: false, powered: false },
            ],
            climate: { 'Heat Furnace': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    assert.equal(draftPlan.success, true, draftPlan.error);

    const sites = [
        { facility: 'Farmland', crop: 'wheat', x: 0, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Tidewhisper Sandcastle', crop: saltRecipe.name, x: 4, y: 0, w: 2, h: 2, cycle: 600, batchWeight: 6 },
    ];
    const layout = { storages: [{ x: 8, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const dispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    const mPayload = JSON.stringify({ ...input, compact_dispatch: true, roster: { ...input.roster, dispatch } });
    const model = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const vals = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: vals, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(plan.success, true, plan.error);
    const m0 = measuredDispatchWork(plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES),
        routes: plan.roster_routes || [],
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: model.variable_keys, values: vals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan, context: s1Context, input, userRoster: [], templates: s1Templates, limit: 10,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    const heatStaff = stage2.staffing.find(([b]) => b === 'Heat Furnace');
    assert.ok(heatStaff, 'Heat Furnace staffed');
    assert.deepEqual(stage2.suggested_templates[heatStaff[1]]?.personalities, [],
        'all irrelevant traits dropped from Heat Furnace suggested worker');
    const sandcastle = stage2.coin_items.find(s => s.status === 'producing' && s.facility === 'Tidewhisper Sandcastle');
    assert.ok(sandcastle && stage2.suggested_templates[sandcastle.crew]?.personalities.includes('Judicious'),
        'required Judicious trait kept on Tidewhisper Sandcastle');
});

test('trimSuggestedTraits drops a non-bottleneck workshop trait on a supply-limited dispatched processor',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const stoveRecipe = recipes.find(r => r.facility === 'Blazing Stove' && r.name === 'creamy_potato_soup');
    assert.ok(stoveRecipe, 'finds creamy_potato_soup Blazing Stove recipe');
    const keep = new Set(['potato', 'fresh_water', stoveRecipe.name]);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const fac = {
        Farmland: [{ count: 1, level: 2 }],
        Well: [{ count: 1, level: 2 }],
        'Blazing Stove': [{ count: 1, level: 1 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster: [], catalog, facilities: fac, recipes, exclude, limit: 10, season: null,
    });
    const nimbleFireId = Object.keys(s1Templates).map(Number).find(i =>
        (s1Templates[i].abilities?.Fire || 0) >= 3 && s1Templates[i].personalities.includes('Nimble'));
    assert.ok(nimbleFireId != null, 'finds Nimble Fire template');

    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 1, level: 2, lit: false, powered: false },
                { facility: 'Well', count: 1, level: 2, lit: false, powered: false },
                { facility: 'Blazing Stove', count: 1, level: 1, lit: false, powered: false },
            ],
            climate: {},
            generators: 0,
        },
        aniimo: 'roster',
        priorities: [stoveRecipe.name, 'coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const sites = [
        { facility: 'Farmland', crop: 'potato', x: 0, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Well', crop: 'fresh_water', x: 0, y: 4, w: 2, h: 2, cycle: 60, batchWeight: 20 },
        { facility: 'Blazing Stove', crop: stoveRecipe.name, x: 4, y: 0, w: 2, h: 2, cycle: 60, batchWeight: 20 },
    ];
    const layout = { storages: [{ x: 8, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    const baseDispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    // Force Blazing Stove onto the Nimble Fire template so Stage 1 starts with [Nimble] active.
    const dispatch = {
        ...baseDispatch,
        [`Blazing Stove|${stoveRecipe.name}|Production`]: [{ member: nimbleFireId, share: 1, travel_seconds: 0 }],
    };
    const mPayload = JSON.stringify({ ...input, compact_dispatch: true, roster: { ...input.roster, dispatch } });
    const model = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const vals = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: vals, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(plan.success, true, plan.error);
    const stoveBusy = plan.roster_workload[nimbleFireId] || 0;
    assert.ok(stoveBusy > 0 && stoveBusy < 0.7, `expected supply-limited Blazing Stove load < 70%, got ${stoveBusy}`);

    const m0 = measuredDispatchWork(plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES),
        routes: plan.roster_routes || [],
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: model.variable_keys, values: vals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan, context: s1Context, input, userRoster: [], templates: s1Templates, limit: 10,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.ok(stage2.rate_per_second >= plan.rate_per_second - 1e-9, 'Stage 2 preserves income');
    const stoveAssigned = stage2.reactive_dispatch[`Blazing Stove|${stoveRecipe.name}|Production`];
    assert.ok(stoveAssigned?.length > 0, 'Blazing Stove still dispatched');
    for (const entry of stoveAssigned) {
        assert.deepEqual(stage2.suggested_templates[entry.member]?.personalities, [],
            'non-bottleneck Nimble trait dropped from supply-limited Blazing Stove worker');
    }
});

test('Stage 2 substitutes owned mobile worker for copy 2 of a 2-copy Mine template once transferred routes are cleared',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['shell', 'potato']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const userRoster = [
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 2, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
    ];
    const fac = {
        Mine: [{ count: 1, level: 3 }],
        Farmland: [{ count: 2, level: 2 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities: fac, recipes, exclude, limit: 10, season: null,
    });
    const bailiteTplId = Object.keys(s1Templates).map(Number).find(i =>
        (s1Templates[i].abilities?.Earth || 0) >= 3 && (s1Templates[i].abilities?.Hauling || 0) >= 3
        && s1Templates[i].personalities.includes('Playful'));
    assert.ok(bailiteTplId != null, 'finds Playful Earth+Hauling Bailite template');

    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Mine', count: 1, level: 3, lit: false, powered: false },
                { facility: 'Farmland', count: 2, level: 2, lit: false, powered: false },
            ],
            climate: {},
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const sites = [
        { facility: 'Mine', crop: 'shell', x: 0, y: 0, w: 3, h: 3, cycle: 60, batchWeight: 20 },
        { facility: 'Farmland', crop: 'potato', x: 10, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
        { facility: 'Farmland', crop: 'potato', x: 14, y: 0, w: 2, h: 2, cycle: 180, batchWeight: 20 },
    ];
    const layout = { storages: [{ x: 6, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    const baseDispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    // Force Bailite template onto Mine (Shell) WITH walking spillover + Farmland Earth + Hauling
    // so Stage 1 deploys 2 copies of Bailite (Copy 1 full-time Mine + Copy 2 mobile/crop overflow).
    const dispatch = {
        ...baseDispatch,
        'Mine|shell|Production': [{ member: bailiteTplId, share: 1, travel_seconds: 0.5 }],
        'Farmland|potato|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
        'Mine|shell|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
        'Farmland|potato|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
    };
    const mPayload = JSON.stringify({ ...input, compact_dispatch: true, roster: { ...input.roster, dispatch } });
    const model = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const vals = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: vals, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(plan.success, true, plan.error);
    assert.ok((plan.roster_workload[bailiteTplId] || 0) > 1.0,
        `expected 2-copy Bailite workload > 1.0, got ${plan.roster_workload[bailiteTplId]}`);

    const m0 = measuredDispatchWork(plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES),
        routes: plan.roster_routes || [],
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: model.variable_keys, values: vals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 10,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.ok(stage2.rate_per_second >= plan.rate_per_second - 1e-9, 'Stage 2 preserves Mine (Shell) income');
    assert.ok(stage2.active_owned_counts[0] >= 1, 'owned Shrubclaw replaces Bailite Copy 2');
    const mineAssigned = stage2.reactive_dispatch['Mine|shell|Production'];
    assert.equal(mineAssigned?.[0]?.member, bailiteTplId, 'Playful Bailite Copy 1 stays dedicated on Mine (Shell)');
    assert.equal(mineAssigned?.[0]?.travel_seconds, 0, 'dedicated Bailite Copy 1 has zero walking after Copy 2 swap');
    assert.ok((stage2.roster_workload[bailiteTplId] || 0) <= 1.0 + 1e-6,
        `Bailite shrinks from 2 copies to 1 focused copy, got workload ${stage2.roster_workload[bailiteTplId]}`);
});

test('Stage 2 batch-swaps both mobile+crop-support copies of 3-copy Bailite onto owned Shrubclaw even when completion is above 21 s',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const userRoster = [
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 3, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Bailite', catalogId: 'bailite', count: 1, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
    ];
    const keep = new Set(['shell', 'potato']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const facilities = {
        Mine: [{ count: 1, level: 3 }],
        Farmland: [{ count: 2, level: 2 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities, recipes, exclude, limit: 12, season: null,
    });
    const bailiteTplId = Object.keys(s1Templates).map(Number).find(i =>
        (s1Templates[i].abilities?.Earth || 0) >= 3 && (s1Templates[i].abilities?.Hauling || 0) >= 3
        && s1Templates[i].personalities.includes('Playful'));
    assert.ok(bailiteTplId != null, 'finds Playful Earth+Hauling Bailite template');
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        fixed_homeland: {
            groups: [
                { facility: 'Mine', count: 1, level: 3, lit: false, powered: false },
                { facility: 'Farmland', count: 2, level: 2, lit: false, powered: false },
            ],
            climate: {},
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const sites = [
        { facility: 'Mine', crop: 'shell', x: 0, y: 0, w: 2, h: 2, cycle: 1250, load: 1, batchWeight: 2.88 },
        { facility: 'Farmland', crop: 'potato', x: 20, y: 0, w: 2, h: 2, cycle: 180, load: 1, batchWeight: 20 },
        { facility: 'Farmland', crop: 'potato', x: 24, y: 0, w: 2, h: 2, cycle: 180, load: 1, batchWeight: 20 },
    ];
    const layout = { storages: [{ x: 10, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const draftPayload = JSON.stringify(input);
    const draftModel = JSON.parse(pkg.exact_problem(draftPayload, '{}'));
    const draftSol = highs.solve(draftModel.lp);
    assert.equal(draftSol.Status, 'Optimal');
    const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
    const draftPlan = JSON.parse(pkg.exact_plan(draftPayload, '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
    const baseDispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers,
        busy: draftPlan.roster_workload,
        permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
        routes: draftPlan.roster_routes,
    });
    const dispatch = {
        ...baseDispatch,
        'Mine|shell|Production': [{ member: bailiteTplId, share: 1, travel_seconds: 0 }],
        'Farmland|potato|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
        'Mine|shell|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
        'Farmland|potato|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 2 }],
    };
    const mPayload = JSON.stringify({ ...input, compact_dispatch: true, roster: { ...input.roster, dispatch } });
    const model = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const vals = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: vals, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(plan.success, true, plan.error);

    const m0 = measuredDispatchWork(plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES),
        routes: plan.roster_routes || [],
    };
    const rawPeaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    // Simulate a 3-copy Bailite deployment (Copy 1 Mine [P], Copy 2 Hauling+Reclaiming, Copy 3 Crop support)
    // where baseline completion is slightly above the 21 s target.
    const counts3 = rawPeaks.counts.slice();
    counts3[bailiteTplId] = 3;
    const peaks = { ...rawPeaks, counts: counts3, completion: 22.8, targetSeconds: 21, targetMet: false };
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        comparison_seed: { keys: model.variable_keys, values: vals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 12,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.ok(stage2.rate_per_second >= plan.rate_per_second - 1e-9, 'preserves Mine (Shell) [P] income');
    assert.ok(stage2.active_owned_counts[0] >= 1, 'owned Shrubclaw replaces non-dedicated Bailite copies');
    assert.equal(stage2.active_owned_counts[1], 0, 'versatile Shrubclaw preferred over narrower owned Bailite');
    assert.equal(stage2.crop_peaks.counts[bailiteTplId], 1, 'Suggested Bailite [P] shrinks from 3 copies to 1 dedicated Mine copy');
});

test('buildPrismanaSearchRoster excludes Legendary Aniimo (Irisalis, Somniwing) from default suggestions while preserving owned copies',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));

    const facilities = {
        Farmland: [{ count: 4, level: 3 }],
        'Nimbus Bed': [{ count: 1, level: 3 }],
        'Floral Windmill': [{ count: 1, level: 3 }],
    };

    // Without owning any Legendary: templates must NEVER suggest Irisalis or Somniwing,
    // picking regular Irisal (1021), Gracewing (1023), and regular Grass instead.
    const plain = buildPrismanaSearchRoster({
        userRoster: [
            { name: 'Irisal', catalogId: 'irisal', count: 1, abilities: { Grass: 3, Leisure: 3 }, personalities: [], family: '1021' },
        ],
        catalog, facilities, recipes, exclude: [], limit: 20, season: null,
    });
    const tplList = Object.values(plain.templates);
    assert.ok(!tplList.some(t => t.catalogId === 'irisalis' || t.catalogId === 'somniwing'),
        `unexpected Legendary template: ${tplList.map(t => t.catalogId).join(', ')}`);
    assert.equal(tplList.find(t => t.family === '1021')?.catalogId, 'irisal', 'family 1021 picks regular Irisal');
    assert.equal(tplList.find(t => t.family === '1023')?.catalogId, 'gracewing', 'family 1023 picks regular Gracewing');

    // When the player already owns Irisalis or Somniwing, Stage 1 keeps their real counts active.
    const owned = buildPrismanaSearchRoster({
        userRoster: [
            { name: 'Irisalis', catalogId: 'irisalis', count: 1, abilities: { Grass: 4, Leisure: 4 }, personalities: [], family: '1021' },
            { name: 'Somniwing', catalogId: 'somniwing', count: 1, abilities: { Grass: 4, Wind: 3, Leisure: 4 }, personalities: [], family: '1023' },
            { name: 'Irisal', catalogId: 'irisal', count: 1, abilities: { Grass: 3, Leisure: 3 }, personalities: [], family: '1021' },
        ],
        catalog, facilities, recipes, exclude: [], limit: 20, season: null,
    });
    assert.equal(owned.members[0].count, 1, 'owned Legendary Irisalis keeps its count in Stage 1');
    assert.equal(owned.members[1].count, 1, 'owned Legendary Somniwing keeps its count in Stage 1');
    assert.equal(owned.members[2].count, 0, 'owned regular Irisal still zeroed in Stage 1');
});

test('Stage 2 substitutes owned climate/generator Aniimo even when Stage 1 has active assumed_aniimo pools beyond members.length',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));

    // Stage 1 templates intentionally omit Ice so Rust's assumed_aniimo pool (> members.length)
    // staffs Cooling Unit, while templates staff Heat Furnace and Crackle Generator.
    // Owned Sparki (Fire 2) and Blazen (Lightning 3) must still substitute cleanly!
    const userRoster = [
        { name: 'Sparki (Forest Form)', catalogId: 'sparki-forest', count: 1, abilities: { Fire: 2 }, personalities: [], family: null },
        { name: 'Blazen', catalogId: 'blazen', count: 1, abilities: { Lightning: 3, Artisanship: 3 }, personalities: [], family: null },
    ];
    const stage1Members = [
        { count: 0, abilities: { Fire: 2 }, personalities: [], family: null },
        { count: 0, abilities: { Lightning: 3, Artisanship: 3 }, personalities: [], family: null },
        { count: 2, abilities: { Fire: 3 }, personalities: [], family: null, suggested: true },
        { count: 2, abilities: { Lightning: 3 }, personalities: [], family: null, suggested: true },
    ];
    const templates = {
        2: { catalogId: 'flamerion', name: 'Flamerion', abilities: { Fire: 3 }, personalities: [], family: null, count: 2, assumed: true, catalogTemplate: true },
        3: { catalogId: 'besauce', name: 'Besauce', abilities: { Lightning: 3 }, personalities: [], family: null, count: 2, assumed: true, catalogTemplate: true },
    };
    const keep = new Set(['agave', 'pearl']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        e_mode_rv: 17,
        facilities: {
            Farmland: [{ count: 1, level: 3 }],
            'Tidewhisper Sandcastle': [{ count: 1, level: 3 }],
            'Heat Furnace': [{ count: 1, level: 1 }],
            'Crackle Generator': [{ count: 1, level: 1 }],
        },
        exclude,
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: stage1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            limit: 10,
        },
    };
    const mPayload = JSON.stringify({ ...input, compact_dispatch: true });
    const model = JSON.parse(pkg.exact_problem(mPayload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const vals = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(mPayload, '{}', JSON.stringify({ values: vals, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(plan.success, true, plan.error);
    assert.ok((plan.assumed_aniimo || []).some(([id]) => (plan.roster_workload?.[id] || 0) > 0), 'precondition: Stage 1 uses an assumed_aniimo pool beyond members.length');
    assert.ok((plan.staffing || []).some(([b, m, c]) => b === 'Heat Furnace' && m === 2 && c > 0), 'precondition: Stage 1 staffs Heat Furnace with Flamerion template');

    const layout = {
        storages: [{ x: 0, y: 0, w: 2, h: 2 }],
        pieces: [{ members: [{ facility: 'Farmland', crop: 'agave', x: 4, y: 0, w: 2, h: 2, cycle: 180, weight: 30, batchWeight: 30 }] }],
    };
    const ctxMembers = stage1Members.map((m, i) => templates[i] ? { ...templates[i] } : { ...m, assumed: false });
    for (const [id, ab, lv, cnt, fam] of plan.assumed_aniimo || []) {
        ctxMembers[id] = { abilities: { [ab]: lv }, count: cnt, assumed: true, family: fam };
    }
    const dispatch = buildReactiveDispatch({
        layout, recipes, members: ctxMembers, busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES), routes: plan.roster_routes || [],
    });
    const m0 = measuredDispatchWork(plan, dispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers, busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES), routes: plan.roster_routes || [],
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: model.variable_keys, values: vals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: dispatch,
        roster_dispatch: dispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan, context: s1Context, input, userRoster, templates, limit: 10,
    });
    assert.ok(stage2, 'Stage 2 succeeds despite active assumed_aniimo pool');
    assert.equal(stage2.active_owned_counts[0], 1, 'owned Sparki replaces suggested Flamerion on Heat Furnace');
    assert.ok(stage2.upper_bound >= stage2.rate_per_second - 1e-7, 'preserves valid upper_bound after Stage 2');
});

test('Stage 2 accounts for open processor pickup (Jukebox Dryer) by newly active Dark 3 workers and prefers clean Water workers when available',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['agave', 'agave_fiber']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const runScenario = userRoster => {
        const fac = {
            Farmland: [{ count: 6, level: 8 }],
            'Jukebox Dryer': [{ count: 1, level: 8 }],
            'Heat Furnace': [{ count: 1, level: 1 }],
        };
        const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
            userRoster, catalog, facilities: fac, recipes, exclude, limit: 12, season: null,
        });
        const input = {
            currency: 'coins',
            always_running: true,
            always_running_recipes: [...keep],
            restrict_to_checked_recipes: true,
            exclude,
            facilities: fac,
            aniimo: 'roster',
            priorities: ['coins'],
            roster: {
                members: s1Members,
                environment: ENVIRONMENT_BUILDING_ABILITY,
                residents: [...RESIDENT_FACILITIES],
                personalities: PERSONALITIES,
                dispatch: {},
                movement_seconds: 0,
                limit: 12,
            },
        };
        const sites = [
            ...Array.from({ length: 6 }, (_, k) => ({
                facility: 'Farmland', crop: 'agave', x: (k % 3) * 3, y: Math.floor(k / 3) * 3, w: 2, h: 2, cycle: 1800, batchWeight: 2,
            })),
            { facility: 'Jukebox Dryer', crop: 'agave_fiber', x: 16, y: 0, w: 2, h: 2, cycle: 27, batchWeight: 12 },
        ];
        const layout = { storages: [{ x: 10, y: 0, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
        const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);

        const draftModel = JSON.parse(pkg.exact_problem(JSON.stringify(input), '{}'));
        const draftSol = highs.solve(draftModel.lp);
        assert.equal(draftSol.Status, 'Optimal');
        const draftVals = draftModel.variable_keys.map((_, v) => draftSol.Columns['x' + v]?.Primal ?? 0);
        const draftPlan = JSON.parse(pkg.exact_plan(JSON.stringify(input), '{}', JSON.stringify({ values: draftVals, proven: true, bound: draftSol.ObjectiveValue, verify_only: true })));
        const baseDispatch = buildReactiveDispatch({
            layout, recipes, members: ctxMembers,
            busy: draftPlan.roster_workload,
            permanent: permanentWorkers(draftPlan, ctxMembers, RESIDENT_FACILITIES),
            routes: draftPlan.roster_routes,
        });
        const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
        const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
        const mSol = highs.solve(mModel.lp);
        assert.equal(mSol.Status, 'Optimal');
        const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
        const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
        assert.equal(s1Plan.success, true, s1Plan.error);

        const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
        const s1Context = {
            layout, recipes, members: ctxMembers,
            busy: s1Plan.roster_workload,
            permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
            routes: s1Plan.roster_routes,
        };
        const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
        Object.assign(s1Plan, {
            continuous_production_checked: true,
            continuous_checked_recipes: [...keep],
            active_continuous_recipes: [...keep],
            comparison_seed: { keys: mModel.variable_keys, values: mVals },
            comparison_goals: { floors: [], currency: 'coins' },
            crop_peaks: peaks,
            reactive_dispatch: baseDispatch,
            roster_dispatch: baseDispatch,
            delivery_assignments: m0.delivery,
        });
        return substituteOwnedNonPrismanas(pkg, highs, {
            plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 10,
        });
    };

    // Case 1: Only Stellarys (Rainfall Form) (Water 2, Dark 3) is owned for Watering.
    // Once activated on Farmland, Jukebox Dryer (Agave Fiber) MUST honestly include its pickup share.
    const onlyRainfall = runScenario([
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Stellarys (Rainfall Form)', catalogId: 'stellarys-rainfall', count: 1, abilities: { Water: 2, Dark: 3, Leisure: 3 }, personalities: [], family: '1001' },
    ]);
    assert.ok(onlyRainfall, 'Stage 2 succeeds with Stellarys (Rainfall Form)');
    assert.equal(onlyRainfall.active_owned_counts[1], 1, 'Stellarys (Rainfall Form) replaces Water template when no cleaner Water worker is owned');
    const dryer = onlyRainfall.roster_dispatch['Jukebox Dryer|agave_fiber|Production'] || [];
    assert.ok(dryer.some(e => e.member === 1 && e.share > 0.05),
        `active Stellarys (Rainfall Form) must share Jukebox Dryer pickup, got ${JSON.stringify(dryer)}`);

    // Case 2: Both Sherro (Water 3, no Dark) and Stellarys (Rainfall Form) (Water 2, Dark 3) are owned.
    // Stage 2 should pick clean Sherro over Stellarys (Rainfall Form) to avoid Dark 3 stealing Jukebox Dryer.
    const withSherro = runScenario([
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Stellarys (Rainfall Form)', catalogId: 'stellarys-rainfall', count: 1, abilities: { Water: 2, Dark: 3, Leisure: 3 }, personalities: [], family: '1001' },
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1019' },
    ]);
    assert.ok(withSherro, 'Stage 2 succeeds with Sherro available');
    assert.equal(withSherro.active_owned_counts[2], 1, 'clean Sherro (Water 3, no Dark) is chosen for Watering');
    assert.equal(withSherro.active_owned_counts[1], 0, 'Stellarys (Rainfall Form) stays unassigned instead of polluting Dark 4 Jukebox Dryer');

    // Case 3: A Dark 2 worker (Piopiota Nighttime Form: Water 3, Dark 2) ALSO picks up
    // Dark 3 Jukebox Dryer batches (at 75% below-level efficiency); Stage 2 must account
    // for its pickup share when it is the only Water worker, and prefer clean Sherro when available.
    const onlyDark2 = runScenario([
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Piopiota (Nighttime Form)', catalogId: 'piopiota-nighttime', count: 1, abilities: { Water: 3, Dark: 2, Leisure: 3 }, personalities: [], family: null },
    ]);
    assert.ok(onlyDark2, 'Stage 2 succeeds with Dark 2 Piopiota');
    assert.equal(onlyDark2.active_owned_counts[1], 1, 'Piopiota replaces Water template when no cleaner Water worker is owned');
    const dryerDark2 = onlyDark2.roster_dispatch['Jukebox Dryer|agave_fiber|Production'] || [];
    assert.ok(dryerDark2.some(e => e.member === 1 && e.share > 0.05),
        `active Dark 2 Piopiota must share Dark 3 Jukebox Dryer pickup, got ${JSON.stringify(dryerDark2)}`);

    const dark2WithSherro = runScenario([
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Piopiota (Nighttime Form)', catalogId: 'piopiota-nighttime', count: 1, abilities: { Water: 3, Dark: 2, Leisure: 3 }, personalities: [], family: null },
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1019' },
    ]);
    assert.ok(dark2WithSherro, 'Stage 2 succeeds with Dark 2 Piopiota and clean Sherro');
    assert.equal(dark2WithSherro.active_owned_counts[2], 1, 'clean Sherro is chosen over Dark 2 Piopiota for Watering');
    assert.equal(dark2WithSherro.active_owned_counts[1], 0, 'Dark 2 Piopiota stays unassigned instead of slowing Dark 4 Jukebox Dryer');
});

test('Stage 2 substitutes identical-speed owned Bailite even when another workshop grower pushes p95 above target',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule();
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));

    const userRoster = [
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Bailite', catalogId: 'bailite', count: 1, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Glameep', catalogId: 'glameep', count: 1, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
    ];
    const keep = new Set(['premium_wheat', 'quick_strawberry', 'wood_sculpture']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));
    const facilities = {
        Farmland: [{ count: 10, level: 7 }],
        'Crafting Table': [{ count: 1, level: 6 }],
    };
    const { members: s1Members, templates: s1Templates } = buildPrismanaSearchRoster({
        userRoster, catalog, facilities, recipes, exclude, limit: 12, season: null,
    });
    const bailiteTplId = Number(Object.keys(s1Templates).find(k => s1Templates[k].catalogId === 'bailite'));
    const glameepTplId = Number(Object.keys(s1Templates).find(k => s1Templates[k].catalogId === 'glameep'));
    assert.ok(Number.isInteger(bailiteTplId) && Number.isInteger(glameepTplId), 'builds Bailite and Glameep templates');

    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        modules: { ecological_module: 7, kitchen_module: 6, resource_detector: 7, crafting_module: 5 },
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 6, level: 7, environment: 'Cool', lit: false, powered: false },
                { facility: 'Farmland', count: 4, level: 7, environment: null, lit: false, powered: false },
                { facility: 'Crafting Table', count: 1, level: 6, lit: false, powered: false },
            ],
            climate: {},
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            environment: ENVIRONMENT_BUILDING_ABILITY,
            residents: [...RESIDENT_FACILITIES],
            personalities: PERSONALITIES,
            dispatch: {},
            movement_seconds: 0,
        },
    };
    const sites = [
        ...Array.from({ length: 6 }, (_, i) => ({ facility: 'Farmland', crop: 'quick_strawberry', x: i * 4, y: 0, w: 2, h: 2, cycle: 1800, batchWeight: 2, weight: 6 })),
        ...Array.from({ length: 4 }, (_, i) => ({ facility: 'Farmland', crop: 'premium_wheat', x: 30 + i * 4, y: 20, w: 2, h: 2, cycle: 1800, batchWeight: 2, weight: 6 })),
        { facility: 'Crafting Table', crop: 'wood_sculpture', x: 14, y: 12, w: 3, h: 3, cycle: 60, batchWeight: 60, weight: 60 },
    ];
    const layout = { storages: [{ x: 18, y: 10, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const baseDispatch = {
        'Farmland|quick_strawberry|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Grass': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Water': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|premium_wheat|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 5 }],
        'Farmland|premium_wheat|Grass': [{ member: glameepTplId, share: 1, travel_seconds: 5 }],
        'Farmland|premium_wheat|Water': [{ member: glameepTplId, share: 1, travel_seconds: 5 }],
        'Farmland|premium_wheat|Dark': [{ member: 0, share: 1, travel_seconds: 6 }],
        'Crafting Table|wood_sculpture|Production': [{ member: 0, share: 1, travel_seconds: 0 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });
    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 12,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.equal(stage2.active_owned_counts[1], 1, 'owned Bailite replaces Suggested Bailite template');
    assert.equal(stage2.active_owned_counts[2], 1, 'owned Glameep replaces Suggested Glameep template');
    assert.equal(stage2.suggested_templates?.[bailiteTplId]?.count ?? 0, 0, 'Suggested Bailite template retired');
});

test('Stage 2 substitutes exact-clone owned Bailite even when template carries unused Mine trait and prior swaps tighten crop peaks',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const facilities = {
        'Farmland': [{ count: 8, level: 7 }],
        'Mine': [{ count: 1, level: 7 }],
        'Cooling Unit': [{ count: 1, level: 1 }],
    };
    const keep = new Set(['quick_strawberry', 'silver_ore']);
    const exclude = recipes.filter(r => !keep.has(r.name)).map(r => r.name);
    const userRoster = [
        { name: 'Waleetle (Prismana Form)', catalogId: 'waleetle-prismana', count: 1, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { name: 'Prawnch', catalogId: 'prawnch', count: 1, abilities: { Ice: 3, Artisanship: 3 }, personalities: [], family: null },
        { name: 'Bailite', catalogId: 'bailite', count: 1, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Glameep', catalogId: 'glameep', count: 1, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
    ];
    const bailiteTplId = 4;
    const glameepTplId = 5;
    const iceTplId = 6;
    const s1Members = [
        { count: 1, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { count: 0, abilities: { Ice: 3, Artisanship: 3 }, personalities: [], family: null },
        { count: 0, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { count: 0, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
        // Suggested Bailite carries 'Playful' (Mine trait), unused on Farmland/Hauling!
        { count: 4, abilities: { Earth: 3, Hauling: 3 }, personalities: ['Playful'], family: null, suggested: true },
        { count: 4, abilities: { Grass: 3, Water: 3 }, personalities: [], family: null, suggested: true },
        { count: 2, abilities: { Ice: 3 }, personalities: [], family: null, suggested: true },
    ];
    const s1Templates = {
        [bailiteTplId]: { catalogId: 'bailite', name: 'Bailite', abilities: { Earth: 3, Hauling: 3 }, personalities: ['Playful'], family: null, count: 4, assumed: true, catalogTemplate: true },
        [glameepTplId]: { catalogId: 'glameep', name: 'Glameep', abilities: { Grass: 3, Water: 3 }, personalities: [], family: null, count: 4, assumed: true, catalogTemplate: true },
        [iceTplId]: { catalogId: 'geoclaw', name: 'Geoclaw', abilities: { Ice: 3 }, personalities: [], family: null, count: 2, assumed: true, catalogTemplate: true },
    };
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities,
        exclude,
        modules: { ecological_module: 7, kitchen_module: 6, resource_detector: 7, crafting_module: 5 },
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 8, level: 7, environment: 'Cool', lit: false, powered: false },
                { facility: 'Mine', count: 1, level: 7, environment: null, lit: false, powered: false },
            ],
            climate: { 'Cooling Unit': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            dispatch: {},
        },
    };
    const sites = [
        ...Array.from({ length: 8 }, (_, i) => ({ facility: 'Farmland', crop: 'quick_strawberry', x: i * 4, y: 0, w: 2, h: 2, cycle: 1800, batchWeight: 2, weight: 6 })),
        { facility: 'Mine', crop: 'silver_ore', crew: 0, x: 10, y: 12, w: 3, h: 3, cycle: 1500, batchWeight: 2.4, weight: 2.4, load: 1 },
    ];
    const layout = { storages: [{ x: 14, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const baseDispatch = {
        'Farmland|quick_strawberry|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Grass': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Water': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Mine|silver_ore|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    // Simulate prior swaps tightening basePeaks right at the jitter boundary so only
    // exactCloneSwap recognition lets identical owned Bailite replace Suggested Bailite.
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: { ...peaks, completion: Math.max(0, peaks.completion - 0.8), p95: Math.max(0, (peaks.p95 ?? 0) - 3) },
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });
    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 12,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.equal(stage2.active_owned_counts[1], 1, 'owned Prawnch replaces Suggested Cooling Unit worker');
    assert.equal(stage2.active_owned_counts[2], 1, 'exact-clone owned Bailite replaces Suggested Bailite despite unused Mine trait and tight peak baseline');
    assert.equal(stage2.suggested_templates?.[bailiteTplId]?.count ?? 0, 0, 'Suggested Bailite template retired to 0');
    assert.equal(stage2.suggested_templates?.[iceTplId]?.count ?? 0, 0, 'Suggested Cooling Unit template retired to 0');

    // Verify post-compact dispatch consistency (matches app.js layout check):
    const finalMembers = s1Members.map((m, i) => i < userRoster.length
        ? { ...userRoster[i], count: stage2.active_owned_counts[i] ?? 0, assumed: false }
        : { ...stage2.suggested_templates[i], assumed: true, catalogTemplate: true });
    const finalPerm = permanentWorkers(stage2, finalMembers, RESIDENT_FACILITIES);
    const projected = buildReactiveDispatch({
        layout, recipes, members: finalMembers, permanent: finalPerm,
        busy: stage2.roster_workload, routes: stage2.roster_routes, previous: stage2.roster_dispatch,
    });
    const charged = measuredDispatchWork(stage2, projected, recipes);
    const delivMap = new Map(charged.delivery);
    for (const [id, delta] of charged.walking) {
        if (delta <= 1e-7) continue;
        const cap = finalMembers[id]?.count ?? 0;
        assert.ok((stage2.roster_workload[id] || 0) + delta + (delivMap.get(id) || 0) <= cap + 1e-6,
            `worker ${id} must stay within capacity after Stage-2 substitution`);
    }
});

test('Stage 2 mobile swaps succeed when layout contains a facility whose Hauling key was undispatched in Stage 1 and recipes omit raw_materials',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    // Mirror app.js recipeIndex shape (ingredients present, raw_materials omitted).
    const allItems = JSON.parse(pkg.get_all_items());
    const recipes = allItems.map(r => ({
        name: r.name, facility: r.facility, facility_level: r.facility_level,
        workload: r.workload, family: r.family, aniimo: r.aniimo, season: r.season,
        environment: r.environment || null, jobs: r.jobs || [],
        ingredients: r.raw_materials || [], yieldAmount: r.yield_amount || 1,
        byproduct: r.byproduct_item || null, byproductAmount: r.byproduct?.[1] || 0,
    }));
    const keep = new Set(['quick_strawberry', 'silver_ore', 'bright_silver_powder', 'quick_aromathyst']);
    const exclude = allItems.filter(r => !keep.has(r.name)).map(r => r.name);
    const facilities = {
        Farmland: [{ count: 6, level: 7 }],
        Mine: [{ count: 1, level: 7 }],
        'Carousel Mill': [{ count: 1, level: 7 }],
        'Dewy House': [{ count: 1, level: 3 }],
        'Cooling Unit': [{ count: 1, level: 1 }],
    };
    const userRoster = [
        { name: 'Waleetle (Prismana Form)', catalogId: 'waleetle-prismana', count: 1, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { name: 'Fenmane (Prismana Form)', catalogId: 'fenmane-prismana', count: 1, abilities: { Lightning: 4, Light: 3, Hauling: 3, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Bailite', catalogId: 'bailite', count: 1, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Prawnch', catalogId: 'prawnch', count: 1, abilities: { Ice: 3, Artisanship: 3 }, personalities: [], family: null },
    ];
    const bailiteTplId = 4;
    const glameepTplId = 5;
    const fragTplId = 6;
    const iceTplId = 7;
    const s1Members = [
        { count: 1, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { count: 1, abilities: { Lightning: 4, Light: 3, Hauling: 3, Artisanship: 4 }, personalities: [], family: null },
        { count: 0, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { count: 0, abilities: { Ice: 3, Artisanship: 3 }, personalities: [], family: null },
        { count: 4, abilities: { Earth: 3, Hauling: 3 }, personalities: ['Playful'], family: null, suggested: true },
        { count: 4, abilities: { Grass: 3, Water: 3 }, personalities: [], family: null, suggested: true },
        { count: 2, abilities: { Dark: 3, Leisure: 3, Perfumery: 3 }, personalities: ['Instinctive'], family: '1035', suggested: true },
        { count: 2, abilities: { Ice: 3 }, personalities: [], family: null, suggested: true },
    ];
    const s1Templates = {
        [bailiteTplId]: { catalogId: 'bailite', name: 'Bailite', abilities: { Earth: 3, Hauling: 3 }, personalities: ['Playful'], family: null, count: 4, assumed: true, catalogTemplate: true },
        [glameepTplId]: { catalogId: 'glameep', name: 'Glameep', abilities: { Grass: 3, Water: 3 }, personalities: [], family: null, count: 4, assumed: true, catalogTemplate: true },
        [fragTplId]: { catalogId: 'fragrancier', name: 'Fragrancier', abilities: { Dark: 3, Leisure: 3, Perfumery: 3 }, personalities: ['Instinctive'], family: '1035', count: 2, assumed: true, catalogTemplate: true },
        [iceTplId]: { catalogId: 'geoclaw', name: 'Geoclaw', abilities: { Ice: 3 }, personalities: [], family: null, count: 2, assumed: true, catalogTemplate: true },
    };
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities,
        exclude,
        modules: { ecological_module: 7, kitchen_module: 6, resource_detector: 7, crafting_module: 5 },
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 6, level: 7, environment: 'Cool', lit: false, powered: false },
                { facility: 'Mine', count: 1, level: 7, environment: null, lit: false, powered: false },
                { facility: 'Carousel Mill', count: 1, level: 7, environment: null, lit: false, powered: false },
                { facility: 'Dewy House', count: 1, level: 3, environment: null, lit: false, powered: false },
            ],
            climate: { 'Cooling Unit': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 6.5,
            dispatch: {},
        },
    };
    const sites = [
        ...Array.from({ length: 6 }, (_, i) => ({ facility: 'Farmland', crop: 'quick_strawberry', x: i * 4, y: 0, w: 2, h: 2, cycle: 1800, batchWeight: 2, weight: 6 })),
        { facility: 'Mine', crop: 'silver_ore', crew: 0, x: 10, y: 12, w: 3, h: 3, cycle: 1500, batchWeight: 2.4, weight: 2.4, load: 1 },
        { facility: 'Carousel Mill', crop: 'bright_silver_powder', x: 16, y: 12, w: 3, h: 3, cycle: 30, batchWeight: 10, weight: 10 },
        { facility: 'Dewy House', crop: 'quick_aromathyst', crew: fragTplId, x: 22, y: 12, w: 3, h: 3, cycle: 1500, batchWeight: 2.4, weight: 2.4, load: 1 },
    ];
    const layout = { storages: [{ x: 14, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    // Intentionally omit `Dewy House|quick_aromathyst|Hauling` from Stage-1 dispatch
    // (reproducing a newly placed facility on the final layout pass).
    const baseDispatch = {
        'Farmland|quick_strawberry|Earth': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Grass': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Water': [{ member: glameepTplId, share: 1, travel_seconds: 4 }],
        'Farmland|quick_strawberry|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Mine|silver_ore|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
        'Carousel Mill|bright_silver_powder|Production': [{ member: 1, share: 1, travel_seconds: 4 }],
        'Carousel Mill|bright_silver_powder|Hauling': [{ member: bailiteTplId, share: 1, travel_seconds: 4 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({ values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });
    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 12,
    });
    assert.ok(s1Plan.coin_items.some(s => s.facility === 'Dewy House' && s.status === 'producing'),
        'Dewy House is producing in Stage 1 without a dispatched Hauling key');
    assert.ok(stage2, 'Stage 2 succeeds despite undispatched Dewy House hauling');
    assert.equal(stage2.active_owned_counts[2], 1, 'owned Bailite substitutes Suggested Bailite');
    assert.equal(stage2.active_owned_counts[3], 1, 'owned Prawnch substitutes Suggested Cooling Unit worker');
    assert.equal(stage2.suggested_templates?.[bailiteTplId]?.count ?? 0, 0, 'Suggested Bailite retired');
    assert.equal(stage2.suggested_templates?.[iceTplId]?.count ?? 0, 0, 'Suggested Cooling Unit template retired');
    assert.ok(!stage2.roster_dispatch['Dewy House|quick_aromathyst|Hauling'], 'undispatched Hauling key stays undispatched in Stage-2 dispatch');
});

test('compactMeasuredTeam retires a partial Suggested Blazen onto owned Hexxin even when another workshop splits manual and E-mode sites',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule();
    const { compactMeasuredTeam } = await import('../web/measured-team.js');
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['rough_lumber', 'coarse_sifted_ore', 'quartz_ore', 'lemon']);
    const exclude = recipes.filter(r => !keep.has(r.name)).map(r => r.name);

    const members = [
        // 0: Hexxin (Prismana Form) — owned Artisanship 4 with spare capacity
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null, assumed: false },
        // 1: Ignitis (Prismana Form) — owned Fire 3 + Artisanship 4 (shares both WB and Chimney Kiln!)
        { name: 'Ignitis (Prismana Form)', catalogId: 'ignitis-prismana', count: 1, abilities: { Fire: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null, assumed: false },
        // 2: Scorchhowl (Prismana Form) — owned Fire 4 on Chimney Kiln
        { name: 'Scorchhowl (Prismana Form)', catalogId: 'scorchhowl-prismana', count: 1, abilities: { Fire: 4, Wind: 3, Hauling: 4 }, personalities: [], family: null, assumed: false },
        // 3: Besauce — generator Lightning 3 (enough copies for all generators so Blazen stays purely on Woodworking Bench)
        { name: 'Besauce', catalogId: 'besauce', count: 3, abilities: { Lightning: 3, Artisanship: 1 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
        // 4: Bailite — gathering + hauling
        { name: 'Bailite', catalogId: 'bailite', count: 4, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
        // 5: Glameep — clean Woodland grower
        { name: 'Glameep', catalogId: 'glameep', count: 2, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
        // 6: Suggested Blazen — partial Artisanship 3 sharing Woodworking Bench with Hexxin + Ignitis
        { name: 'Blazen', catalogId: 'blazen', count: 1, abilities: { Lightning: 3, Artisanship: 3 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
    ];
    const input = {
        currency: 'coins',
        always_running: true,
        e_mode_rv: 22,
        exclude,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities: {
            'Mine': [{ count: 8, level: 5 }],
            'Woodland': [{ count: 24, level: 3 }],
            'Woodworking Bench': [{ count: 1, level: 4 }],
            'Chimney Kiln': [{ count: 2, level: 4 }],
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: members.map(m => ({ count: m.count, abilities: m.abilities, personalities: m.personalities, family: m.family })),
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    const baseDispatch = {
        'Woodworking Bench|rough_lumber|Production': [
            { member: 0, share: 0.35, travel_seconds: 0.5 },
            { member: 1, share: 0.30, travel_seconds: 0.5 },
            { member: 6, share: 0.35, travel_seconds: 0.5 },
        ],
        'Chimney Kiln|coarse_sifted_ore|Production': [
            { member: 1, share: 0.50, travel_seconds: 0.5 },
            { member: 2, share: 0.50, travel_seconds: 0.5 },
        ],
        'Woodland|lemon|Grass': [{ member: 5, share: 1, travel_seconds: 2 }],
        'Woodland|lemon|Water': [{ member: 5, share: 1, travel_seconds: 2 }],
        'Woodland|lemon|Earth': [{ member: 4, share: 1, travel_seconds: 2 }],
        'Woodland|lemon|Hauling': [{ member: 4, share: 1, travel_seconds: 2 }],
        'Woodworking Bench|rough_lumber|Hauling': [{ member: 4, share: 1, travel_seconds: 2 }],
        'Chimney Kiln|coarse_sifted_ore|Hauling': [{ member: 4, share: 1, travel_seconds: 2 }],
        'Mine|quartz_ore|Hauling': [{ member: 4, share: 1, travel_seconds: 2 }],
    };
    const stageStr = JSON.stringify({ maximize_material_work: true });
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), stageStr));
    // Pin Chimney Kiln to 1 manual continuous_site + 1 E-mode site (reproducing the RV22 split)
    // and keep Blazen off Crackle Generators so it only works Woodworking Bench.
    const kilnMan = mModel.variable_keys.indexOf('continuous_site:Chimney Kiln|coarse_sifted_ore#0');
    const kilnElec = mModel.variable_keys.indexOf('units:coarse_sifted_ore__electric4#0');
    const wbMan = mModel.variable_keys.indexOf('continuous_site:Woodworking Bench|rough_lumber#0');
    const blazenGen = mModel.variable_keys.indexOf('staff:Crackle Generator:6');
    assert.ok(kilnMan >= 0 && kilnElec >= 0 && wbMan >= 0, 'manual + electric kiln and manual bench vars exist');
    const extraPins = [
        ` pin_km: x${kilnMan} = 1`,
        ` pin_ke: x${kilnElec} = 1`,
        ` pin_wb: x${wbMan} = 1`,
        ...(blazenGen >= 0 ? [` pin_bg: x${blazenGen} = 0`] : []),
    ].join('\n');
    const pinnedLp = mModel.lp.replace('\nBounds\n', `\n${extraPins}\nBounds\n`);
    const mSol = highs.solve(pinnedLp);
    assert.equal(mSol.Status, 'Optimal', 'pinned baseline solves');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), stageStr, JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(plan.success, true, plan.error);
    assert.ok((plan.roster_workload[6] || 0) > 0.05 && (plan.roster_workload[6] || 0) < 0.8, 'Blazen initially holds partial Woodworking Bench work');
    assert.ok((plan.roster_workload[0] || 0) < 0.7, 'Hexxin initially has ample spare capacity');

    const sites = [
        { facility: 'Mine', crop: 'quartz_ore', x: 0, y: 0, w: 3, h: 3, cycle: 1500, batchWeight: 2, weight: 2 },
        { facility: 'Woodland', crop: 'lemon', x: 6, y: 0, w: 3, h: 3, cycle: 1800, batchWeight: 2, weight: 2 },
        { facility: 'Woodworking Bench', crop: 'rough_lumber', x: 12, y: 0, w: 3, h: 3, cycle: 10, batchWeight: 10, weight: 10 },
        { facility: 'Chimney Kiln', crop: 'coarse_sifted_ore', x: 18, y: 0, w: 3, h: 3, cycle: 10, batchWeight: 10, weight: 10 },
        { facility: 'Chimney Kiln', crop: 'coarse_sifted_ore', electric_level: 4, x: 24, y: 0, w: 3, h: 3, cycle: 22.67, batchWeight: 10, weight: 10 },
    ];
    const layout = { storages: [{ x: 12, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const m0 = measuredDispatchWork(plan, baseDispatch, recipes);
    const context = {
        layout, recipes, members,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, members, RESIDENT_FACILITIES),
        routes: plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...context, delivery: m0.delivery, limit: 12 }));
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        comparison_scores: { material_work: mModel.primary_objective.reduce((s, [v, c]) => s + mVals[v] * c, 0) },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });
    const compacted = compactMeasuredTeam(pkg, highs, { plan, context, input, limit: 12, recommend: false });
    assert.ok(compacted, 'compactMeasuredTeam retires partial Blazen despite dual manual+E-mode Chimney Kiln');
    assert.ok((compacted.roster_workload[6] || 0) <= 1e-6, 'Suggested Blazen is completely retired');
    const ownedBefore = (plan.roster_workload[0] || 0) + (plan.roster_workload[1] || 0);
    const ownedAfter = (compacted.roster_workload[0] || 0) + (compacted.roster_workload[1] || 0);
    assert.ok(ownedAfter > ownedBefore + 1e-3, 'owned Artisanship 4 workers (Hexxin/Ignitis) absorb Blazen Woodworking Bench load');
    const kilnShare2 = compacted.roster_dispatch['Chimney Kiln|coarse_sifted_ore|Production']?.find(e => e.member === 2)?.share ?? 0;
    assert.ok(Math.abs(kilnShare2 - 0.5) > 1e-2, 'Chimney Kiln dispatch rebalanced across Fire 3/4 during compaction');
    assert.ok(compacted.rate_per_second >= plan.rate_per_second - 1e-9, 'Coins/hr is preserved');
});

test('Stage 2 replaces Suggested Irisal using multiple idle owned Shrubclaw copies within RV limit and prefers Sherro/Glameep over Reefish for Watering',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule();
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['quick_agave', 'orange_flower', 'shell']);
    const exclude = recipes.filter(r => !keep.has(r.name)).map(r => r.name);

    const userRoster = [
        // 0: Shrubclaw x3 (Grass 2, Earth 3, Hauling 3) — slower Grass 2 + Hauling 3
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 3, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
        // 1: Sherro x1 (Water 3, Leisure 3) — faster Water 3
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: null },
        // 2: Reefish x1 (Water 1, Earth 1) — slow Water 1 that should NOT beat Sherro when Bailite has a clean mobile copy
        { name: 'Reefish', catalogId: 'reefish', count: 1, abilities: { Water: 1, Earth: 1 }, personalities: [], family: null },
    ];
    const s1Templates = {
        3: { name: 'Irisal', catalogId: 'irisal', count: 4, abilities: { Grass: 3, Leisure: 3 }, personalities: [], family: '1021' },
        4: { name: 'Erlath', catalogId: 'erlath', count: 4, abilities: { Water: 3 }, personalities: [], family: null },
        5: { name: 'Bailite', catalogId: 'bailite', count: 4, abilities: { Earth: 3, Hauling: 3 }, personalities: ['Playful'], family: null },
    };
    const s1Members = [
        ...userRoster.map(m => ({ count: 0, abilities: m.abilities, personalities: m.personalities, family: m.family })),
        { count: 4, abilities: s1Templates[3].abilities, personalities: [], family: '1021', suggested: true },
        { count: 4, abilities: s1Templates[4].abilities, personalities: [], family: null, suggested: true },
        { count: 4, abilities: s1Templates[5].abilities, personalities: ['Playful'], family: null, suggested: true },
    ];
    const input = {
        currency: 'coins',
        always_running: true,
        exclude,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities: {
            Farmland: [{ count: 24, level: 8 }],
            Woodland: [{ count: 12, level: 6 }],
            Mine: [{ count: 1, level: 7 }],
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    const baseDispatch = {
        'Farmland|quick_agave|Grass': [{ member: 3, share: 1, travel_seconds: 5 }],
        'Farmland|quick_agave|Water': [{ member: 4, share: 1, travel_seconds: 5 }],
        'Farmland|quick_agave|Earth': [{ member: 5, share: 1, travel_seconds: 5 }],
        'Farmland|quick_agave|Hauling': [{ member: 5, share: 1, travel_seconds: 5 }],
        'Woodland|orange_flower|Grass': [{ member: 3, share: 1, travel_seconds: 5 }],
        'Woodland|orange_flower|Water': [{ member: 4, share: 1, travel_seconds: 5 }],
        'Woodland|orange_flower|Earth': [{ member: 5, share: 1, travel_seconds: 5 }],
        'Woodland|orange_flower|Hauling': [{ member: 5, share: 1, travel_seconds: 5 }],
        'Mine|shell|Hauling': [{ member: 5, share: 1, travel_seconds: 4 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const sites = [
        ...Array.from({ length: 24 }, (_, i) => ({ facility: 'Farmland', crop: 'quick_agave', x: (i % 6) * 2, y: Math.floor(i / 6) * 2, w: 2, h: 2, cycle: 1200, batchWeight: 3, weight: 9 })),
        ...Array.from({ length: 12 }, (_, i) => ({ facility: 'Woodland', crop: 'orange_flower', x: 24 + (i % 4) * 3, y: Math.floor(i / 4) * 3, w: 3, h: 3, cycle: 900, batchWeight: 4, weight: 16 })),
        { facility: 'Mine', crop: 'shell', crew: 5, x: 14, y: 14, w: 3, h: 3, cycle: 1500, batchWeight: 2, weight: 2, load: 1 },
    ];
    const layout = { storages: [{ x: 14, y: 8, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : m);
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 12 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });
    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 12,
    });
    assert.ok(stage2, 'Stage 2 substitutes owned crop workers');
    assert.equal(stage2.suggested_templates?.[3]?.count ?? 0, 0, 'Suggested Irisal is completely replaced by owned Shrubclaw');
    assert.ok(stage2.active_owned_counts[0] >= 1, 'owned Shrubclaw replaces Irisal and Bailite mobile slots');
    assert.equal(stage2.active_owned_counts[1], 1, 'faster owned Sherro (Water 3) replaces Erlath instead of slow Reefish (Water 1)');
    assert.equal(stage2.active_owned_counts[2], 0, 'slow Reefish stays unassigned when Sherro covers Watering');
});

test('compactMeasuredTeam retires redundant Artisanship reserve without disturbing unrelated Fire open processors',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set([
        'willow_wood', 'wood_sculpture',
        'potato', 'fresh_water', 'creamy_potato_soup',
    ]);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    // 0: Royalby (Artisanship 4) — plenty of free capacity to absorb reserve on Crafting Table
    // 1: Infergon (Fire 4) — already handles Fire open processor (Blazing Stove, w > 0.14)
    // 2: Magmarex (Fire 4, Dark 3) — clean Dark grower on willow_wood; if unrelated Fire open
    //    processors were stripped during Artisanship compaction, reactive dispatch would dump Fire
    //    onto Magmarex (pushing growerOutsideLoad > 0.10) and block reserve retirement.
    // 3: Glameep (Grass 3, Water 2) — clean crop grower
    // 4: Bailite (Earth 3, Hauling 3) — crop grower + courier
    // 5: Erlath (Water 3) — well operator
    const members = [
        { count: 1, abilities: { Wind: 4, Light: 3, Artisanship: 4 }, personalities: [], family: null },
        { count: 1, abilities: { Fire: 4, Wind: 3, Hauling: 4 }, personalities: [], family: null },
        { count: 1, abilities: { Fire: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { count: 2, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
        { count: 2, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { count: 4, abilities: { Water: 3 }, personalities: [], family: null },
    ];
    const input = {
        currency: 'coins',
        always_running: true,
        exclude,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities: {
            Farmland: [{ count: 30, level: 8 }],
            Woodland: [{ count: 6, level: 5 }],
            Well: [{ count: 4, level: 8 }],
            'Crafting Table': [{ count: 2, level: 5 }],
            'Blazing Stove': [{ count: 8, level: 5 }],
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    // Probe model to find the exact assumed Artisanship 3 member index
    const probeModel = JSON.parse(pkg.exact_problem(JSON.stringify(input), '{}'));
    const probeSol = highs.solve(probeModel.lp);
    assert.equal(probeSol.Status, 'Optimal');
    const probeVals = probeModel.variable_keys.map((_, v) => probeSol.Columns['x' + v]?.Primal ?? 0);
    const probePlan = JSON.parse(pkg.exact_plan(JSON.stringify(input), '{}', JSON.stringify({
        values: probeVals, proven: true, bound: probeSol.ObjectiveValue, verify_only: true,
    })));
    const artReserve = (probePlan.assumed_aniimo || []).find(([, ab]) => ab === 'Artisanship');
    assert.ok(artReserve, 'exact_problem includes an assumed Artisanship reserve');
    const resId = artReserve[0];

    const baseDispatch = {
        'Crafting Table|wood_sculpture|Production': [
            { member: 0, share: 0.5, travel_seconds: 5 },
            { member: resId, share: 0.5, travel_seconds: 5 },
        ],
        'Blazing Stove|creamy_potato_soup|Production': [{ member: 1, share: 1, travel_seconds: 5 }],
        'Farmland|potato|Grass': [{ member: 3, share: 1, travel_seconds: 3 }],
        'Farmland|potato|Water': [{ member: 3, share: 1, travel_seconds: 3 }],
        'Farmland|potato|Earth': [{ member: 4, share: 1, travel_seconds: 3 }],
        'Woodland|willow_wood|Grass': [{ member: 3, share: 1, travel_seconds: 3 }],
        'Woodland|willow_wood|Water': [{ member: 3, share: 1, travel_seconds: 3 }],
        'Woodland|willow_wood|Earth': [{ member: 4, share: 1, travel_seconds: 3 }],
        'Woodland|willow_wood|Dark': [{ member: 2, share: 1, travel_seconds: 3 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(plan.success, true, plan.error);
    assert.ok((plan.roster_workload[resId] || 0) > 1e-4, 'initial plan has active work on Artisanship reserve');
    assert.ok((plan.roster_workload[1] || 0) > 0.11, 'initial plan has substantial Fire workload on Infergon');

    const ctxMembers = members.map(m => ({ ...m, assumed: false }));
    for (const [id, ab, lv, cap = 1, fam = null] of plan.assumed_aniimo || []) {
        if (!ctxMembers[id]) ctxMembers[id] = { count: cap, abilities: { [ab]: lv }, personalities: [], assumed: true, family: fam };
    }
    const sites = [
        ...Array.from({ length: 24 }, (_, i) => ({ facility: 'Farmland', crop: 'potato', x: (i % 6) * 2, y: Math.floor(i / 6) * 2, w: 2, h: 2, cycle: 900, batchWeight: 3, weight: 6 })),
        ...Array.from({ length: 6 }, (_, i) => ({ facility: 'Woodland', crop: 'willow_wood', x: i * 3, y: 10, w: 3, h: 3, cycle: 750, batchWeight: 4, weight: 8 })),
        { facility: 'Crafting Table', crop: 'wood_sculpture', x: 0, y: 14, w: 3, h: 3, cycle: 600, batchWeight: 2, weight: 4 },
        { facility: 'Blazing Stove', crop: 'creamy_potato_soup', x: 6, y: 14, w: 3, h: 3, cycle: 600, batchWeight: 2, weight: 4 },
    ];
    const layout = { storages: [{ x: 6, y: 8, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const m0 = measuredDispatchWork(plan, baseDispatch, recipes);
    const context = {
        layout, recipes, members: ctxMembers,
        busy: plan.roster_workload,
        permanent: permanentWorkers(plan, ctxMembers, RESIDENT_FACILITIES),
        routes: plan.roster_routes,
    };
    const peaks = selectCropPeakTeam({ ...cropPeakInput({ ...context, delivery: m0.delivery, limit: 20 }), recommend: false });
    Object.assign(plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });

    const compacted = compactMeasuredTeam(pkg, highs, { plan, context, input, limit: 20, recommend: false });
    assert.ok(compacted, 'compactMeasuredTeam succeeds in retiring redundant Artisanship reserve');
    assert.equal(compacted.roster_workload[resId] || 0, 0, 'Artisanship reserve workload drops to 0');
    assert.ok(compacted.rate_per_second + 1e-9 >= plan.rate_per_second, 'compaction preserves production rate');
    const stoveOwners = (compacted.roster_dispatch['Blazing Stove|creamy_potato_soup|Production'] || []).filter(e => e.share > 1e-6).map(e => e.member);
    assert.deepEqual(stoveOwners, [1], 'unrelated Blazing Stove dispatch stays untouched on Infergon');
});

test('Stage 2 reconciles open processors before Phase 2E so idle owned Dark grower resolves crop peak p95',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['ginseng', 'dried_ginseng', 'quick_rice', 'quick_maple_syrup']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    // 0: Stellarys (Prismana) — Dark 3 grower; when Jukebox Dryer (Dark 3) is reconciled,
    //    it pulls Stellarys (Prismana) into Jukebox Dryer, degrading recurring crop peaks (p95 > 35s).
    // 1: Hexxin (Prismana) — Dark 4 + Artisanship 4; initially holds 100% of stale Jukebox Dryer dispatch.
    // 2: Glameep — Grass 3, Water 2 owned grower (replaced from template 5)
    // 3: Shrubclaw x3 — Grass 2, Earth 3, Hauling 3 (owned grower; 1 active, 2 idle)
    // 4: Stellarys (Rainfall Form) x1 — Dark 3, Water 2 idle owned grower (0 workshop abilities)
    // 5: Glameep template (Grass 3, Water 2) — Stage 1 template so Stage 2 runs
    // 6: Bailite template (Earth 3, Hauling 3) — Stage 1 template replaced by Shrubclaw
    const userRoster = [
        { name: 'Stellarys (Prismana Form)', catalogId: 'stellarys-prismana', count: 1, abilities: { Dark: 3, Leisure: 3 }, personalities: [], family: '1001' },
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Glameep', catalogId: 'glameep', count: 1, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 3, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Stellarys (Rainfall Form)', catalogId: 'stellarys-rainfall', count: 1, abilities: { Water: 2, Dark: 3, Leisure: 3 }, personalities: [], family: null },
    ];
    const s1Templates = {
        5: { name: 'Glameep', catalogId: 'glameep', count: 2, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
        6: { name: 'Bailite', catalogId: 'bailite', count: 2, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
    };
    const s1Members = [
        { count: 1, abilities: userRoster[0].abilities, personalities: [], family: '1001' },
        { count: 1, abilities: userRoster[1].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[2].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[3].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[4].abilities, personalities: [], family: null },
        { count: 2, abilities: s1Templates[5].abilities, personalities: [], family: null, suggested: true },
        { count: 2, abilities: s1Templates[6].abilities, personalities: [], family: null, suggested: true },
    ];
    const input = {
        currency: 'coins',
        always_running: true,
        exclude,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities: {
            Farmland: [{ count: 18, level: 6 }],
            Woodland: [{ count: 8, level: 6 }],
            'Jukebox Dryer': [{ count: 2, level: 5 }],
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    // Deliberately stale open-processor dispatch: Hexxin has 100% of Jukebox Dryer
    // even though Stellarys (Prismana) also qualifies for Dark 3 in live reactive dispatch.
    const baseDispatch = {
        'Jukebox Dryer|dried_ginseng|Production': [{ member: 1, share: 1, travel_seconds: 2 }],
        'Farmland|ginseng|Grass': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Farmland|ginseng|Water': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Farmland|ginseng|Earth': [{ member: 6, share: 1, travel_seconds: 4 }],
        'Farmland|ginseng|Dark': [{ member: 0, share: 1, travel_seconds: 4 }],
        'Farmland|ginseng|Hauling': [{ member: 6, share: 1, travel_seconds: 4 }],
        'Farmland|quick_rice|Grass': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Farmland|quick_rice|Water': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Farmland|quick_rice|Earth': [{ member: 6, share: 1, travel_seconds: 4 }],
        'Farmland|quick_rice|Dark': [{ member: 0, share: 1, travel_seconds: 4 }],
        'Farmland|quick_rice|Hauling': [{ member: 6, share: 1, travel_seconds: 4 }],
        'Woodland|quick_maple_syrup|Grass': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Woodland|quick_maple_syrup|Water': [{ member: 5, share: 1, travel_seconds: 4 }],
        'Woodland|quick_maple_syrup|Earth': [{ member: 6, share: 1, travel_seconds: 4 }],
        'Woodland|quick_maple_syrup|Dark': [{ member: 0, share: 1, travel_seconds: 4 }],
        'Woodland|quick_maple_syrup|Hauling': [{ member: 6, share: 1, travel_seconds: 4 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const sites = [
        ...Array.from({ length: 10 }, (_, i) => ({ facility: 'Farmland', crop: 'ginseng', x: (i % 5) * 2, y: Math.floor(i / 5) * 2, w: 2, h: 2, cycle: 900, batchWeight: 3, weight: 8 })),
        ...Array.from({ length: 8 }, (_, i) => ({ facility: 'Farmland', crop: 'quick_rice', x: (i % 4) * 2, y: 6 + Math.floor(i / 4) * 2, w: 2, h: 2, cycle: 750, batchWeight: 3, weight: 9 })),
        ...Array.from({ length: 8 }, (_, i) => ({ facility: 'Woodland', crop: 'quick_maple_syrup', x: 14 + (i % 4) * 3, y: Math.floor(i / 4) * 3, w: 3, h: 3, cycle: 750, batchWeight: 4, weight: 10 })),
        { facility: 'Jukebox Dryer', crop: 'dried_ginseng', x: 12, y: 12, w: 3, h: 3, cycle: 450, batchWeight: 2, weight: 6 },
        { facility: 'Jukebox Dryer', crop: 'dried_ginseng', x: 16, y: 12, w: 3, h: 3, cycle: 450, batchWeight: 2, weight: 6 },
    ];
    const layout = { storages: [{ x: 12, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : { ...m, assumed: false });
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 15 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 15,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.ok(stage2.rate_per_second + 1e-9 >= s1Plan.rate_per_second, 'rate preserved');
    assert.equal(stage2.crop_peaks.targetMet, true, `crop peaks meet both mean and p95 targets (got comp=${stage2.crop_peaks.completion?.toFixed(2)}, p95=${stage2.crop_peaks.p95?.toFixed(2)})`);
    assert.equal(stage2.crop_peaks.additions?.length ?? 0, 0, 'no missing crop helpers remain');
    assert.equal(stage2.active_owned_counts[4], 1, 'idle owned Stellarys (Rainfall Form) is pulled in to share Dark crops');
});

test('Phase 2E shares bottleneck Dark stage with workshop-capable worker when no clean Dark helper exists',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['strawberry', 'maple_syrup', 'candied_strawberries', 'quartz_ore', 'coarse_sifted_ore']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const userRoster = [
        { name: 'Ignitis (Prismana Form)', catalogId: 'ignitis-prismana', count: 1, abilities: { Fire: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Hexxin (Prismana Form)', catalogId: 'hexxin-prismana', count: 1, abilities: { Grass: 3, Dark: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Glameep', catalogId: 'glameep', count: 2, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 3, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
    ];
    const s1Templates = {
        4: { name: 'Bailite', catalogId: 'bailite', count: 4, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        5: { name: 'Glameep', catalogId: 'glameep', count: 2, abilities: { Grass: 3, Water: 2 }, personalities: [], family: null },
    };
    const s1Members = [
        { count: 1, abilities: userRoster[0].abilities, personalities: [], family: null },
        { count: 1, abilities: userRoster[1].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[2].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[3].abilities, personalities: [], family: null },
        { count: 4, abilities: s1Templates[4].abilities, personalities: [], family: null, suggested: true },
        { count: 2, abilities: s1Templates[5].abilities, personalities: [], family: null, suggested: true },
    ];
    const input = {
        currency: 'coins',
        always_running: true,
        exclude,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        facilities: {
            Farmland: [{ count: 16, level: 8 }],
            Woodland: [{ count: 14, level: 8 }],
            Mine: [{ count: 1, level: 8 }],
            'Pickling Jar': [{ count: 2, level: 4 }],
            'Chimney Kiln': [{ count: 2, level: 5 }],
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    const baseDispatch = {
        'Chimney Kiln|coarse_sifted_ore|Production': [{ member: 0, share: 1, travel_seconds: 1 }],
        'Pickling Jar|candied_strawberries|Production': [
            { member: 0, share: 0.9, travel_seconds: 1 },
            { member: 1, share: 0.1, travel_seconds: 1 },
        ],
        'Farmland|strawberry|Grass': [{ member: 5, share: 1, travel_seconds: 3 }],
        'Farmland|strawberry|Water': [{ member: 5, share: 1, travel_seconds: 3 }],
        'Farmland|strawberry|Earth': [{ member: 4, share: 1, travel_seconds: 3 }],
        'Farmland|strawberry|Hauling': [{ member: 4, share: 1, travel_seconds: 3 }],
        'Woodland|maple_syrup|Grass': [{ member: 5, share: 1, travel_seconds: 3 }],
        'Woodland|maple_syrup|Water': [{ member: 5, share: 1, travel_seconds: 3 }],
        'Woodland|maple_syrup|Earth': [{ member: 4, share: 1, travel_seconds: 3 }],
        'Woodland|maple_syrup|Dark': [{ member: 0, share: 1, travel_seconds: 3 }],
        'Woodland|maple_syrup|Hauling': [{ member: 4, share: 1, travel_seconds: 3 }],
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const sites = [
        ...Array.from({ length: 16 }, (_, i) => ({ facility: 'Farmland', crop: 'strawberry', x: (i % 4) * 2, y: Math.floor(i / 4) * 2, w: 2, h: 2, cycle: 900, batchWeight: 3, weight: 8 })),
        ...Array.from({ length: 14 }, (_, i) => ({ facility: 'Woodland', crop: 'maple_syrup', x: 14 + (i % 4) * 3, y: Math.floor(i / 4) * 3, w: 3, h: 3, cycle: 750, batchWeight: 4, weight: 10 })),
        { facility: 'Pickling Jar', crop: 'candied_strawberries', x: 10, y: 18, w: 3, h: 3, cycle: 54, batchWeight: 2, weight: 6 },
        { facility: 'Pickling Jar', crop: 'candied_strawberries', x: 14, y: 18, w: 3, h: 3, cycle: 54, batchWeight: 2, weight: 6 },
        { facility: 'Chimney Kiln', crop: 'coarse_sifted_ore', x: 26, y: 18, w: 3, h: 3, cycle: 54, batchWeight: 2, weight: 6 },
        { facility: 'Chimney Kiln', crop: 'coarse_sifted_ore', x: 30, y: 18, w: 3, h: 3, cycle: 54, batchWeight: 2, weight: 6 },
    ];
    const layout = { storages: [{ x: 10, y: 6, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : { ...m, assumed: false });
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 15 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });

    const stage2 = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 15,
    });
    assert.ok(stage2, 'Stage 2 succeeds');
    assert.ok(stage2.rate_per_second + 1e-9 >= s1Plan.rate_per_second, 'rate preserved');
    assert.equal(stage2.crop_peaks.targetMet, true, `crop peaks meet both mean and p95 targets (got comp=${stage2.crop_peaks.completion?.toFixed(2)}, p95=${stage2.crop_peaks.p95?.toFixed(2)})`);
    assert.equal(stage2.crop_peaks.additions?.length ?? 0, 0, 'no missing crop helpers remain');
    const darkWorkers = (stage2.reactive_dispatch['Woodland|maple_syrup|Dark'] || []).filter(e => e.share > 1e-6).map(e => e.member).sort((a, b) => a - b);
    assert.deepEqual(darkWorkers, [0, 1], 'Dark Logging/Reaping is shared between Ignitis and Hexxin');
});

test('Stage 2 Phase 2B prefers higher active Water level (Sherro Water 3) over unused Grass level (Glameep Water 2 Grass 3) when Grass is covered',
    { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const keep = new Set(['strawberry', 'fresh_water', 'strawberry_juice']);
    const exclude = recipes.map(r => r.name).filter(n => !keep.has(n));

    const userRoster = [
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: null },
        { name: 'Glameep', catalogId: 'glameep', count: 1, abilities: { Water: 2, Grass: 3 }, personalities: [], family: null },
        { name: 'Shrubclaw', catalogId: 'shrubclaw', count: 2, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null },
        { name: 'Ignitis (Prismana Form)', catalogId: 'ignitis-prismana', count: 1, abilities: { Dark: 4, Fire: 4, Artisanship: 4 }, personalities: [], family: null },
        { name: 'Whirlbite (Prismana Form)', catalogId: 'whirlbite-prismana', count: 1, abilities: { Water: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null },
        { name: 'Blizzapup (Prismana Form)', catalogId: 'blizzapup-prismana', count: 1, abilities: { Ice: 3, Hauling: 3 }, personalities: [], family: null },
    ];
    const s1Templates = {
        6: { name: 'TplCrop', catalogId: 'tpl-crop', count: 2, abilities: { Grass: 2, Earth: 3, Hauling: 3 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
        7: { name: 'TplWater', catalogId: 'tpl-water', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: null, assumed: true, catalogTemplate: true },
    };
    const s1Members = [
        { count: 0, abilities: userRoster[0].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[1].abilities, personalities: [], family: null },
        { count: 0, abilities: userRoster[2].abilities, personalities: [], family: null },
        { count: 1, abilities: userRoster[3].abilities, personalities: [], family: null },
        { count: 1, abilities: userRoster[4].abilities, personalities: [], family: null },
        { count: 1, abilities: userRoster[5].abilities, personalities: [], family: null },
        { count: 2, abilities: s1Templates[6].abilities, personalities: [], family: null, suggested: true },
        { count: 1, abilities: s1Templates[7].abilities, personalities: [], family: null, suggested: true },
    ];
    const baseDispatch = {
        'Farmland|strawberry|Earth': [{ member: 6, share: 1, travel_seconds: 0 }],
        'Farmland|strawberry|Grass': [{ member: 6, share: 1, travel_seconds: 0 }],
        'Farmland|strawberry|Dark': [{ member: 3, share: 1, travel_seconds: 0 }],
        'Farmland|strawberry|Water': [{ member: 7, share: 1, travel_seconds: 0 }],
        'Farmland|strawberry|Hauling': [{ member: 6, share: 1, travel_seconds: 0 }],
        'Well|fresh_water|Production': [{ member: 4, share: 1, travel_seconds: 0 }],
        'Bouncy Brew Keg|strawberry_juice|Production': [{ member: 7, share: 1, travel_seconds: 0 }],
        'Bouncy Brew Keg|strawberry_juice|Hauling': [{ member: 6, share: 1, travel_seconds: 0 }],
    };
    const input = {
        currency: 'coins',
        always_running: true,
        always_running_recipes: [...keep],
        restrict_to_checked_recipes: true,
        exclude,
        facilities: {
            Farmland: [{ count: 8, level: 8 }],
            Well: [{ count: 1, level: 5 }],
            'Bouncy Brew Keg': [{ count: 1, level: 5 }],
            'Cooling Unit': [{ count: 1, level: 1 }],
        },
        fixed_homeland: {
            groups: [
                { facility: 'Farmland', count: 8, level: 8, temperature: 'Cool', lit: false, powered: false },
                { facility: 'Well', count: 1, level: 5, temperature: null, lit: false, powered: false },
                { facility: 'Bouncy Brew Keg', count: 1, level: 5, temperature: null, lit: false, powered: false },
            ],
            climate: { 'Cooling Unit': 1 },
            generators: 0,
        },
        aniimo: 'roster',
        priorities: ['coins'],
        roster: {
            members: s1Members,
            residents: [...RESIDENT_FACILITIES],
            environment: ENVIRONMENT_BUILDING_ABILITY,
            personalities: PERSONALITIES,
            movement_seconds: 0,
            hauling_default_seconds: 0,
            dispatch: {},
        },
    };
    const mInput = { ...input, compact_dispatch: true, roster: { ...input.roster, dispatch: baseDispatch } };
    const mModel = JSON.parse(pkg.exact_problem(JSON.stringify(mInput), '{}'));
    const mSol = highs.solve(mModel.lp);
    assert.equal(mSol.Status, 'Optimal');
    const mVals = mModel.variable_keys.map((_, v) => mSol.Columns['x' + v]?.Primal ?? 0);
    const s1Plan = JSON.parse(pkg.exact_plan(JSON.stringify(mInput), '{}', JSON.stringify({
        values: mVals, proven: true, bound: mSol.ObjectiveValue, verify_only: true,
    })));
    assert.equal(s1Plan.success, true, s1Plan.error);

    const layout = {
        storages: [{ x: 4, y: 4, w: 2, h: 2 }],
        pieces: [
            ...Array.from({ length: 8 }, (_, i) => ({ members: [{ facility: 'Farmland', crop: 'strawberry', x: (i % 4) * 2, y: Math.floor(i / 4) * 2, w: 2, h: 2, cycle: 900, weight: 8 }] })),
            { members: [{ facility: 'Well', crop: 'fresh_water', x: 10, y: 0, w: 2, h: 2, cycle: 60, weight: 4 }] },
            { members: [{ facility: 'Bouncy Brew Keg', crop: 'strawberry_juice', x: 14, y: 0, w: 2, h: 2, cycle: 135, weight: 1 }] },
        ],
    };
    const ctxMembers = s1Members.map((m, i) => s1Templates[i] ? { ...s1Templates[i], assumed: true, catalogTemplate: true } : { ...m, assumed: false });
    const m0 = measuredDispatchWork(s1Plan, baseDispatch, recipes);
    const s1Context = {
        layout, recipes, members: ctxMembers,
        busy: s1Plan.roster_workload,
        permanent: permanentWorkers(s1Plan, ctxMembers, RESIDENT_FACILITIES),
        routes: s1Plan.roster_routes,
    };
    const peaks = selectCropPeakTeam(cropPeakInput({ ...s1Context, delivery: m0.delivery, limit: 10 }));
    Object.assign(s1Plan, {
        continuous_production_checked: true,
        continuous_checked_recipes: [...keep],
        active_continuous_recipes: [...keep],
        comparison_seed: { keys: mModel.variable_keys, values: mVals },
        comparison_goals: { floors: [], currency: 'coins' },
        crop_peaks: peaks,
        reactive_dispatch: baseDispatch,
        roster_dispatch: baseDispatch,
        delivery_assignments: m0.delivery,
    });

    const out = substituteOwnedNonPrismanas(pkg, highs, {
        plan: s1Plan, context: s1Context, input, userRoster, templates: s1Templates, limit: 10,
    });
    assert.ok(out, 'Stage 2 succeeds');
    assert.equal(out.active_owned_counts[0], 1, `Sherro (Water 3) should be picked; counts=${JSON.stringify(out.active_owned_counts)} s1Workload=${JSON.stringify(s1Plan.roster_workload)} sugg=${JSON.stringify(out.suggested_templates)}`);
    assert.equal(out.active_owned_counts[1], 0, 'Glameep (Water 2, unused Grass 3) should stay unassigned');
});

test('substituteOwnedInPlan losslessly replaces climate, matching resident, crop, and slack workshop templates', () => {
    const userRoster = [
        { name: 'Flamerion', catalogId: 'flamerion', count: 2, abilities: { Fire: 3 }, personalities: [], family: null },
        { name: 'Ice Prismana', catalogId: 'frost-prismana', count: 1, abilities: { Ice: 4, Light: 3, Hauling: 4 }, personalities: [], family: null },
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1019' },
        { name: 'Gracewing', catalogId: 'gracewing', count: 1, abilities: { Earth: 2, Wind: 3, Leisure: 3 }, personalities: [], family: '1023' },
        { name: 'Pouchwisp Faithful', catalogId: 'pouchwisp', count: 1, abilities: { Dark: 3, Leisure: 3 }, personalities: ['Faithful'], family: '1063' },
    ];
    const templates = {
        5: { name: 'Tpl Fire', catalogId: 'flamerion', count: 12, abilities: { Fire: 3 }, personalities: ['Practical'], family: null },
        6: { name: 'Tpl Ice', catalogId: 'glacipuff', count: 12, abilities: { Ice: 3, Hauling: 3 }, personalities: [], family: null },
        7: { name: 'Tpl Sherro', catalogId: 'sherro', count: 6, abilities: { Water: 3, Leisure: 3 }, personalities: ['Judicious'], family: '1019' },
        8: { name: 'Tpl Pouchwisp', catalogId: 'pouchwisp', count: 6, abilities: { Dark: 3, Leisure: 3 }, personalities: ['Faithful'], family: '1063' },
        9: { name: 'Tpl Water', catalogId: 'erlath', count: 12, abilities: { Water: 3 }, personalities: ['Energetic'], family: null },
        10: { name: 'Tpl Wind', catalogId: 'gracewing', count: 12, abilities: { Wind: 3 }, personalities: ['Tenacious'], family: null },
    };
    const plan = {
        success: true,
        rate_per_second: 160,
        staffing: [
            ['Heat Furnace', 5, 2],
            ['Cooling Unit', 6, 1],
        ],
        coin_items: [
            { status: 'producing', facility: 'Tidewhisper Sandcastle', item_name: 'quick_pearl', crew: 7, facility_count: 1, busy_units: 1 },
            { status: 'producing', facility: 'Starfall Hammock', item_name: 'gold_speck_cap', crew: 8, facility_count: 1, busy_units: 1 },
            { status: 'producing', facility: 'Carousel Mill', item_name: 'pearl_powder', crew: 10, facility_count: 1, busy_units: 0.2 },
        ],
        roster_routes: [
            { member: 9, facility: 'Farmland', item: 'rose', jobs: [['Watering', 0.3]], walking: 0.05, visits: 2 },
            { member: 10, facility: 'Carousel Mill', item: 'pearl_powder', jobs: [['Craft', 0.2]], walking: 0.01, visits: 1 },
        ],
        crop_assignments: [['Water', 1, 9, 0.3]],
        roster_posts: [['Heat Furnace', 5, 2], ['Cooling Unit', 6, 1], ['Starfall Hammock', 8, 1]],
        workplace_anchors: [[5, 2], [6, 1], [7, 1], [8, 1]],
        hauling_staffing: [],
        movement_staffing: [[9, 0.05], [10, 0.01]],
        mobile_work: [['rose', 'Farmland', 9, 2, true], ['pearl_powder', 'Carousel Mill', 10, 1, false]],
        fixed_site_jobs: [],
        schedule_sources: [],
        roster_workload: [0, 0, 0, 0, 0, 2, 1, 1, 1, 0.35, 0.21],
    };

    const out = substituteOwnedInPlan(plan, userRoster, templates);
    assert.deepEqual(out.staffing.find(([b, m]) => b === 'Heat Furnace' && m === 0), ['Heat Furnace', 0, 2], '2x Flamerion replace Heat Furnace template');
    assert.deepEqual(out.staffing.find(([b, m]) => b === 'Cooling Unit' && m === 1), ['Cooling Unit', 1, 1], 'idle Ice Prismana replaces Cooling Unit template');
    assert.equal(out.coin_items.find(s => s.facility === 'Tidewhisper Sandcastle').crew, 7, 'traitless owned Sherro does not replace Judicious resident template');
    assert.equal(out.coin_items.find(s => s.facility === 'Starfall Hammock').crew, 4, 'Faithful owned Pouchwisp replaces Faithful resident template');
    assert.equal(out.roster_routes.find(r => r.facility === 'Farmland').member, 2, 'owned Sherro takes crop-only Water work');
    assert.equal(out.roster_routes.find(r => r.facility === 'Carousel Mill').member, 3, 'owned Gracewing takes slack Wind workshop');
    assert.ok(out.roster_workload[3] > 0.24 && out.roster_workload[3] < 0.26, 'slack workshop busy time reflects 1.2x without Tenacious');
    assert.equal(out.roster_workload[5], 0);
    assert.equal(out.roster_workload[6], 0);
    assert.equal(out.roster_workload[8], 0);
    assert.equal(out.roster_workload[9], 0);
    assert.equal(out.roster_workload[10], 0);
    assert.deepEqual(out.active_owned_counts, [2, 1, 1, 1, 1]);
    assert.ok(out.suggested_templates[7], 'preserves suggested_templates');
});

test('substituteOwnedInPlan prefers non-hauling multi-crop owned helpers across recipe_schedule and active Mine', () => {
    const userRoster = [
        { name: 'Grizbo', catalogId: 'grizbo', count: 1, abilities: { Earth: 4, Hauling: 4 }, personalities: [], family: null },
        { name: 'Pawney', catalogId: 'pawney', count: 2, abilities: { Dark: 4, Hauling: 4 }, personalities: [], family: null },
        { name: 'Gracewing', catalogId: 'gracewing', count: 1, abilities: { Earth: 2, Wind: 3, Leisure: 3 }, personalities: [], family: '1023' },
        { name: 'Sherro', catalogId: 'sherro', count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [], family: '1019' },
        { name: 'DualCrop', catalogId: 'dualcrop', count: 1, abilities: { Earth: 2, Water: 2 }, personalities: [], family: null },
        { name: 'TripleCrop', catalogId: 'triplecrop', count: 1, abilities: { Earth: 2, Grass: 2, Water: 2 }, personalities: [], family: null },
    ];
    const templates = {
        6: { name: 'Bailite', catalogId: 'bailite', count: 12, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
        7: { name: 'Erlath', catalogId: 'erlath', count: 12, abilities: { Water: 3 }, personalities: [], family: null },
    };
    const plan = {
        success: true,
        rate_per_second: 160,
        staffing: [],
        coin_items: [
            { status: 'producing', facility: 'Mine', item_name: 'rock', crew: 0, facility_count: 1, busy_units: 1 },
            { status: 'producing', facility: 'Woodworking Bench', item_name: 'rough_lumber', electric_level: 4, facility_count: 4, busy_units: 3.5 },
        ],
        roster_routes: [
            { member: 6, facility: 'Farmland', item: 'quick_agave', jobs: [['Reclaiming', 0.12]], walking: 0.04, visits: 2 },
            { member: 7, facility: 'Farmland', item: 'quick_agave', jobs: [['Watering', 0.15]], walking: 0.04, visits: 2 },
        ],
        crop_assignments: [
            ['Earth', 1, 6, 0.12],
            ['Grass', 1, 5, 0.08],
            ['Water', 1, 7, 0.15],
        ],
        roster_posts: [['Mine', 0, 1]],
        workplace_anchors: [[0, 1]],
        hauling_staffing: [[6, 0.2], [1, 0.2]],
        movement_staffing: [[6, 0.04], [7, 0.04]],
        mobile_work: [['quick_agave', 'Farmland', 6, 10, true], ['quick_agave', 'Farmland', 7, 10, true]],
        fixed_site_jobs: [],
        schedule_sources: [],
        recipe_schedule: {
            jobs: [{ id: 'j1', facility: 'Woodworking Bench', item: 'rough_lumber', electric_level: 4, haulingWorkers: { '6': 0.2 } }],
            fixedProduction: [],
            workerProfiles: { '0': [1, 1], '1': [0.2, 0.2], '5': [0.08, 0.08], '6': [0.36, 0.36], '7': [0.19, 0.19] },
            haulingProfiles: { '6': [1, 1], '1': [1, 1] },
        },
        roster_workload: [1, 0, 0, 0, 0, 0.08, 0.16, 0.19],
    };

    const out = substituteOwnedInPlan(plan, userRoster, templates, 46);
    const reclaimRoute = out.roster_routes.find(r => r.jobs.some(([n]) => n === 'Reclaiming'));
    const waterRoute = out.roster_routes.find(r => r.jobs.some(([n]) => n === 'Watering'));
    // TripleCrop (3 active crop abilities: Earth+Grass+Water, no Hauling) takes both crop-only templates or is ranked first
    assert.equal(reclaimRoute.member, 5, 'triple crop helper without Hauling beats Bailite and single-crop workers');
    assert.equal(waterRoute.member, 5, 'triple crop helper without Hauling beats single-crop Sherro on Watering');
    assert.equal(out.roster_workload[6], 0, 'Bailite crop workload cleared');
    assert.equal(out.roster_workload[7], 0, 'Erlath crop workload cleared');
    assert.equal(out.hauling_staffing.find(([m]) => m === 6), undefined, 'Bailite hauling offloaded to owned Pawney');
    assert.ok((out.hauling_staffing.find(([m]) => m === 1)?.[1] || 0) > 0.39, 'owned Pawney absorbed Bailite hauling');

    // Without TripleCrop, DualCrop (Earth+Water) beats Water-only Sherro, and Gracewing (Earth:2, no Hauling) replaces Bailite even with Mine active
    const userNoTriple = userRoster.slice(0, 5);
    const plan2 = {
        ...plan,
        crop_assignments: [['Earth', 1, 6, 0.12], ['Water', 1, 7, 0.15]],
        roster_workload: [1, 0, 0, 0, 0, 0, 0.16, 0.19],
        recipe_schedule: {
            ...plan.recipe_schedule,
            workerProfiles: { '0': [1, 1], '1': [0.2, 0.2], '6': [0.36, 0.36], '7': [0.19, 0.19] },
        },
    };
    const out2 = substituteOwnedInPlan(plan2, userNoTriple, templates, 46);
    assert.equal(out2.roster_routes.find(r => r.jobs.some(([n]) => n === 'Watering')).member, 4, 'dual Earth+Water helper beats Water-only Sherro');
    assert.notEqual(out2.roster_routes.find(r => r.jobs.some(([n]) => n === 'Reclaiming')).member, 6, 'Bailite replaced despite active Mine');
});

test('bestPersonalitiesForCard and buildPrismanaSearchRoster populate only relevant built-facility traits when enabled', () => {
    const facilities = {
        Mine: [{ count: 10, level: 7 }],
        'Chimney Kiln': [{ count: 4, level: 4 }],
        'Tidewhisper Sandcastle': [{ count: 2, level: 4 }],
        'Dewy House': [{ count: 2, level: 2 }],
    };
    const recipes = [
        { name: 'quick_pearl', facility: 'Tidewhisper Sandcastle', family: '1019', facility_level: 1 },
        { name: 'quick_aromathyst', facility: 'Dewy House', family: '1035', facility_level: 1 },
    ];
    const grizbo = { name: 'Grizbo (Prismana Form)', catalogId: 'grizbo-prismana', count: 5, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [], family: null };
    const sherro = { name: 'Sherro (Prismana Form)', catalogId: 'sherro-prismana', count: 1, abilities: { Water: 4, Leisure: 4 }, personalities: ['Instinctive'], family: '1019' };

    assert.deepEqual(bestPersonalitiesForCard(grizbo, { facilities, recipes }), ['Playful'], 'only built Mine trait (Playful) is included for Grizbo');
    assert.deepEqual(bestPersonalitiesForCard(sherro, { facilities, recipes }), ['Judicious'], 'Sherro gets Sandcastle trait (Judicious) for family 1019, not Dewy House');

    const off = buildPrismanaSearchRoster({ userRoster: [grizbo, sherro], catalog: [], facilities, recipes, useBestPersonalities: false });
    assert.deepEqual(off.members[0].personalities, []);
    assert.deepEqual(off.members[1].personalities, ['Instinctive']);

    const on = buildPrismanaSearchRoster({ userRoster: [grizbo, sherro], catalog: [], facilities, recipes, useBestPersonalities: true });
    assert.deepEqual(on.members[0].personalities, ['Playful']);
    assert.deepEqual(on.members[1].personalities, ['Judicious']);
});
