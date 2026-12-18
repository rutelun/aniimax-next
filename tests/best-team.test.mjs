import {productionTeamJobs} from '../web/production-team-jobs.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { placeBestJobs, recommendBestTeam, pickCatalogEntry, isPrismanaEntry, isLegendaryEntry, shiftImportantTraits, redistributeTeamHauling } from '../web/best-team.js';
import catalog from '../web/aniimo-catalog.json' with { type: 'json' };
import { TASK_SWITCHING } from '../web/task-switching.js';

test('a catalog match shares a shift across different roles and delivery', () => {
    const { shifts, haulingSpare } = recommendBestTeam([
        { ability: 'Grass', level: 2, label: 'Sowing', busy: .25 },
        { ability: 'Earth', level: 3, label: 'Mine', busy: .4 },
    ], .2);
    assert.equal(shifts.length, 1);
    assert.ok(shifts[0].entry);
    assert.equal(shifts[0].abilities.Earth, 3);
    assert.equal(shifts[0].abilities.Hauling, 3);
    assert.deepEqual(new Set(shifts[0].tasks.keys()), new Set(['Mine', 'Sowing', 'Hauling to Storage Units']));
    assert.equal(haulingSpare, .35);
    assert.ok(Math.abs(shifts[0].busy - .85) < 1e-9);
});

test('a full-time resident keeps its own shift and its Leisure family', () => {
    const { shifts } = recommendBestTeam([
        { ability: 'Leisure', level: 4, family: '1019', label: 'Resident', busy: 2 },
        { ability: 'Water', level: 4, label: 'Well', busy: .5 },
    ]);
    assert.equal(shifts.length, 3);
    const residents = shifts.filter(shift => shift.tasks.has('Resident'));
    assert.equal(residents.length, 2);
    assert.ok(residents.every(shift => shift.entry?.family === '1019' && shift.busy === 1 && shift.tasks.size === 1));
});

test('opposite personalities and unmatched roles stay on separate shifts', () => {
    const { shifts } = recommendBestTeam([
        { ability: 'Water', level: 4, label: 'Well', busy: .4, personality: 'Faithful' },
        { ability: 'Water', level: 4, label: 'Workshop', busy: .4, personality: 'Tenacious' },
        { ability: 'Perfumery', level: 5, label: 'Perfume', busy: .1 },
    ]);
    assert.equal(shifts.length, 3);
    assert.ok(shifts.every(shift => shift.tasks.size === 1));
    assert.equal(shifts.find(shift => shift.tasks.has('Perfume')).entry, undefined);
});

test('walking consumes shift time before delivery and can force an additional worker', () => {
    const jobs = [
        { ability: 'Earth', level: 3, busy: .4, label: 'Mine', siteKey: 'Mine|ore', visitsPerShare: .01 },
        { ability: 'Grass', level: 2, busy: .25, label: 'Sowing', siteKey: 'Farmland|wheat', visitsPerShare: .01 },
    ];
    const layout = distance => ({ pieces: [{ members: [
        { facility: 'Mine', crop: 'ore', x: 0, y: 0, w: 2, h: 2, weight: 1 },
        { facility: 'Farmland', crop: 'wheat', x: distance, y: 0, w: 2, h: 2, weight: 1 },
    ] }] });
    const near = recommendBestTeam(placeBestJobs(jobs, layout(8)), .2);
    const far = recommendBestTeam(placeBestJobs(jobs, layout(240)), .2);
    assert.equal(near.shifts.length, 1);
    assert.ok(near.shifts[0].tasks.get('Walking between jobs') > 0);
    assert.equal(near.shifts[0].tasks.get('Hauling to Storage Units'), .2);
    assert.equal(far.shifts.length, 2);
    assert.ok(far.shifts.every(shift => shift.busy <= 1 + 1e-6));
});

test('Best gives equal farming work to a specialist if another shift can handle deliveries', () => {
    const { shifts } = recommendBestTeam([
        { ability: 'Grass', level: 2, label: 'Sowing', growing: true, visitsPerShare: .01, cropDistance: 8, busy: .3,
            point: [0, 0] },
        { ability: 'Earth', level: 3, label: 'Mine', busy: .6, visitsPerShare: .15, point: [80, 80] },
    ], .2);
    const farmer = shifts.find(shift => shift.tasks.has('Sowing'));
    const courier = shifts.find(shift => shift.tasks.has('Hauling to Storage Units'));
    assert.ok(farmer && courier && farmer !== courier);
    assert.equal(farmer.abilities.Hauling, undefined);
    assert.equal(farmer.busy, .3);
});

test('Best includes diversions to other eligible work without requiring Hauling', () => {
    const { shifts } = recommendBestTeam([
        { ability: 'Fire', level: 3, label: 'Cooking', busy: .25, point: [0, 0], visitsPerShare: .08 },
    ], 0, [{ ability: 'Fire', level: 3, point: [8, 0], rate: .01 }]);
    assert.equal(shifts.length, 1);
    assert.ok(Math.abs(shifts[0].tasks.get(TASK_SWITCHING) - .04) < 1e-9);
    assert.ok(Math.abs(shifts[0].busy - .29) < 1e-9);
});

test('Best keeps frequent crop jobs separate from workshops, even at the same location', () => {
    const point = [0, 0];
    const { shifts } = recommendBestTeam([
        { ability: 'Earth', level: 3, label: 'Mine', busy: .4, point },
        { ability: 'Grass', level: 2, label: 'Sowing', busy: .25, point, growing: true },
    ], .2);
    assert.equal(shifts.length, 2);
    const grower = shifts.find(shift => shift.tasks.has('Sowing'));
    assert.deepEqual([...grower.tasks], [['Sowing', .25]]);
    assert.equal(grower.abilities.Hauling, undefined);
});
test('walking follows weighted transitions rather than a return to the first workplace',()=>{
 const {shifts}=recommendBestTeam([{ability:'Grass',level:2,label:'A',busy:.1,point:[0,0],visitsPerShare:.1},{ability:'Grass',level:2,label:'B',busy:.1,point:[40,0],visitsPerShare:.1}]);
 assert.equal(shifts.length,1);
 assert.ok(Math.abs(shifts[0].tasks.get('Walking between jobs')-.1)<1e-8);
});
test('a flexible whole shift can fill existing spare capacity',()=>{
 const {shifts}=recommendBestTeam([{ability:'Grass',level:2,label:'A',busy:.4},{ability:'Grass',level:2,label:'B',busy:1.2},{ability:'Grass',level:2,label:'C',busy:.4}]);
 assert.equal(shifts.length,2);
});

test('a slower perfume assignment keeps Dewy and the selected personality', () => {
    const {shifts} = recommendBestTeam([
        {ability:'Perfumery', level:1, label:'Incense', busy:.25},
        {ability:'Dark', level:3, label:'Dryer', busy:.25},
        {ability:'Perfumery', level:1, label:'Soap', busy:.25, personality:'Instinctive'},
    ]);
    const incense = shifts.find(shift => shift.tasks.has('Incense'));
    assert.equal(incense.entry.id, 'dewy');
    assert.ok(incense.personalities.has('Energetic'));
    assert.equal(shifts.find(shift => shift.tasks.has('Soap')).entry.id, 'dewy');
    assert.ok(!incense.tasks.has('Soap'));
});

test('a fire worker avoids other open jobs even when their assigned worker is more skilled', () => {
    const {shifts} = recommendBestTeam([
        {ability:'Fire',level:3,label:'Kiln',busy:1},
        {ability:'Artisanship',level:4,minimumLevel:1,label:'Bench',busy:1},
        {ability:'Dark',level:4,minimumLevel:1,label:'Dryer',busy:1},
    ], 1);
    const fire = shifts.find(s => s.tasks.has('Kiln'));
    assert.equal(fire.abilities.Fire, 3);
    assert.ok(!fire.abilities.Artisanship && !fire.abilities.Dark && !fire.abilities.Hauling);
});

test('generator workers lock to Crackle Generator so other manual jobs do not distract them', () => {
    const generator = {ability:'Lightning',level:4,facility:'Crackle Generator',label:'Power',fixed:true,busy:1};
    const light = {ability:'Light',level:4,minimumLevel:1,label:'Light job',busy:1};
    const dark = {ability:'Dark',level:4,minimumLevel:1,label:'Dark job',busy:1};
    const chosen = jobs => recommendBestTeam([generator,...jobs]).shifts.find(s => s.tasks.has('Power'));
    const withDark = chosen([dark,{...light,fixed:true}]);
    assert.equal(withDark.distractions, 0);
    assert.equal(withDark.lockedFacility, 'Crackle Generator');
    const withLight = chosen([light,{...dark,fixed:true}]);
    assert.equal(withLight.distractions, 0);
    assert.equal(withLight.lockedFacility, 'Crackle Generator');
});

test('a continuously fed bench keeps one operator when compatible workers also have other jobs', () => {
    const {shifts}=recommendBestTeam([
        {ability:'Wind',level:4,label:'Pearl Powder',busy:.1},
        {ability:'Artisanship',level:4,label:'Rough Lumber',workstation:true,busy:1},
    ]);
    const operators=shifts.filter(s=>s.tasks.has('Rough Lumber'));
    assert.equal(operators.length,1);
    assert.deepEqual([...operators[0].tasks],[['Rough Lumber',1]]);
});

test('Best selects Hauling 4 for a dedicated courier even when one trip suffices', () => {
    assert.equal(recommendBestTeam([], .8705).shifts[0].abilities.Hauling,4);
});

test('a full-day lumber bench and a bench that changes recipes keep distinct operators through both phases', () => {
    const facility='Woodworking Bench', wood='Rough Lumber', beams='Beams';
    const row=(item,busy)=>({facility,item_name:item,status:'producing',facility_count:Math.ceil(busy),
        busy_units:busy,cycle_time:1,aniimo_tasks:[{ability:'Artisanship',level:4,busy}]});
    const siteJob=(item,rate)=>({item,rate,cycle:1});
    const sites=[{id:'steady',facility,jobs:[siteJob(wood,1)]},
        {id:'switch',facility,jobs:[siteJob(wood,.5),siteJob(beams,.5)]}];
    const plan={coin_items:[row(wood,1.5),row(beams,.5)],recipe_schedule:{
        sites,jobs:[{id:'w',facility,item:wood,batches:129600},{id:'b',facility,item:beams,batches:43200}],
        phases:['w','b'].map(job=>({duration:43200,assignments:[
            {building:'steady',job:'w',batches:43200},{building:'switch',job,batches:43200}]}))}};
    const layout={pieces:[{members:sites.map((s,i)=>({...s,scheduleId:s.id,x:i*4,y:0,w:2,h:2}))}]};
    const jobs=placeBestJobs(productionTeamJobs(plan,[],s=>s.item_name),layout);
    const {shifts}=recommendBestTeam([{ability:'Wind',level:4,label:'Mill',busy:.08},...jobs]);
    for (const [i,site] of sites.entries()) {
        const owners=shifts.filter(s=>s.allocations.some(a=>a.scheduleId===site.id));
        assert.equal(owners.length,1);
        assert.ok(owners[0].allocations.every(a=>a.scheduleId===site.id && a.point[0]===4*i+1));
        assert.deepEqual(owners[0].phaseBusy,[1,1]);
    }
});

test('pickCatalogEntry and bestForm avoid rare Prismana and Legendary forms when normal forms tie', () => {
    for (const [ability, level, family] of [['Fire', 3, null], ['Dark', 3, null], ['Light', 3, null], ['Grass', 3, null], ['Leisure', 3, '1021'], ['Leisure', 3, '1023']]) {
        const picked = pickCatalogEntry(catalog.entries, ability, level, family);
        assert.ok(picked, `${ability} ${level}`);
        assert.equal(isPrismanaEntry(picked), false, `expected non-Prismana for ${ability} ${level}, got ${picked.id}`);
        assert.equal(isLegendaryEntry(picked), false, `expected non-Legendary for ${ability} ${level}, got ${picked.id}`);
        assert.equal(picked.abilities[ability], level);
    }
    const grass4 = pickCatalogEntry(catalog.entries, 'Grass', 4);
    assert.ok(grass4);
    assert.equal(isPrismanaEntry(grass4), false, `expected non-Prismana for Grass 4, got ${grass4.id}`);
    assert.equal(grass4.abilities.Grass, 4);
    const { shifts } = recommendBestTeam([
        { ability: 'Light', level: 3, label: 'Sunlamp', fixed: true, busy: 1 },
        { ability: 'Dark', level: 3, label: 'Dryer', busy: .5 },
    ]);
    assert.ok(shifts.every(s => !isPrismanaEntry(s.entry) && !isLegendaryEntry(s.entry)), `got rare: ${shifts.map(s => s.entry?.id)}`);
});

test('multi-strategy packing preserves shared hauling instead of spawning an extra courier', () => {
    const { shifts } = recommendBestTeam([
        { ability: 'Earth', level: 3, label: 'Mine', busy: .4 },
        { ability: 'Grass', level: 2, label: 'Herb', busy: .2 },
        { ability: 'Fire', level: 3, label: 'Kiln', busy: .4 },
    ], .3);
    assert.equal(shifts.length, 2);
    assert.ok(shifts.some(s => s.tasks.has('Hauling to Storage Units')));
});

test('mapped Best shifts explicitly show shared Hauling on Hauling-capable crop growers while conserving total hauling', () => {
    const dispatch = [
        { ability: 'Hauling', level: 1, point: [40, 0], returnFrom: [44, 0], rate: 0.1 },
    ];
    const { shifts } = recommendBestTeam([
        { ability: 'Earth', level: 3, label: 'Reclaiming · Agave', growing: true, busy: .35, point: [0, 0], visitsPerShare: .05 },
    ], .65, dispatch, { haulingLevel: 4, preferMinimum: true });
    const grower = shifts.find(s => s.tasks.has('Reclaiming · Agave'));
    const courier = shifts.find(s => !s.tasks.has('Reclaiming · Agave'));
    assert.ok(grower && courier, 'expected dedicated courier alongside Hauling-capable grower');
    assert.ok((grower.tasks.get('Hauling to Storage Units') || 0) > .15,
        `expected grower to show explicit Hauling share, got ${grower.tasks.get('Hauling to Storage Units')}`);
    assert.ok((courier.tasks.get('Hauling to Storage Units') || 0) < .65,
        `expected dedicated courier Hauling share to decrease when shared, got ${courier.tasks.get('Hauling to Storage Units')}`);
    const totalHaul = shifts.reduce((s, sh) => s + (sh.tasks.get('Hauling to Storage Units') || 0), 0);
    assert.ok(Math.abs(totalHaul - .65) < 1e-6, `expected conserved hauling 0.65, got ${totalHaul}`);
    assert.ok(shifts.every(s => s.busy <= 1 + 1e-6), 'no shift may exceed 100% busy');
});

test('workshop shift keeps a pure non-Hauling specialist when its spare time cannot save a dedicated courier', () => {
    const dispatch = [
        { ability: 'Hauling', level: 1, point: [20, 0], returnFrom: [24, 0], rate: 0.1 },
    ];
    const { shifts } = recommendBestTeam([
        { ability: 'Fire', level: 4, label: 'Chimney Kiln', workstation: true, busy: .9164, point: [0, 0], visitsPerShare: .02 },
    ], .6908, dispatch, { haulingLevel: 4 });
    const kiln = shifts.find(s => s.tasks.has('Chimney Kiln'));
    assert.ok(kiln);
    assert.equal(kiln.entry?.id, 'sparkelf-prismana', `expected pure Fire 4 Sparkelf, got ${kiln.entry?.id}`);
    assert.equal(kiln.abilities.Hauling, undefined);
    assert.equal(kiln.tasks.get('Hauling to Storage Units'), undefined);
    assert.equal(kiln.tasks.get(TASK_SWITCHING), undefined);
    assert.ok(Math.abs(kiln.busy - .9164) < 1e-9);
});

test('shiftImportantTraits propagates required open-workstation traits to peer mobile workers without touching fixed posts or opposing requirements', () => {
    const plan = {
        coin_items: [
            { facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', status: 'producing', facility_count: 1, busy_units: 0.5519 },
            { facility: 'Simmering Pot', item_name: 'malt_sugar', status: 'producing', facility_count: 1, busy_units: 0.175 },
            { facility: 'Blazing Stove', item_name: 'strawberry_candy', status: 'producing', facility_count: 1, busy_units: 0.35 },
        ],
    };
    const scorch1 = {
        busy: 0.9267,
        abilities: { Fire: 4, Hauling: 4 },
        personalities: new Set(['Practical', 'Tenacious']),
        allocations: [
            { facility: 'Chimney Kiln', ability: 'Fire', busy: 0.5519, personality: 'Practical' },
            { facility: 'Simmering Pot', ability: 'Fire', busy: 0.175, personality: 'Tenacious' },
        ],
    };
    const scorch2 = {
        busy: 0.5773,
        abilities: { Fire: 4, Hauling: 4 },
        personalities: new Set(['Nimble']),
        allocations: [
            { facility: 'Blazing Stove', ability: 'Fire', busy: 0.35, personality: 'Nimble' },
        ],
    };
    const furnace = {
        busy: 1.0,
        abilities: { Fire: 1, Artisanship: 1 },
        personalities: new Set(),
        allocations: [
            { facility: 'Heat Furnace', ability: 'Fire', busy: 1.0, fixed: true },
        ],
    };
    const traits = shiftImportantTraits([scorch1, scorch2, furnace], plan);
    assert.deepEqual(traits[0], ['Practical'], 'Scorchhowl #1 needs Practical for Chimney Kiln');
    assert.deepEqual(traits[1], ['Practical'], 'peer mobile Scorchhowl #2 also needs Practical since it can pick up Chimney Kiln');
    assert.deepEqual(traits[2], [], 'fixed Heat Furnace worker cannot roam to Chimney Kiln');

    // If the peer's own workstation genuinely requires the opposing trait (Nimble on a 90%-loaded
    // Blazing Stove), it must keep Nimble rather than getting an impossible Practical+Nimble pair.
    const tightPlan = {
        coin_items: [
            { facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', status: 'producing', facility_count: 1, busy_units: 0.5519 },
            { facility: 'Blazing Stove', item_name: 'strawberry_candy', status: 'producing', facility_count: 1, busy_units: 0.9 },
        ],
    };
    const tightTraits = shiftImportantTraits([scorch1, scorch2], tightPlan);
    assert.deepEqual(tightTraits[0], ['Practical']);
    assert.deepEqual(tightTraits[1], ['Nimble']);

    // Roster mode (checkAllocPersonality: false): a mobile Fire courier suggested alongside a
    // bottlenecked Chimney Kiln inherits Practical, while a fixed Heat Furnace copy does not.
    const rosterPlan = {
        coin_items: [
            { facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', status: 'producing', facility_count: 1, busy_units: 0.99 },
        ],
    };
    const rosterTraits = shiftImportantTraits([
        { busy: 0.25, abilities: { Fire: 3 }, personalities: ['Practical'], allocations: [{ facility: 'Chimney Kiln', busy: 0.25 }] },
        { busy: 0.4, abilities: { Fire: 3, Hauling: 3 }, personalities: [], allocations: [] },
        { busy: 1.0, abilities: { Fire: 3 }, personalities: ['Practical'], allocations: [{ facility: 'Heat Furnace', busy: 1.0 }] },
    ], rosterPlan, { checkAllocPersonality: false });
    assert.deepEqual(rosterTraits[0], ['Practical']);
    assert.deepEqual(rosterTraits[1], ['Practical']);
    assert.deepEqual(rosterTraits[2], []);

    // Walking duration does not count toward traitBusy (personalities do not speed up walking),
    // and Perfumery shifts intentionally pinned to personality: null do not inherit Instinctive.
    const walkingPlan = {
        coin_items: [
            { facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', status: 'producing', facility_count: 1, busy_units: 0.4 },
            { facility: 'Phonolfactory Table', item_name: 'rose_incense', status: 'producing', facility_count: 1, busy_units: 0.9 },
        ],
    };
    const walkOnly = {
        busy: 0.92,
        abilities: { Fire: 4 },
        personalities: new Set(['Practical']),
        allocations: [
            { facility: 'Chimney Kiln', ability: 'Fire', busy: 0.5, walking: 0.45, personality: 'Practical' },
        ],
    };
    const fastPerfumer = {
        busy: 0.9,
        abilities: { Perfumery: 3 },
        personalities: new Set(['Instinctive']),
        allocations: [
            { facility: 'Phonolfactory Table', ability: 'Perfumery', busy: 0.9, personality: 'Instinctive' },
        ],
    };
    const slowPerfumer = {
        busy: 0.4,
        abilities: { Perfumery: 1 },
        personalities: new Set(),
        allocations: [
            { facility: 'Phonolfactory Table', ability: 'Perfumery', busy: 0.4, personality: null },
        ],
    };
    const walkTraits = shiftImportantTraits([walkOnly, fastPerfumer, slowPerfumer], walkingPlan);
    assert.deepEqual(walkTraits[0], [], 'walking time must not inflate traitBusy over 99%');
    assert.deepEqual(walkTraits[1], ['Instinctive']);
    assert.deepEqual(walkTraits[2], [], 'explicitly non-Instinctive Perfumery shift must not inherit Instinctive');
});

test('redistributeTeamHauling caps TASK_SWITCHING so phaseBusy never exceeds 1 when haul profile has zero/low phases', () => {
    const shifts = [
        {
            busy: 0.45,
            phaseBusy: [0.95, 0.05],
            abilities: { Fire: 4, Hauling: 4 },
            family: null,
            tasks: new Map([['Chimney Kiln', 0.45], ['Hauling to Storage Units', 0.05]]),
            allocations: [
                { ability: 'Fire', busy: 0.45, point: [0, 0], visitsPerShare: 10 },
                { ability: 'Hauling', busy: 0.05 },
            ],
        },
        {
            busy: 0.1,
            phaseBusy: [0.1, 0.1],
            abilities: { Hauling: 4 },
            family: null,
            tasks: new Map([['Hauling to Storage Units', 0.1]]),
            allocations: [{ ability: 'Hauling', busy: 0.1 }],
        },
    ];
    const dispatch = [
        { ability: 'Fire', level: 1, point: [40, 40], rate: 0.5 },
        { ability: 'Hauling', level: 1, point: [40, 40], rate: 0.5 },
    ];
    redistributeTeamHauling(shifts, dispatch, {
        ability: 'Hauling', level: 4, label: 'Hauling to Storage Units', profile: [0, 2],
    }, 2);
    for (const s of shifts) {
        assert.ok(s.busy <= 1 + 1e-6, `shift.busy ${s.busy} must stay <= 1`);
        for (const p of s.phaseBusy) assert.ok(p <= 1 + 1e-6, `phaseBusy ${p} must stay <= 1`);
    }
});

test('shiftImportantTraits skips slack Mine/Well and avoids opposing traits on a single shift', () => {
    const plan = {
        coin_items: [
            { facility: 'Well', item_name: 'fresh_water', status: 'producing', facility_count: 4, busy_units: 0.8 },
            { facility: 'Mine', item_name: 'silver_ore', status: 'producing', facility_count: 10, busy_units: 9.8 },
            { facility: 'Chimney Kiln', item_name: 'coarse_sifted_ore', status: 'producing', facility_count: 4, busy_units: 3.9 },
            { facility: 'Blazing Stove', item_name: 'strawberry_candy', status: 'producing', facility_count: 2, busy_units: 1.7 },
        ],
    };
    const slackWater = {
        busy: 0.35,
        abilities: { Water: 4, Hauling: 4 },
        personalities: ['Faithful', 'Energetic'],
        allocations: [{ facility: 'Well', ability: 'Water', busy: 0.25 }],
    };
    const tightMiner = {
        busy: 0.95,
        abilities: { Earth: 4 },
        personalities: ['Playful'],
        allocations: [{ facility: 'Mine', ability: 'Earth', busy: 0.95 }],
    };
    const dualFire = {
        busy: 0.9,
        abilities: { Fire: 4 },
        personalities: ['Practical', 'Nimble'],
        allocations: [
            { facility: 'Chimney Kiln', ability: 'Fire', busy: 0.5 },
            { facility: 'Blazing Stove', ability: 'Fire', busy: 0.4 },
        ],
    };
    const traits = shiftImportantTraits([slackWater, tightMiner, dualFire], plan, { checkAllocPersonality: false });
    assert.deepEqual(traits[0], [], 'slack Well (20% load, 35% busy) does not need Faithful');
    assert.deepEqual(traits[1], ['Playful'], 'bottlenecked Mine (98% load) needs Playful');
    assert.deepEqual(traits[2], ['Practical'], 'opposing Practical/Nimble picks only tighter bottleneck Chimney Kiln');
});

test('pickCatalogEntry prefers distraction-free secondary abilities for Hauling reserves', () => {
    const haul3 = pickCatalogEntry(catalog.entries, 'Hauling', 3);
    assert.ok(haul3);
    assert.equal(haul3.abilities.Hauling, 3);
    assert.equal(isPrismanaEntry(haul3), false);
    assert.ok(!haul3.abilities.Earth && !haul3.abilities.Grass && !haul3.abilities.Water,
        `expected clean non-crop courier, got ${haul3.id} (${JSON.stringify(haul3.abilities)})`);
});
