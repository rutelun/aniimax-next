import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import highsModule from '../web/vendor/highs/highs.mjs';
import * as pkg from '../web/pkg/aniimax.js';
import { FACILITIES } from '../web/facility-config.js';
import { collapseRosterInput, expandRosterPlan } from '../web/roster-collapse.js';

pkg.initSync({ module: fs.readFileSync(new URL('../web/pkg/aniimax_bg.wasm', import.meta.url)) });
const highs = await highsModule({
    wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
    print() {},
    printErr() {},
});

const personalities = Object.fromEntries(FACILITIES.filter(f => f.personality).map(f => [f.name, f.personality]));

test('collapses identical owned roster members on rv21-custom31 (31 -> 27) and local my-mixed-rv17 (27 -> 24)', () => {
    const mixPath = new URL('../target/roster-latency/before/my-mixed-rv17-magical_wonder_night-inputs.json', import.meta.url);
    if (fs.existsSync(mixPath)) {
        const mix = JSON.parse(fs.readFileSync(mixPath, 'utf8'))[0].input;
        const cMix = collapseRosterInput(mix);
        assert.equal(mix.roster.members.length, 27);
        assert.equal(cMix.input.roster.members.length, 24);
        assert.equal(cMix.input.roster._collapsed, true);
        assert.equal(
            cMix.input.roster.members.reduce((s, m) => s + m.count, 0),
            mix.roster.members.reduce((s, m) => s + m.count, 0),
        );
    }

    const sessions = JSON.parse(fs.readFileSync(new URL('./fixtures/session-configs.json', import.meta.url), 'utf8'));
    const entry31 = sessions.find(s => s.id === 'rv21-custom31-mwn');
    const ui31 = JSON.parse(zlib.gunzipSync(Buffer.from(entry31.share, 'base64url')));
    const draft31 = {
        aniimo: 'roster',
        roster: { members: ui31.roster, personalities, dispatch: {} },
    };
    const c31 = collapseRosterInput(draft31);
    assert.equal(draft31.roster.members.length, 31);
    assert.equal(c31.input.roster.members.length, 27);
    assert.equal(c31.input.roster._collapsed, true);
    assert.equal(
        c31.input.roster.members.reduce((s, m) => s + m.count, 0),
        draft31.roster.members.reduce((s, m) => s + m.count, 0),
    );
    // Already collapsed input is skipped
    const skip = collapseRosterInput(c31.input);
    assert.equal(skip.map, null);
    assert.equal(skip.input, c31.input);
});

test('no-merge roster returns map: null and respects dispatch / movement differences', () => {
    const base = {
        aniimo: 'roster',
        roster: {
            members: [
                { count: 1, abilities: { Fire: 3, Water: 0 }, personalities: ['Practical'], family: null },
                { count: 1, abilities: { Fire: 3 }, personalities: ['Practical'], family: null },
                { count: 1, abilities: { Earth: 2 }, personalities: [], family: null },
            ],
            personalities,
            movement_by_member: { 0: 5, 1: 8 },
            dispatch: {},
        },
    };
    // Distinct movement_by_member prevents merge
    assert.equal(collapseRosterInput(base).map, null);

    // Identical movement + distinct unused trait + zero ability merges 0 and 1
    base.roster.movement_by_member = { 0: 5, 1: 5 };
    base.roster.members[0].personalities = ['Practical', 'UnrelatedTrait'];
    const res = collapseRosterInput(base);
    assert.equal(res.input.roster.members.length, 2);
    assert.equal(res.input.roster.members[0].count, 2);
    assert.deepEqual(res.map.groups, [[0, 1], [2]]);
});

test('remaps witness seeds and expands all plan fields greedily within capacity', () => {
    const input = {
        aniimo: 'roster',
        roster: {
            members: [
                { count: 2, abilities: { Fire: 3, Hauling: 2 }, personalities: ['Practical'], family: 'A' },
                { count: 1, abilities: { Earth: 3 }, personalities: ['Playful'], family: null },
                { count: 1, abilities: { Fire: 3, Hauling: 2 }, personalities: ['Practical'], family: 'A' },
            ],
            residents: ['Tidewhisper Sandcastle'],
            personalities,
            movement_by_member: { 0: 4, 2: 4 },
            dispatch: {
                'Mine|iron_ore|Production': [{ member: 1, share: 1, travel_seconds: 6 }],
                'Kiln|brick|Hauling': [
                    { member: 0, share: 0.5, travel_seconds: 10 },
                    { member: 2, share: 0.5, travel_seconds: 10 },
                ],
            },
        },
    };
    const witness = {
        seed: {
            keys: [
                'rate:brick__byowned:0#0',
                'rate:brick__byowned:2#0',
                'staff:Heat Furnace:owned:0#0',
                'staff:Heat Furnace:owned:2#0',
                'post:recipe:ore__byowned:1:owned:1#0',
            ],
            values: [0.3, 0.2, 1, 1, 1],
        },
    };
    const { input: collapsed, initialWitness, map } = collapseRosterInput(input, witness);
    assert.equal(collapsed.roster.members.length, 2);
    assert.equal(collapsed.roster.members[0].count, 3);
    assert.deepEqual(collapsed.roster.dispatch['Kiln|brick|Hauling'], [{ member: 0, share: 1, travel_seconds: 10 }]);
    assert.deepEqual(initialWitness.seed.keys, [
        'rate:brick__byowned:0#0',
        'staff:Heat Furnace:owned:0#0',
        'post:recipe:ore__byowned:1:owned:1#0',
    ]);
    assert.deepEqual(initialWitness.seed.values, [0.5, 2, 1]);

    const collapsedPlan = {
        staffing: [['Heat Furnace', 0, 1], ['Cooling Unit', 2, 1]],
        roster_posts: [['Mine', 1, 1]],
        workplace_anchors: [[1, 1]],
        coin_items: [
            { status: 'producing', facility: 'Tidewhisper Sandcastle', item_name: 'pearl', facility_count: 1, busy_units: 1, crew: 0 },
        ],
        roster_routes: [
            { member: 0, item: 'brick', facility: 'Chimney Kiln', station: null, jobs: [['', 0.4]], visits: 10, job_rate: 10, walking: 0.2, local_plots: 0 },
            { member: 1, item: 'iron_ore', facility: 'Mine', station: 'Mine', jobs: [['', 0.8]], visits: 0, job_rate: 0, walking: 0, local_plots: 0 },
        ],
        hauling_staffing: [[0, 0.3], [2, 0.5]],
        movement_staffing: [[0, 0.2]],
        mobile_work: [['brick', 'Chimney Kiln', 0, 10, false]],
        assumed_aniimo: [[2, 'Water', 3, 1, null]],
        roster_workload: [2.6, 0.8, 1.0],
        schedule_sources: [{ id: 'brick', hauling_seconds: [10, 0, 12] }],
        roster_dispatch: {
            'Kiln|brick|Hauling': [{ member: 0, share: 1, travel_seconds: 10 }],
            'Mine|iron_ore|Production': [{ member: 1, share: 1, travel_seconds: 6 }],
        },
        comparison_seed: {
            keys: ['staff:Heat Furnace:owned:0#0', 'rate:brick__byowned:0#0'],
            values: [1, 0.6],
        },
    };
    const expanded = expandRosterPlan(collapsedPlan, map);
    assert.deepEqual(expanded.staffing, [['Heat Furnace', 0, 1], ['Cooling Unit', 3, 1]]);
    assert.deepEqual(expanded.roster_posts, [['Mine', 1, 1]]);
    assert.deepEqual(expanded.workplace_anchors, [[1, 1]]);
    assert.deepEqual(expanded.coin_items.map(s => [s.crew, s.facility_count]), [[0, 1]]);
    assert.deepEqual(expanded.assumed_aniimo, [[3, 'Water', 3, 1, null]]);
    assert.equal(expanded.roster_workload.length, 4);
    assert.ok(Math.abs(expanded.roster_workload[0] - 2.0) < 1e-9);
    assert.ok(Math.abs(expanded.roster_workload[1] - 0.8) < 1e-9);
    assert.ok(Math.abs(expanded.roster_workload[2] - 0.6) < 1e-9);
    assert.ok(Math.abs(expanded.roster_workload[3] - 1.0) < 1e-9);
    assert.deepEqual(expanded.schedule_sources[0].hauling_seconds, [0, 0, 10, 12]);
    assert.deepEqual(expanded.roster_dispatch['Kiln|brick|Hauling'], [
        { member: 0, share: 0.5, travel_seconds: 10 },
        { member: 2, share: 0.5, travel_seconds: 10 },
    ]);
    assert.equal(expanded.hauling_staffing.find(([m]) => m === 3)?.[1], 0.5);
    assert.ok(expanded.roster_workload[2] + expanded.hauling_staffing.filter(([m]) => m === 2).reduce((s, [, v]) => s + v, 0) <= 1.0 + 1e-9);
});

test('lossless WASM solve and expand round-trip on collapsible roster', () => {
    const input = {
        currency: 'coins',
        aniimo: 'roster',
        always_running: true,
        facilities: {
            Farmland: [{ count: 2, level: 1 }],
            'Carousel Mill': [{ count: 1, level: 1 }],
        },
        modules: { ecological_module: 0, kitchen_module: 0, resource_detector: 0, crafting_module: 0 },
        priorities: ['coins'],
        roster: {
            members: [
                { count: 1, abilities: { Wind: 3, Water: 2, Earth: 2 }, personalities: ['Tenacious'], family: null },
                { count: 1, abilities: { Wind: 3, Water: 2, Earth: 2 }, personalities: ['Tenacious', 'Playful'], family: null },
            ],
            personalities: { 'Carousel Mill': 'Tenacious' },
            movement_seconds: 5,
            hauling_default_seconds: 5,
            dispatch: {},
        },
    };
    const { input: collapsed, map } = collapseRosterInput(input);
    assert.equal(collapsed.roster.members.length, 1);
    assert.equal(collapsed.roster.members[0].count, 2);

    const solve = (inp) => {
        const j = JSON.stringify(inp);
        const prob = JSON.parse(pkg.exact_problem(j, '{}'));
        const sol = highs.solve(prob.lp, { mip_rel_gap: 0, mip_abs_gap: 0, mip_feasibility_tolerance: 1e-9 });
        const values = Array.from({ length: prob.variables }, (_, i) => sol.Columns['x' + i]?.Primal ?? 0);
        return JSON.parse(pkg.exact_plan(j, '{}', JSON.stringify({
            values, proven: sol.Status === 'Optimal', bound: sol.ObjectiveValue,
        })));
    };

    const origPlan = solve(input);
    const colPlan = solve(collapsed);
    const expPlan = expandRosterPlan(colPlan, map);
    assert.ok(origPlan.success && expPlan.success);
    assert.ok(Math.abs(origPlan.rate_per_second - expPlan.rate_per_second) < 1e-9);
    assert.equal(expPlan.roster_workload.length, origPlan.roster_workload.length);
    for (let m = 0; m < input.roster.members.length; m++) {
        assert.ok(expPlan.roster_workload[m] <= input.roster.members[m].count + 1e-7);
    }
});

test('expandRosterPlan avoids count:0 fallbacks, keeps remCap >= 0, respects routes capacity, and splits hauling_seconds', () => {
    const input = {
        aniimo: 'roster',
        roster: {
            members: [
                { count: 0, abilities: { Earth: 3, Hauling: 2 }, personalities: [], family: null },
                { count: 1, abilities: { Earth: 3, Hauling: 2 }, personalities: [], family: null },
                { count: 2, abilities: { Earth: 3, Hauling: 2 }, personalities: [], family: null },
                { count: 1, abilities: { Earth: 3, Hauling: 2 }, personalities: [], family: null },
            ],
            personalities,
            movement_by_member: {},
            dispatch: {},
        },
    };
    const { map } = collapseRosterInput(input);
    assert.deepEqual(map.groups, [[0, 1, 2, 3]]);

    const collapsedPlan = {
        staffing: [['Heat Furnace', 0, 1]],
        coin_items: [
            { status: 'producing', facility: 'Farmland', item_name: 'wheat', facility_count: 1, busy_units: 0.4, crew: 0 },
        ],
        roster_routes: [
            { member: 0, item: 'wheat', facility: 'Farmland', station: null, jobs: [['', 1.4]], visits: 5, job_rate: 5, walking: 0, local_plots: 0 },
        ],
        hauling_staffing: [[0, 1.8]],
        fixed_site_jobs: [{ facility: 'Mine', item: 'ore', crew: 0 }],
        assumed_aniimo: [[0, 'Earth', 3, 1, null]],
        schedule_sources: [{ id: 'wheat', hauling_seconds: [12] }],
    };
    const expanded = expandRosterPlan(collapsedPlan, map);

    // count:0 member 0 is never selected by fallbacks or capacity allocation
    assert.equal(expanded.fixed_site_jobs[0].crew, 1);
    assert.equal(expanded.assumed_aniimo[0][0], 1);
    assert.ok(expanded.coin_items.every(s => s.crew !== 0));
    assert.ok(expanded.roster_routes.every(r => r.member !== 0));

    // hasRoutes coin_items respects member 1 already staffed on Heat Furnace (1/1 used) and picks member 2
    assert.equal(expanded.coin_items[0].crew, 2);

    // greedy cap never pushes any member above count
    const workByMember = [0, 0, 0, 0];
    for (const [, m, share] of expanded.staffing) workByMember[m] += share;
    for (const r of expanded.roster_routes) workByMember[r.member] += (r.jobs || []).reduce((s, [, t]) => s + t, 0) + (r.walking || 0);
    for (const [m, share] of expanded.hauling_staffing) workByMember[m] += share;
    for (let m = 0; m < input.roster.members.length; m++) {
        assert.ok(input.roster.members[m].count - workByMember[m] >= -1e-9, `member ${m} exceeded count`);
    }
    assert.equal(workByMember[0], 0);

    // schedule_sources[].hauling_seconds splits proportionally by haulWork (0.6 vs 1.0 -> 4.5, 7.5)
    const hs = expanded.schedule_sources[0].hauling_seconds;
    assert.equal(hs[0], 0);
    assert.equal(hs[1], 0);
    assert.ok(Math.abs(hs[2] - 4.5) < 1e-9);
    assert.ok(Math.abs(hs[3] - 7.5) < 1e-9);
});
