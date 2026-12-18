import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {distractionCount} from '../web/best-team.js';
import {productionTeamJobs} from '../web/production-team-jobs.js';
import {facilityStockLimit} from '../web/hauling.js';
import {FACILITIES,simpleSetup,MAX_HOME_LEVEL,ANIIMO_MAX,LEVEL_UP_COSTS,LEISURE_FAMILIES,storageUnitLimit,generatorLimit,SPECIAL_RECIPES} from '../web/facility-config.js';
const csv=name=>{const [header,...rows]=fs.readFileSync(new URL(`../data/${name}.csv`,import.meta.url),'utf8').trim().split(/\r?\n/);const keys=header.split(',').map(x=>x.trim());return rows.map(row=>Object.fromEntries(row.split(',').map((v,i)=>[keys[i],v.trim()])));};
test('RV 21 to 25 unlock exact tiers and retain infrastructure limits',()=>{
 assert.equal(MAX_HOME_LEVEL,25);assert.deepEqual(ANIIMO_MAX.slice(-5),[46,47,48,49,50]);
 const a=simpleSetup(21),b=simpleSetup(22),c=simpleSetup(23),d=simpleSetup(24),e=simpleSetup(25);
 for(const [name,level,count] of [['Farmland',8,40],['Woodland',6,20],['Mine',7,10],['Well',6,4],['Starfall Hammock',2,2],['Carousel Mill',7,2],['Jukebox Dryer',8,2],['Joy Wheel Loom',5,2],['Simmering Pot',7,2],['Pickling Jar',6,2],['Woodworking Bench',4,5],['Chimney Kiln',4,5]]) assert.deepEqual(a.facilities[name],[{level,count}],name);
 assert.equal(a.facilities['Phonolfactory Table'][0].level,6);
 for(const [name,level] of [['Phonolfactory Table',7],['Crafting Table',9],['Tidewhisper Sandcastle',5],['Bouncy Brew Keg',6],['Blazing Stove',6],['Woodworking Bench',5],['Chimney Kiln',5]]) assert.equal(b.facilities[name][0].level,level,name);
 assert.equal(b.facilities.Farmland[0].count,42);assert.equal(b.facilities.Woodland[0].count,21);
 assert.equal(a.modules.ecological_module,9);assert.equal(b.modules.crafting_module,8);assert.equal(b.modules.resource_detector,10);
 assert.equal(c.facilities.Woodland[0].level,7);assert.equal(c.facilities['Floral Windmill'][0].count,2);assert.equal(c.modules.ecological_module,10);assert.equal(c.modules.resource_detector,11);
 assert.equal(d.facilities.Farmland[0].count,44);assert.equal(d.facilities.Woodland[0].count,22);assert.equal(d.facilities['Tidewhisper Sandcastle'][0].count,3);assert.equal(d.facilities['Dewy House'][0].level,3);assert.equal(d.facilities['Blazing Stove'][0].level,7);assert.equal(d.modules.resource_detector,12);
 assert.equal(e.facilities['Nimbus Bed'][0].count,3);assert.equal(e.facilities['Joy Wheel Loom'][0].level,6);assert.equal(e.facilities['Bouncy Brew Keg'][0].level,7);assert.equal(e.modules.crafting_module,9);assert.equal(e.modules.resource_detector,13);
 assert.equal(facilityStockLimit('Farmland',8),40);
 for(const rv of [21,22,23,24,25]){assert.equal(storageUnitLimit(rv),8);assert.equal(generatorLimit(rv),3);}
 assert.deepEqual(LEVEL_UP_COSTS[21],{coins:34300000,items:[['densified_timber_component',830],['microcrystalline_ore_plate',460]]});
 assert.deepEqual(LEVEL_UP_COSTS[22],{coins:52600000,items:[['densified_timber_component',1190],['microcrystalline_ore_plate',1320]]});
 assert.deepEqual(LEVEL_UP_COSTS[23],{coins:98830000,items:[['faux_wood_frame',370],['ceramoclast_component',390]]});
 assert.deepEqual(LEVEL_UP_COSTS[24],{coins:125750000,items:[['faux_wood_frame',690],['ceramoclast_component',460]]});
 assert.deepEqual(LEVEL_UP_COSTS[25],{coins:152970000,items:[['faux_wood_frame',830],['ceramoclast_component',520]]});
});
test('compiled recipes respect RV/module gates and include complete ingredient and worker data',
 {skip:!fs.existsSync(new URL('../web/pkg/aniimax_bg.wasm',import.meta.url))},async()=>{
 const pkg=await import('../web/pkg/aniimax.js');pkg.initSync({module:fs.readFileSync(new URL('../web/pkg/aniimax_bg.wasm',import.meta.url))});
 const available=rv=>new Set(JSON.parse(pkg.exact_problem(JSON.stringify(simpleSetup(rv)),'{}')).variable_keys
     .filter(k=>k.startsWith('rate:')).map(k=>k.slice(5).split('#')[0]));
 const a=available(20),b=available(21),c=available(22);
 for(const name of ['sorghum','premium_potato','quick_agave','silver_ore','snowmelt_cold_spring','gold_speck_cap','sorghum_flour','sisal_plush_mat','sorghum_fermented_mash']){assert.ok(!a.has(name),`${name} too early`);assert.ok(b.has(name),`${name} missing at 21`);}
 for(const name of ['sweet_cone','quick_snowmelt_cold_spring','premium_quicksilver_springstone','coconut_milk_lotion','cocoa_sweet_cone','shredded_coconut_cake']){assert.ok(!b.has(name),`${name} too early`);assert.ok(c.has(name),`${name} missing at 22`);}
 assert.ok(a.has('quick_pearl'));
 assert.ok(a.has('star_diamond'));
 assert.ok(!available(19).has('star_diamond'));
 const all=JSON.parse(pkg.get_all_items()),names=new Set([...all.map(r=>r.name),'wood_block','mineral_sand']);
 assert.equal(all.find(r=>r.name==='bread').food_energy_per_unit,26740);
 for(const recipe of all)for(const ingredient of recipe.raw_materials||[])assert.ok(names.has(ingredient),`${recipe.name}: missing ${ingredient}`);
 const waterRows=['agave_drink','quick_fresh_water','quick_natural_mineral_spring_water'].map(item_name=>({
     item_name,facility:all.find(r=>r.name===item_name).facility,status:'producing',facility_count:2,
     aniimo_tasks:[{ability:'Water',level:4,busy:.5}],
 }));
 const open=rows=>productionTeamJobs({coin_items:rows},all);
 assert.equal(distractionCount({abilities:{Grass:3,Water:2}},open(waterRows)),6);
 assert.equal(distractionCount({abilities:{Grass:3}},open(waterRows)),0);
 assert.equal(distractionCount({abilities:{Water:1}},open(waterRows.map(r=>({...r,electric_level:5})))),0);
 assert.equal(all.find(r=>r.name==='sorghum').production_time,1800,'watering adjustment applied exactly once');
 assert.ok(all.find(r=>r.name==='sorghum').jobs.some(j=>j[0]==='Watering'));
 assert.equal(all.find(r=>r.name==='gold_speck_cap').family,'1063');
 assert.equal(all.find(r=>r.name==='sweet_cone').family,'1059');
});
test('new crops, variants and family-restricted gathering retain their real constraints',()=>{
 const crops=csv('farmland');
 for(const name of ['sorghum','premium_potato','quick_agave']) assert.equal(crops.find(r=>r.name===name)?.production_time,'2400');
 assert.equal(crops.find(r=>r.name==='sorghum').environment,'Adequate');
 assert.equal(crops.find(r=>r.name==='sorghum').cost,'165');
 assert.equal(crops.find(r=>r.name==='quick_agave').module_requirement,'ecological_module:9');
 assert.equal(csv('well').find(r=>r.name==='quick_snowmelt_cold_spring').module_requirement,'resource_detector:10');
 assert.equal(csv('tidewhisper_sandcastle').find(r=>r.name==='sweet_cone').environment,'Freeze');
 assert.equal(csv('tidewhisper_sandcastle').find(r=>r.name==='quick_pearl').environment,'Warm');
 assert.equal(csv('starfall_hammock').find(r=>r.name==='gold_speck_cap').environment,'Warm');
 const req=csv('aniimo_requirements');
 assert.equal(req.find(r=>r.name==='gold_speck_cap').family,'1063');assert.equal(req.find(r=>r.name==='sweet_cone').family,'1059');
 assert.equal(req.find(r=>r.name==='honey').family,'1061');assert.equal(req.find(r=>r.name==='shimmering_conch_shards').family,'1064');
 const catalog=JSON.parse(fs.readFileSync(new URL('../web/aniimo-catalog.json',import.meta.url)));
 const entries=catalog.entries;
 for(const family of ['1063','1059','1061','1064']){assert.ok(LEISURE_FAMILIES.some(f=>f.id===family));assert.ok(entries.some(a=>a.family===family&&a.abilities.Leisure>=3));}
 assert.ok(entries.some(a=>a.id==='helion')&&entries.some(a=>a.id==='lunara'));
 const royalbyPris=entries.find(a=>a.id==='royalby-prismana');
 assert.deepEqual(royalbyPris?.abilities,{Wind:4,Light:3,Artisanship:4,Leisure:4});
 assert.ok(SPECIAL_RECIPES.some(r=>r.name==='orange_flower_rice_drink'));
 assert.ok(SPECIAL_RECIPES.some(r=>r.name==='honey_coffee_bread'));
});

test('custom counts from mixed-tier saves use the selected RV cap for every owned facility',()=>{
 const owned=Object.fromEntries(FACILITIES.map(f=>[f.name,[{count:2,level:1},{count:1,level:2}]]));
 owned.Well=[{count:0,level:1}];
 for (const rv of [1,12,21,22]) {
  const caps=simpleSetup(rv).facilities, effective=simpleSetup(rv,owned).facilities;
  for(const f of FACILITIES) assert.deepEqual(effective[f.name],[{level:caps[f.name][0].level,
   count:caps[f.name][0].count && f.name!=='Well'?3:0}],f.name);
 }
 assert.deepEqual(owned.Mine,[{count:2,level:1},{count:1,level:2}]);
});

test('Starfrost Ode Woodland crop scales Wood Blocks to max Woodland level and locked_facilities enforces roster locks',
 {skip:!fs.existsSync(new URL('../web/pkg/aniimax_bg.wasm',import.meta.url))},async()=>{
 const pkg=await import('../web/pkg/aniimax.js');pkg.initSync({module:fs.readFileSync(new URL('../web/pkg/aniimax_bg.wasm',import.meta.url))});
 const {default:highsModule}=await import('../web/vendor/highs/highs.mjs');
 const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
 for (const [wlLv, expectedWood] of [[6, 122], [7, 197]]) {
  const facs=Object.fromEntries(FACILITIES.map(f=>[f.name,[{count:0,level:1}]]));
  facs.Woodland=[{count:1,level:wlLv}];
  facs.Sunlamp=[{count:1,level:1}];
  const input={
   currency:'coins', aniimo:'best', season:'starfrost_ode', always_running:true,
   facilities:facs, modules:{}, exclude:[], season_crop_minimums:{frostpine_needles:1},
  };
  const prob=JSON.parse(pkg.exact_problem(JSON.stringify(input),'{"floors":[]}'));
  const sol=highs.solve(prob.lp,{mip_rel_gap:0});
  assert.equal(sol.Status,'Optimal');
  const vals=Array.from({length:prob.variables},(_,i)=>sol.Columns['x'+i]?.Primal??0);
  const plan=JSON.parse(pkg.exact_plan(JSON.stringify(input),'{"floors":[]}',JSON.stringify({values:vals,proven:true,bound:sol.ObjectiveValue})));
  assert.equal(plan.success,true,plan.error);
  const wood=plan.byproduct_rates?.find(([name])=>name==='Wood Blocks');
  assert.ok(wood && Math.abs(wood[1]*1800 - expectedWood) < 1e-4, `Woodland Lv.${wlLv}: expected ${expectedWood} wood/batch, got ${wood?.[1]*1800}`);
 }
 const {collapseRosterInput}=await import('../web/roster-collapse.js');
 const rosterInput={
  aniimo:'roster', currency:'coins',
  facilities:{'Blazing Stove':[{count:1,level:1}],'Simmering Pot':[{count:1,level:1}]},
  modules:{},
  roster:{
   members:[
    {count:1,abilities:{Fire:3},personalities:[],family:null,locked_facilities:['Blazing Stove']},
    {count:1,abilities:{Fire:3},personalities:[],family:null,locked_facilities:['Simmering Pot']},
   ],
   residents:[], environment:{}, personalities:{},
  },
 };
 const {map}=collapseRosterInput(rosterInput);
 assert.equal(map,null,'members with different locked_facilities must not collapse');
});

test('every catalog Aniimo (including Tempestra and Season 2 forms) has a portrait URL', () => {
 const catalog = JSON.parse(fs.readFileSync(new URL('../web/aniimo-catalog.json', import.meta.url), 'utf8'));
 const portraits = JSON.parse(fs.readFileSync(new URL('../web/aniimo-portraits.json', import.meta.url), 'utf8'));
 const missing = catalog.entries.filter(a => !portraits[a.id]).map(a => a.id);
 assert.deepEqual(missing, []);
 assert.ok(catalog.entries.some(a => a.id === 'tempestra' && a.abilities.Water === 4 && a.abilities.Leisure === 4 && a.family === '1064'));
});

test('product-icons.json covers every non-quick item across all station and season CSVs', () => {
 const sprites = new Set(JSON.parse(fs.readFileSync(new URL('../web/product-icons.json', import.meta.url), 'utf8')));
 const skip = new Set(['aniimo_requirements.csv', 'facility_upgrades.csv', 'food_energy.csv', 'grower_steps.csv', 'pair_coverage.csv', 'single_coverage.csv', 'unverified.csv']);
 const missing = [];
 for (const fn of fs.readdirSync(new URL('../data', import.meta.url))) {
  if (!fn.endsWith('.csv') || skip.has(fn)) continue;
  for (const row of csv(fn.replace(/\.csv$/, ''))) {
   const name = row.name;
   if (name && !name.startsWith('quick_') && !sprites.has(name)) missing.push(`${name} (${fn})`);
  }
 }
 assert.deepEqual(missing, []);
});

test('plan-driven facility locking isolates dedicated Dark processors from Dark crop workers', async () => {
 const { buildReactiveDispatch } = await import('../web/reactive-dispatch.js');
 const { computeBestTeamLocks } = await import('../web/facility-locks.js');
 const jar = { name: 'candied_strawberries', facility: 'Pickling Jar', ingredients: ['strawberry'], aniimo: ['Dark', 3] };
 const crop = { name: 'strawberry', facility: 'Farmland', jobs: [['Reaping', 'Dark', 1]] };
 const layout = {
  pieces: [{ members: [
   { x: 0, y: 0, w: 2, h: 2, facility: 'Pickling Jar', crop: 'candied_strawberries', weight: 1 },
   { x: 10, y: 0, w: 2, h: 2, facility: 'Farmland', crop: 'strawberry', weight: 1 },
  ] }],
  storages: [],
 };
 // Dark 4 dedicated exclusively to Pickling Jar (50% busy, no other jobs) + Dark 2 crop worker
 const members = [
  { count: 1, abilities: { Dark: 4, Artisanship: 4 } },
  { count: 1, abilities: { Dark: 2, Grass: 3 } },
 ];
 const routes = [
  { member: 0, facility: 'Pickling Jar', item: 'candied_strawberries', job_rate: 0.01, jobs: [['', 0.5]] },
  { member: 1, facility: 'Farmland', item: 'strawberry', job_rate: 0.05, jobs: [['Reaping', 0.4]] },
 ];
 const policy = buildReactiveDispatch({ layout, recipes: [jar, crop], members, routes, busy: [0.5, 0.4], permanent: [0, 0] });
 assert.deepEqual(policy['Pickling Jar|candied_strawberries|Production'].map(e => [e.member, e.share]), [[0, 1]]);
 assert.deepEqual(policy['Farmland|strawberry|Dark'].map(e => [e.member, e.share]), [[1, 1]]);

 const bestShifts = [
  { abilities: { Dark: 4, Artisanship: 4 }, allocations: [{ facility: 'Pickling Jar', ability: 'Dark', level: 3, busy: 0.5, workstation: true }] },
  { abilities: { Dark: 2, Grass: 3 }, allocations: [{ facility: 'Farmland', ability: 'Dark', level: 1, busy: 0.4, growing: true }] },
 ];
 const locks = computeBestTeamLocks(bestShifts, { hasHauling: false });
 assert.equal(locks.get(bestShifts[0])?.facility, 'Pickling Jar');
 assert.equal(locks.has(bestShifts[1]), false);
});
