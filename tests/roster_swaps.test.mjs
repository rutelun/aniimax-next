import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import { sharedJobs } from '../web/roster-swap-model.js';
import { fixedPosts, addPostConstraints } from '../web/roster-fixed-posts.js';
import { allowedForm, buildAllProposals, catalogProfiles, neededSwapTraits, pickCatalogCandidates, replacementTraits, scanSwaps, swapProposals, swappedTeam } from '../web/roster-swaps.js';
import { renderRosterSwaps, renderRosterSwapDialog, applyRosterSwapToList } from '../web/roster-swap-cards.js';

const wasm = new URL('../web/pkg/aniimax_bg.wasm', import.meta.url);

const station = (facility, item_name, busy_units, crew = null, electric_level = null) => ({
    facility, item_name, busy_units, crew, electric_level, cycle_time: 20, facility_count: 1, status: 'producing',
});

const plan = {
    coin_items: [
        station('Mine', 'ore', 1, 0),
        station('Farmland', 'berry', 0.5),
        station('Jar', 'jam', 0.25, null, 2),
        station('Bench', 'planks', 0.5),
    ],
    roster_routes: [],
    staffing: [['Generator', 3, 1]],
    assumed_aniimo: [],
};

const policy = [0, 1, 2, 3].map(member => ({ member, share: 0.25 }));
const input = {
    roster: {
        members: policy.map(() => ({ count: 1 })),
        dispatch: Object.fromEntries(
            ['Mine|ore|Production', 'Jar|jam|Production', 'Bench|planks|Production', 'Farmland|berry|Production',
                'Farm|berry|Water', 'Jar|jam|Hauling'].map(key => [key, policy])
        ),
    },
};

test('find partial production only and remove occupied workers from every choice', () => {
    const draft = { ...plan, coin_items: [station('Mine', 'ore', 0.3, 0)] };
    const jobs = sharedJobs(input, [draft, plan]);
    assert.deepEqual(jobs.map(j => j.recipe), ['jam', 'planks']);
    assert.deepEqual(jobs.map(j => j.workers.map(e => e.member)), [[1, 2], [1, 2]]);
});

test('hold the measured rate and staffed post inside each counterfactual solve', () => {
    const model = {
        variable_keys: ['rate:ore__byowned:0#0', 'rate:ore__byowned:1#0', 'staff:Generator:owned:3#0'],
        recipe_options: [[0, 'ore', 'Mine', null, false], [1, 'ore', 'Mine', null, false]],
    };
    const rows = [];
    assert.ok(addPostConstraints(model, fixedPosts(plan), rows));
    assert.match(rows[0], /x0 >= 0\.05$/);
    assert.match(rows[1], /x2 >= 1$/);
    assert.equal(addPostConstraints({ ...model, recipe_options: [] }, fixedPosts(plan), []), false);
});

test('keep the occupied site when another site of the same recipe has free batches', () => {
    const step = { ...station('Bench', 'planks', 1.4), facility_count: 2 };
    const mixed = {
        ...plan,
        coin_items: [step],
        roster_routes: [0, 1].map(member => ({
            member, item: 'planks', facility: 'Bench', jobs: [['', member === 0 ? 1 : 0.4]], job_rate: (member === 0 ? 1 : 0.4) / 20,
        })),
    };
    const held = fixedPosts(mixed);
    assert.deepEqual([...held.locked.get('Bench|planks|Production')], [[0, { count: 1, rate: 0.05 }]]);
    assert.deepEqual(sharedJobs(input, [mixed])[0].workers.map(e => e.member), [1, 2]);
});

test('Prismana can take either form, other forms can only take a non-Prismana replacement', () => {
    assert.deepEqual(
        [allowedForm(true, true), allowedForm(true, false), allowedForm(false, false), allowedForm(false, true)],
        [true, true, true, false]
    );
});

test('a replacement uses the incoming copy traits and leaves the source roster intact', () => {
    const members = [
        { count: 1, abilities: { Fire: 3 }, personalities: ['Playful'] },
        { count: 2, abilities: { Dark: 4 }, personalities: ['Energetic', 'Practical'] },
    ];
    const next = swappedTeam({ roster: { members } }, { assumed_aniimo: [] }, [{ from: 0, to: 1 }]);
    assert.equal(next.members[0].count, 1);
    assert.deepEqual(next.members[0].personalities, ['Energetic', 'Practical']);
    assert.deepEqual(members[0].personalities, ['Playful']);
});

test('replacementTraits preserves recorded traits and fills open compatible pairs', () => {
    const swapInput = {
        roster: {
            members: [
                { count: 1, abilities: { Dark: 4 }, personalities: ['Instinctive'] },
                { count: 1, abilities: { Dark: 4 }, personalities: [] },
            ],
            personalities: { Cauldron: 'Energetic', Oven: 'Practical' },
        },
    };
    const finalPlan = {
        coin_items: [
            station('Cauldron', 'potion', 1),
            station('Oven', 'pie', 0.5),
        ],
    };
    const recipes = [
        { facility: 'Cauldron', name: 'potion', aniimo: ['Dark', 3] },
        { facility: 'Oven', name: 'pie', aniimo: ['Dark', 2] },
    ];
    const traits = replacementTraits(swapInput, finalPlan, recipes);
    assert.deepEqual(traits[0], ['Instinctive', 'Practical']);
    assert.deepEqual(traits[1], ['Energetic', 'Practical']);
});

test('neededSwapTraits returns only traits required to keep the swap income', () => {
    assert.deepEqual(
        neededSwapTraits(['Energetic', 'Practical', 'Faithful', 'Playful'], () => 300, 300),
        []
    );
    assert.deepEqual(
        neededSwapTraits(
            ['Energetic', 'Practical', 'Faithful', 'Playful'],
            trial => trial.includes('Faithful') ? 300 : 100,
            300
        ),
        ['Faithful']
    );
    assert.deepEqual(
        neededSwapTraits(
            ['Energetic', 'Practical', 'Faithful', 'Playful'],
            trial => trial.includes('Energetic') && trial.includes('Playful') ? 300 : 250,
            300
        ),
        ['Energetic', 'Playful']
    );
});

function fakeNode(tag) {
    const attrs = new Map();
    const classes = new Set();
    return {
        tagName: tag.toUpperCase(),
        _className: '',
        get className() { return this._className; },
        set className(v) {
            this._className = v;
            classes.clear();
            for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
        },
        classList: {
            add(c) { classes.add(c); },
            has(c) { return classes.has(c); },
        },
        title: '',
        textContent: '',
        hidden: false,
        children: [],
        get childNodes() { return this.children; },
        setAttribute(name, value) { attrs.set(name, String(value)); },
        getAttribute(name) { return attrs.get(name); },
        append(...items) { this.children.push(...items); },
        replaceChildren(...items) { this.children = [...items]; },
    };
}

test('renderRosterSwaps renders flat hex tiles with concise needed trait letters', () => {
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: fakeNode };
    try {
        const grid = fakeNode('div');
        const section = fakeNode('section');
        section.querySelector = selector => selector === '#roster-swaps-grid' ? grid : null;

        const members = [
            { name: 'Magmarex', photo: 'https://cdn.example/UI_PetHead_1.webp', prismana: true },
            { name: 'Royalby', photo: '', prismana: false },
        ];
        renderRosterSwaps(section, { rows: [] }, members, s => s, n => String(n));
        assert.equal(section.hidden, true);
        assert.equal(grid.children.length, 0);

        const report = {
            rows: [
                { from: 0, to: 1, gain: 675.4, hour: 297893.1, traits: [] },
                { from: 0, to: 1, gain: 96.8, hour: 297315.0, traits: ['Faithful', 'Playful'] },
            ],
        };
        const tr = s => ({ 'Home Coins/hour': 'Монеты дома/ч', Faithful: 'Верный', Playful: 'Игривый' }[s] ?? s);
        renderRosterSwaps(section, report, members, tr, n => String(n));
        assert.equal(section.hidden, false);
        assert.equal(grid.children.length, 2);

        const [first, second] = grid.children;
        assert.equal(first.tagName, 'DIV');
        assert.equal(first.className, 'roster-swap');
        // No traits badge when none are needed: [from, arrow, to, gain]
        assert.equal(first.children.length, 4);
        assert.equal(first.children[0].className, 'production-portrait prismana');
        const img = first.children[0].children[0].children[1];
        assert.equal(img.className, 'game-head');
        assert.equal(img.referrerPolicy, 'no-referrer');
        img.onload();
        assert.equal(img.classList.has('loaded'), true);
        assert.equal(first.children[3].textContent, '+675');

        // Concise trait letters when traits are needed: [from, arrow, to, traits, gain]
        assert.equal(second.children.length, 5);
        assert.equal(second.children[3].className, 'roster-swap-traits');
        assert.equal(second.children[3].textContent, 'FP');
        assert.equal(second.children[3].title, 'Верный (F), Игривый (P)');
        assert.equal(second.children[4].textContent, '+97');

        // Unassigning / benching a worker (to: null) renders cleanly without a target portrait
        renderRosterSwaps(section, { rows: [{ from: 0, to: null, gain: 250, hour: 298000, traits: [] }] }, members, tr, n => String(n));
        assert.equal(grid.children.length, 1);
        assert.equal(grid.children[0].children[2].className, 'roster-swap-remove');
        assert.equal(grid.children[0].children[3].textContent, '+250');
    } finally {
        globalThis.document = previousDocument;
    }
});

test('swapProposals includes unassigning (to: null) and multi-copy workers, and swappedTeam preserves indices', () => {
    const members = [
        { count: 1, abilities: { Fire: 4 }, personalities: [] },
        { count: 2, abilities: { Fire: 2 }, personalities: [] },
        { count: 1, abilities: { Dark: 4 }, personalities: [] },
    ];
    const swapInput = { roster: { members } };
    const finalPlan = { rate_per_second: 1, coin_items: [], roster_routes: [], staffing: [], assumed_aniimo: [[3, 'Wind', 3, 1, null]] };
    const rows = [{ key: 'Kiln|ore|Production', member: 0, fits: { current: { status: 'Optimal', hour: 4000 } } }];
    const recipes = [{ facility: 'Kiln', name: 'ore', aniimo: ['Fire', 2] }];
    const proposals = swapProposals(rows, swapInput, finalPlan, recipes, [false, false, false]);
    assert.ok(proposals.some(p => p.from === 1 && p.to === null));
    assert.ok(proposals.some(p => p.from === 1 && p.to === 2));

    const benched = swappedTeam(swapInput, finalPlan, [{ from: 1, to: null }]);
    assert.equal(benched.members[1].count, 1);
    assert.equal(benched.expanded[3].assumed, true);
    const shifted = swappedTeam(swapInput, finalPlan, [{ from: 1, to: 2 }]);
    assert.equal(shifted.members[1].count, 1);
    assert.equal(shifted.members[2].count, 2);
    assert.equal(shifted.expanded[3].assumed, true);
});

test('addPostConstraints skips posts for unlocked swap members only', () => {
    const model = {
        variable_keys: ['rate:ore__byowned:0#0', 'rate:ore__byowned:1#0', 'staff:Generator:owned:3#0'],
        recipe_options: [[0, 'ore', 'Mine', null, false], [1, 'ore', 'Mine', null, false]],
    };
    const rows = [];
    assert.ok(addPostConstraints(model, fixedPosts(plan), rows, new Set([0])));
    assert.equal(rows.length, 1);
    assert.match(rows[0], /x2 >= 1$/);
});

test('catalogProfiles enforces Prismana toggle: unused owned allowed, extra copy of used blocked', () => {
    const catalog = [
        { id: 'glameep', name: 'Glameep', abilities: { Grass: 3, Water: 2 } },
        { id: 'crocobask', name: 'Crocobask', abilities: { Grass: 3, Water: 2, Hauling: 3 } },
        { id: 'leafy', name: 'Leafy', abilities: { Grass: 3, Water: 2, Hauling: 3 } },
        { id: 'grizbo-prismana', name: 'Grizbo', form: 'Prismana Form', abilities: { Earth: 4, Dark: 3, Hauling: 4 } },
        { id: 'stellarys-prismana', name: 'Stellarys', form: 'Prismana Form', abilities: { Ice: 3, Dark: 4, Leisure: 4 }, family: '1001' },
        { id: 'thornblade-prismana', name: 'Thornblade', form: 'Prismana Form', abilities: { Grass: 4, Water: 3, Artisanship: 4 } },
    ];
    const members = [
        { count: 1, abilities: { Earth: 4, Dark: 3, Hauling: 4 }, personalities: [] }, // used Prismana
        { count: 1, abilities: { Ice: 3, Dark: 4, Leisure: 4 }, family: '1001', personalities: [] }, // unused Prismana
    ];
    const fakeFinal = { roster_workload: [1.0, 0.0], coin_items: [], roster_routes: [], staffing: [], assumed_aniimo: [] };
    const posts = fixedPosts(fakeFinal);

    const off = catalogProfiles(catalog, members, { final: fakeFinal, posts, includePrismana: false });
    const offIds = off.profiles.map(p => p.catalogId);
    assert.ok(offIds.includes('glameep'));
    assert.ok(offIds.includes('crocobask'));
    assert.ok(!offIds.includes('leafy'), 'deduplicates identical profile into equivalents');
    assert.deepEqual(off.profiles.find(p => p.catalogId === 'crocobask').equivalents.map(e => e.id), ['leafy']);
    // Already-owned unused Prismana IS allowed, tagged with useOwnedUnused
    const idleP = off.profiles.find(p => p.catalogId === 'stellarys-prismana');
    assert.ok(idleP);
    assert.equal(idleP.useOwnedUnused, 1);
    // Already-used Prismana (no free copy) and unowned Prismana are BOTH blocked
    assert.ok(!offIds.includes('grizbo-prismana'));
    assert.ok(!offIds.includes('thornblade-prismana'));
    assert.equal(off.skippedPrismana, 2);

    // When toggle is ON, all Prismana profiles are included
    const on = catalogProfiles(catalog, members, { final: fakeFinal, posts, includePrismana: true });
    assert.equal(on.skippedPrismana, 0);
    assert.ok(on.profiles.some(p => p.catalogId === 'grizbo-prismana'));
    assert.ok(on.profiles.some(p => p.catalogId === 'thornblade-prismana'));

    // swappedTeam with useOwnedUnused never invents an extra Prismana copy
    const team = swappedTeam({ roster: { members } }, fakeFinal, { remove: [0], add: idleP });
    assert.equal(team.members.length, 2);
    assert.equal(team.members[0].count, 0);
    assert.equal(team.members[1].count, 1);
    assert.equal(team.addedIndex, 1);
});

test('buildAllProposals covers consolidation (N->0 and N->1), bottleneck upgrades, and assumed fills', () => {
    const catalog = [
        { id: 'glameep', name: 'Glameep', abilities: { Grass: 3, Water: 2 } },
        { id: 'crocobask', name: 'Crocobask', abilities: { Grass: 3, Water: 2, Hauling: 3 } },
        { id: 'thornblade-prismana', name: 'Thornblade', form: 'Prismana Form', abilities: { Grass: 4, Water: 3, Artisanship: 4 } },
        { id: 'grizbo-prismana', name: 'Grizbo', form: 'Prismana Form', abilities: { Earth: 4, Dark: 3, Hauling: 4 } },
        { id: 'gracewing', name: 'Gracewing', abilities: { Wind: 3, Leisure: 3 }, family: '1023' },
        { id: 'somniwing', name: 'Somniwing', abilities: { Grass: 4, Wind: 3, Leisure: 4 }, family: '1023' },
    ];
    const members = [
        { count: 1, abilities: { Water: 3, Leisure: 3 }, family: '1017', personalities: [] }, // Panpanta 10%
        { count: 1, abilities: { Grass: 3, Leisure: 3 }, family: '1021', personalities: [] }, // Irisal 30%
        { count: 1, abilities: { Grass: 3, Water: 2 }, family: null, personalities: [] },     // Glameep 11%
        { count: 1, abilities: { Earth: 3, Hauling: 3 }, family: null, personalities: [] },   // Bailite 100% on Mine
    ];
    const recipes = [
        { facility: 'Farmland', name: 'quick_agave', jobs: [['Sowing', 'Grass', 1], ['Watering', 'Water', 1]] },
        { facility: 'Mine', name: 'rock', aniimo: ['Earth', 1] },
        { facility: 'Floral Windmill', name: 'quick_scales', aniimo: ['Leisure', 3], family: '1023' },
    ];
    const finalPlan = {
        rate_per_second: 100,
        coin_items: [station('Mine', 'rock', 1, 3)],
        roster_routes: [
            { member: 0, facility: 'Farmland', item: 'quick_agave', job_rate: 1, jobs: [['Watering', 0.08]], walking: 0.02 },
            { member: 1, facility: 'Farmland', item: 'quick_agave', job_rate: 1, jobs: [['Sowing', 0.25]], walking: 0.05 },
            { member: 2, facility: 'Farmland', item: 'quick_agave', job_rate: 1, jobs: [['Watering', 0.09]], walking: 0.02 },
        ],
        staffing: [],
        assumed_aniimo: [[4, 'Leisure', 3, 125, '1023']],
        roster_workload: [0.10, 0.30, 0.11, 1.0, 1.0],
    };
    const swapInput = { roster: { members, personalities: {}, environment: {} } };

    // With Prismana OFF: proposes Panpanta + Irisal -> UNASSIGN, Panpanta + Irisal -> Glameep/Crocobask, and + -> Gracewing (not Legendary Somniwing)
    const off = buildAllProposals([], swapInput, finalPlan, recipes, catalog, { includePrismana: false });
    assert.ok(off.proposals.some(p => p.kind === 'consolidate' && p.add === null && p.remove.includes(0) && p.remove.includes(1)));
    assert.ok(off.proposals.some(p => p.kind === 'consolidate' && p.add?.catalogId === 'glameep' && p.remove.includes(0) && p.remove.includes(1)));
    assert.ok(off.proposals.some(p => p.kind === 'fill' && p.remove.length === 0 && p.add?.catalogId === 'gracewing' && p.unlockPosts.includes(4)));
    assert.ok(!off.proposals.some(p => p.add?.prismana || p.add?.legendary));

    // With Prismana ON: also proposes Bailite -> Grizbo Prismana (unlocking fixed post 3), triple merge -> Thornblade Prismana, and + -> Somniwing
    const on = buildAllProposals([], swapInput, finalPlan, recipes, catalog, { includePrismana: true });
    assert.ok(on.proposals.some(p => p.kind === 'upgrade' && p.remove[0] === 3 && p.add?.catalogId === 'grizbo-prismana' && p.unlockPosts.includes(3)));
    assert.ok(on.proposals.some(p => p.kind === 'consolidate' && p.remove.length === 3 && p.add?.catalogId === 'thornblade-prismana'));
    assert.ok(on.proposals.some(p => p.kind === 'fill' && p.remove.length === 0 && p.add?.catalogId === 'somniwing' && p.unlockPosts.includes(4)));
});

test('renderRosterSwaps renders multi-source consolidations, catalog equivalents, add-fill, and hidden Prismana hint', () => {
    const previousDocument = globalThis.document;
    globalThis.document = { createElement: fakeNode };
    try {
        const grid = fakeNode('div');
        const empty = fakeNode('p');
        const unit = fakeNode('span');
        const toggleLabel = fakeNode('span');
        const section = fakeNode('section');
        section.querySelector = selector => ({
            '#roster-swaps-grid': grid,
            '#roster-swaps-empty': empty,
            '#roster-swaps-unit': unit,
            '#roster-swaps-prismana-label': toggleLabel,
        })[selector] ?? null;

        const members = [
            { name: 'Panpanta', photo: '', prismana: false },
            { name: 'Irisal', photo: '', prismana: false },
        ];
        // Hidden Prismana state keeps section visible with empty hint
        renderRosterSwaps(section, { rows: [], skippedPrismana: 5, includePrismana: false }, members, s => s, n => String(n));
        assert.equal(section.hidden, false);
        assert.equal(empty.hidden, false);

        // Rich cards: multi-source consolidation, add-fill with equivalents
        const report = {
            rows: [
                {
                    kind: 'consolidate', from: 0, fromList: [0, 1], to: null,
                    target: { catalogId: 'crocobask', name: 'Crocobask', prismana: false, equivalents: [{ id: 'leafy', name: 'Leafy', prismana: false }] },
                    gain: 0, hour: 10000, savedSlots: 1, filledAssumed: 0, peakLoad: 0.53, traits: [],
                },
                {
                    kind: 'fill', from: null, fromList: [], to: null,
                    target: { catalogId: 'somniwing', name: 'Somniwing', prismana: false, equivalents: [] },
                    gain: 3390, hour: 13390, savedSlots: 0, filledAssumed: 1, peakLoad: null, traits: ['Nimble'],
                },
            ],
            skippedPrismana: 0,
            includePrismana: false,
        };
        renderRosterSwaps(section, report, members, s => s, n => String(n), 'hour', { portraitOf: id => `https://cdn/${id}.webp` });
        assert.equal(section.hidden, false);
        assert.equal(empty.hidden, true);
        assert.equal(grid.children.length, 2);

        const [mergeCard, fillCard] = grid.children;
        assert.equal(mergeCard.children[0].className, 'roster-swap-group');
        assert.equal(mergeCard.children[0].children.length, 2);
        assert.ok(mergeCard.children.some(c => c.className === 'roster-swap-equiv' && c.textContent === '+1'));
        assert.ok(mergeCard.children.some(c => c.className === 'roster-swap-slots' && c.textContent === '-1 Aniimo'));

        assert.equal(fillCard.children[0].className, 'roster-swap-add');
        assert.ok(fillCard.children.some(c => c.className === 'roster-swap-traits' && c.textContent === 'N'));
        assert.ok(fillCard.children.some(c => c.className === 'roster-swap-gain' && c.textContent === '+3390'));
    } finally {
        globalThis.document = previousDocument;
    }
});

test('swappedTeam with activeCounts keeps benched Unassigned workers off the homeland during consolidation', () => {
    const members = [
        { count: 1, abilities: { Water: 3, Leisure: 3 }, personalities: [] }, // Panpanta (active)
        { count: 1, abilities: { Grass: 3, Leisure: 3 }, personalities: [] }, // Irisal (active)
        { count: 1, abilities: { Grass: 3, Water: 2 }, personalities: [] },   // Glameep (active)
        { count: 1, abilities: { Water: 2, Dark: 3 }, personalities: [] },    // Stellarys Rainfall (Unassigned)
    ];
    const team = swappedTeam(
        { roster: { members } },
        { assumed_aniimo: [] },
        { remove: [0, 1], add: null },
        [],
        { activeCounts: [1, 1, 1, 0] }
    );
    assert.deepEqual(team.members.map(m => m.count), [0, 0, 1, 0]);
});

test('applyRosterSwapToList handles add, 1->1, N->1, N->remove, and owned unused Prismana', () => {
    const catalogEntries = [
        { id: 'somniwing', name: 'Somniwing', abilities: { Grass: 4, Wind: 3, Leisure: 4 }, family: '1023' },
        { id: 'sherro-prismana', name: 'Sherro', form: 'Prismana Form', abilities: { Earth: 4, Artisanship: 4 } },
        { id: 'glameep', name: 'Glameep', abilities: { Grass: 3, Water: 2 } },
        { id: 'leafy', name: 'Leafy', abilities: { Grass: 3, Water: 2 } },
    ];
    const baseRoster = [
        { name: 'Panpanta', count: 1, abilities: { Water: 3 }, personalities: [null, null, null, null, null], family: null, catalogId: 'panpanta' },
        { name: 'Irisal', count: 1, abilities: { Grass: 3 }, personalities: [null, null, null, null, null], family: null, catalogId: 'irisal' },
        { name: 'Sherro', count: 2, abilities: { Earth: 3, Artisanship: 3 }, personalities: [null, null, null, null, null], family: null, catalogId: 'sherro' },
        { name: 'Stellarys (Prismana Form)', count: 1, abilities: { Dark: 4, Ice: 3 }, personalities: [null, null, null, null, null], family: '1001', catalogId: 'stellarys-prismana' },
    ];
    const baseSlots = [0, 1, 2, 2, 3];

    // 1. Add (+ -> Somniwing with Nimble)
    const added = applyRosterSwapToList(baseRoster, baseSlots, {
        from: null, fromList: [], to: null,
        target: { catalogId: 'somniwing', name: 'Somniwing', prismana: false, equivalents: [], useOwnedUnused: null },
        traits: ['Nimble'],
    }, { catalogEntries });
    assert.equal(added.roster.length, 5);
    assert.equal(added.roster[4].catalogId, 'somniwing');
    assert.ok(added.roster[4].personalities.includes('Nimble'));
    assert.equal(added.rosterSlots[5], 4);

    // 2. Replace 1 copy of a count:2 stack (Sherro -> Sherro Prismana with Judicious)
    const upgraded = applyRosterSwapToList(baseRoster, baseSlots, {
        from: 2, fromList: [2], to: null,
        target: { catalogId: 'sherro-prismana', name: 'Sherro (Prismana Form)', prismana: true, equivalents: [], useOwnedUnused: null },
        traits: ['Judicious'],
    }, { catalogEntries });
    assert.equal(upgraded.roster[2].count, 1);
    assert.equal(upgraded.roster[4].catalogId, 'sherro-prismana');
    assert.ok(upgraded.roster[4].personalities.includes('Judicious'));
    assert.equal(upgraded.rosterSlots[2], 4, 'placed in the freed Sherro slot');
    assert.equal(upgraded.rosterSlots[3], 2, 'kept second Sherro copy in its slot');

    // 3. Merge N -> 1 with chosen equivalent (Panpanta + Irisal -> Leafy)
    const merged = applyRosterSwapToList(baseRoster, baseSlots, {
        from: 0, fromList: [0, 1], to: null,
        target: { catalogId: 'glameep', name: 'Glameep', prismana: false, equivalents: [{ id: 'leafy', name: 'Leafy', prismana: false }], useOwnedUnused: null },
        traits: [],
    }, { catalogEntries, chosenCatalogId: 'leafy' });
    assert.equal(merged.roster.length, 3);
    assert.equal(merged.roster[2].catalogId, 'leafy');
    assert.equal(merged.rosterSlots[0], 2, 'replacement occupies first removed slot');
    assert.equal(merged.rosterSlots[1], null, 'second removed slot cleared');
    assert.equal(merged.rosterSlots[2], 0, 'shifted Sherro index down');

    // 4. Remove N -> ✕
    const dropped = applyRosterSwapToList(baseRoster, baseSlots, {
        from: 0, fromList: [0, 1], to: null, target: null, traits: [],
    }, { catalogEntries });
    assert.equal(dropped.roster.length, 2);
    assert.deepEqual(dropped.rosterSlots, [null, null, 0, 0, 1]);

    // 5. Owned unused Prismana: never duplicates, updates traits in place and removes source
    const reused = applyRosterSwapToList(baseRoster, baseSlots, {
        from: 0, fromList: [0], to: 3,
        target: { catalogId: 'stellarys-prismana', name: 'Stellarys (Prismana Form)', prismana: true, equivalents: [], useOwnedUnused: 3 },
        traits: ['Faithful'],
    }, { catalogEntries });
    assert.equal(reused.roster.length, 3);
    assert.equal(reused.roster[2].catalogId, 'stellarys-prismana');
    assert.equal(reused.roster[2].count, 1);
    assert.ok(reused.roster[2].personalities.includes('Faithful'));
});

test('renderRosterSwaps button click triggers onSelect and renderRosterSwapDialog switches equivalents', () => {
    const previousDocument = globalThis.document;
    const interactiveNode = tag => {
        const listeners = new Map();
        const node = fakeNode(tag);
        node.addEventListener = (type, fn) => { listeners.set(type, fn); };
        node.click = () => { listeners.get('click')?.(); };
        return node;
    };
    globalThis.document = { createElement: interactiveNode };
    try {
        const grid = interactiveNode('div');
        const section = interactiveNode('section');
        section.querySelector = s => ({ '#roster-swaps-grid': grid })[s] ?? null;
        let selected = null;
        const report = {
            rows: [{
                kind: 'consolidate', from: 0, fromList: [0, 1], to: null,
                target: { catalogId: 'glameep', name: 'Glameep', prismana: false, equivalents: [{ id: 'leafy', name: 'Leafy', prismana: false }] },
                gain: 0, hour: 10000, savedSlots: 1, filledAssumed: 0, peakLoad: 0.5, traits: [],
            }],
            skippedPrismana: 0,
            includePrismana: false,
        };
        const members = [
            { name: 'Panpanta', photo: '', prismana: false },
            { name: 'Irisal', photo: '', prismana: false },
        ];
        renderRosterSwaps(section, report, members, s => s, n => String(n), 'day', {
            onSelect: (row, details) => { selected = { row, details }; },
        });
        const card = grid.children[0];
        assert.equal(card.tagName, 'BUTTON');
        assert.equal(card.type, 'button');
        assert.equal(card.getAttribute('aria-haspopup'), 'dialog');
        card.click();
        assert.ok(selected);

        const body = interactiveNode('div');
        let chosen = null;
        const init = renderRosterSwapDialog(body, selected.row, selected.details, {
            translate: s => s,
            onChoose: (id, name) => { chosen = { id, name }; },
        });
        assert.equal(init.catalogId, 'glameep');
        const choiceBox = body.children.find(c => c.className === 'roster-swap-dialog-choices');
        assert.ok(choiceBox);
        const choiceButtons = choiceBox.children[1].children;
        assert.equal(choiceButtons.length, 2);
        choiceButtons[1].click();
        assert.deepEqual(chosen, { id: 'leafy', name: 'Leafy' });
        assert.equal(choiceButtons[1].getAttribute('aria-pressed'), 'true');
        assert.equal(choiceButtons[0].getAttribute('aria-pressed'), 'false');
    } finally {
        globalThis.document = previousDocument;
    }
});

test('scanSwaps rejects consolidation proposals that degrade crop regrowth peaks past 21 s', { skip: !fs.existsSync(wasm) }, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({ module: fs.readFileSync(wasm) });
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const { buildReactiveDispatch, measuredDispatchWork } = await import('../web/reactive-dispatch.js');
    const { cropPeakInput, selectCropPeakTeam } = await import('../web/crop-peaks.js');
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const crop = 'premium_wheat', facility = 'Farmland';
    const members = [
        { count: 1, abilities: { Grass: 2, Earth: 3, Water: 2, Dark: 3, Hauling: 3 }, personalities: [], family: null },
        { count: 1, abilities: { Earth: 3, Hauling: 3 }, personalities: [], family: null },
    ];
    const dispatch = {
        [`${facility}|${crop}|Grass`]: [{ member: 0, share: 1, travel_seconds: 3 }],
        [`${facility}|${crop}|Earth`]: [{ member: 0, share: 0.5, travel_seconds: 3 }, { member: 1, share: 0.5, travel_seconds: 3 }],
        [`${facility}|${crop}|Water`]: [{ member: 0, share: 1, travel_seconds: 3 }],
        [`${facility}|${crop}|Dark`]: [{ member: 0, share: 1, travel_seconds: 3 }],
        [`${facility}|${crop}|Hauling`]: [{ member: 0, share: 0.5, travel_seconds: 3 }, { member: 1, share: 0.5, travel_seconds: 3 }],
    };
    const input = {
        currency: 'coins', always_running: true, always_running_recipes: [crop], restrict_to_checked_recipes: true,
        exclude: recipes.map(r => r.name).filter(n => n !== crop),
        fixed_homeland: { groups: [{ facility, count: 16, level: 6, lit: false, powered: false }], climate: {}, generators: 0 },
        aniimo: 'roster', priorities: ['coins'],
        roster: { members, environment: {}, residents: [], dispatch, movement_seconds: 5 },
    };
    const payload = JSON.stringify(input);
    const model = JSON.parse(pkg.exact_problem(payload, '{}'));
    const sol = highs.solve(model.lp);
    assert.equal(sol.Status, 'Optimal');
    const values = model.variable_keys.map((_, v) => sol.Columns['x' + v]?.Primal ?? 0);
    const final = JSON.parse(pkg.exact_plan(payload, '{}', JSON.stringify({ values, proven: true, bound: sol.ObjectiveValue, verify_only: true })));
    assert.equal(final.success, true, final.error);
    // Spread 16 plots far enough so 2 workers finish <21s while 1 worker alone exceeds 21s.
    const sites = Array.from({ length: 16 }, (_, i) => ({
        facility, crop, x: (i % 4) * 14, y: Math.floor(i / 4) * 14, w: 2, h: 2, cycle: 1800, batchWeight: 20,
    }));
    const map = { storages: [{ x: 25, y: 25, w: 2, h: 2 }], pieces: sites.map(s => ({ members: [s] })) };
    const m0 = measuredDispatchWork(final, dispatch, recipes);
    const peaks = selectCropPeakTeam(cropPeakInput({
        layout: map, recipes, members, busy: final.roster_workload, permanent: [0, 0], routes: final.roster_routes, delivery: m0.delivery, limit: 2,
    }));
    // Force a tight baseline completion target so dropping worker 1 degrades regrowth timing.
    final.crop_peaks = { ...peaks, targetSeconds: 21, completion: Math.min(peaks.completion, 18) };
    final.continuous_site_counts = { [crop]: 16 };
    final.comparison_goals = { floors: [], currency: 'coins' };
    const report = scanSwaps(pkg, highs, {
        input, final, draft: final, map, prismana: [false, false], catalog: [], includePrismana: false,
    }, []);
    assert.ok(report.rows.every(r => r.kind !== 'consolidate'), 'does not propose consolidation when crop peak regrowth degrades');
});
