import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCropPeakTeam } from '../web/crop-peaks.js';
const scenario = (count=4) => ({members:[{count,abilities:{Dark:1}}],counts:[1],jobs:Array.from({length:8},(_,i)=>({id:i,key:'crop|Dark',name:'Reaping',ability:'Dark',level:1,seconds:[20],point:[0,0],order:i})),limit:5});
test('100 seconds means last job completion, not average job waiting',()=>{
 const result=selectCropPeakTeam(scenario());
 assert.deepEqual(result.counts,[2]);assert.equal(result.completion,80);assert.equal(result.beforeCompletion,160);assert.equal(result.targetMet,true);
 assert.deepEqual(result.withoutHelper,[160]);
});
test('do not activate spare copies once the mean deadline is met',()=>{
 const result=selectCropPeakTeam({...scenario(),counts:[2]});assert.deepEqual(result.counts,[2]);
 assert.deepEqual(result.withoutHelper,[null]);
});
test('suggest missing copies without pretending they are owned',()=>{
 const result=selectCropPeakTeam(scenario(1));assert.deepEqual(result.counts,[1]);assert.equal(result.targetMet,false);
 assert.deepEqual(result.additions,[{member:0,count:1}]);assert.equal(result.recommendedCompletion,80);
});
test('RV cap never turns an infeasible deadline into a success',()=>{
 const result=selectCropPeakTeam({...scenario(1),limit:1});assert.equal(result.targetMet,false);assert.deepEqual(result.additions,[]);
});
import { plannedCropPeakTeam } from '../web/crop-peaks.js';
const layout={pieces:[{members:Array.from({length:8},()=>({facility:'Farmland',crop:'rice',x:0,y:0,w:2,h:2,weight:1}))}]};
const recipes=[{name:'rice',facility:'Farmland',jobs:[['Reaping','Dark',1],['Sowing','Grass',1]],job_workloads:[['Reaping',8],['Sowing',5]]}];
test('generated teams use canonical work, dependencies and real occupied shifts',()=>{
 const pools=[{count:1,abilities:{Dark:1,Grass:1},allocations:[{siteKey:'Farmland|rice',ability:'Dark',busy:.1,critical:true},{siteKey:'Farmland|rice',ability:'Grass',busy:.1,critical:true},{busy:.7,duration:120}]}];
 const result=plannedCropPeakTeam({layout,recipes,pools,limit:5});
 assert.equal(result.targetMet,false);assert.equal(result.recommendedTargetMet,true);assert.ok(result.additions.length);
 assert.ok(result.completion>=21);assert.ok(result.recommendedCompletion<21);
 assert.equal(pools[0].count,1,'base team is not mutated');
});
test('multiple independent bottlenecks can require more than one added copy',()=>{
 const j=[...scenario().jobs,...scenario().jobs.map(j=>({...j,id:'g'+j.id,ability:'Grass',seconds:[Infinity,20]}))].map(j=>({...j,seconds:j.ability==='Dark'?[20,Infinity]:j.seconds}));
 const result=selectCropPeakTeam({members:[{count:3,abilities:{Dark:1}},{count:3,abilities:{Grass:1}}],counts:[1,1],jobs:j,limit:6});
 assert.deepEqual(result.counts,[2,2]);assert.equal(result.targetMet,true);
 assert.deepEqual(result.withoutHelper,[160,160]);
});
test('generated permanent workers are unavailable for crop bursts',()=>{
 const pools=[{count:1,abilities:{Dark:4,Grass:4},allocations:[{busy:1,fixed:true}]},{count:1,abilities:{Dark:1,Grass:1},allocations:[{siteKey:'Farmland|rice',ability:'Dark',busy:.1,critical:true},{siteKey:'Farmland|rice',ability:'Grass',busy:.1,critical:true}]}];
 const result=plannedCropPeakTeam({layout,recipes,pools,limit:5});
 assert.ok(!result.shares['Farmland|rice|Dark'].some(w=>w.member===0));
 assert.ok(result.additions.every(a=>a.member===1));assert.ok(result.completion>=13);
});
test('full-time generated couriers finish their trip before harvesting',()=>{
 const distant={...layout,storages:[{x:120,y:0,w:2,h:2}],pieces:[{members:layout.pieces[0].members.slice(0,4)}]};
 const harvestOnly=[{...recipes[0],jobs:[['Reaping','Dark',1]]}];
 const result=plannedCropPeakTeam({layout:distant,recipes:harvestOnly,pools:[{count:1,abilities:{Dark:1,Hauling:3},allocations:[{ability:'Hauling',busy:1}]}],limit:1});
 const free=plannedCropPeakTeam({layout:distant,recipes:harvestOnly,pools:[{count:1,abilities:{Dark:1,Hauling:3},allocations:[]}],limit:1});
 assert.ok(result.completion>free.completion);assert.equal(result.targetMet,false);
});
test('deadline is the mean across scenarios, not their worst completion',()=>{
 const result=selectCropPeakTeam({...scenario(2),jobs:scenario().jobs.slice(0,1),outside:[{busy:.5,seconds:200,point:[0,0]}]});
 assert.equal(result.targetMet,true);assert.ok(result.worstCompletion>100);assert.deepEqual(result.counts,[1]);
});
import { cropPeakInput } from '../web/crop-peaks.js';
test('multiple operations on one ability do not divide canonical duration twice',()=>{
 const recipe={name:'rice',facility:'Farmland',jobs:[['Sowing','Grass',1],['Collecting','Grass',1]],job_workloads:[['Sowing',3],['Collecting',3]]};
 const args={layout,recipes:[recipe],members:[{count:1,abilities:{Grass:1}}],busy:[.06],routes:[{member:0,facility:'Farmland',item:'rice',job_rate:.02,jobs:[['Sowing',.03],['Collecting',.03]]}]};
 assert.ok(cropPeakInput(args).jobs.every(j=>j.seconds[0]===3));
 assert.ok(cropPeakInput({...args,recipes:[{...recipe,job_workloads:undefined}]}).jobs.every(j=>j.seconds[0]===3));
});

test('100-second target accepts the boundary and adds support only above it',()=>{
 for(const seconds of [99,100,101]){
  const result=selectCropPeakTeam({...scenario(),jobs:scenario().jobs.slice(0,2).map(j=>({...j,seconds:[seconds/2]}))});
  assert.equal(result.targetSeconds,100);
  assert.deepEqual(result.counts,[seconds<=100?1:2]);
  assert.equal(result.targetMet,true);
 }
});

test('recurring harvest uses individual sowing times and excludes the synchronized startup',()=>{
 const base=scenario();
 const jobs=base.jobs.map(j=>({...j,cycle:1800,seconds:[15]}));
 const result=selectCropPeakTeam({...base,jobs});
 assert.equal(result.targetSeconds,21);
 assert.equal(result.completion,15);
 assert.equal(result.targetMet,true);
 assert.deepEqual(result.counts,[1]);
 assert.ok(result.observations>8*8);
});

test('recurring crops accept 20 seconds and require strictly less than 21',()=>{
 const base=scenario(1);
 for(const seconds of [20,21]){
  const result=selectCropPeakTeam({...base,limit:1,recommend:false,jobs:[{...base.jobs[0],cycle:1800,seconds:[seconds]}]});
  assert.equal(result.completion,seconds);
  assert.equal(result.targetMet,seconds<21);
 }
});

test('recurring couriers finish trips after warmup and approach from storage',()=>{
 const base=scenario(1),jobs=[{...base.jobs[0],cycle:1817,seconds:[5]}];
 const idle=selectCropPeakTeam({...base,jobs,limit:1,recommend:false});
 const hauling=selectCropPeakTeam({...base,jobs,limit:1,recommend:false,outside:[{
    busy:.6,hauling:.6,otherSeconds:0,tripSeconds:40,storageOrigins:[{point:[40,0],weight:1}]}]});
 assert.equal(idle.completion,5);
 assert.ok(hauling.completion>idle.completion+10);
 assert.deepEqual(hauling.counts,[1]);
});

test('recurring helper selection returns the accepted copy’s full dispatch shares',()=>{
 const input={members:[{abilities:{Dark:1},count:2}],counts:[1],outside:[{busy:1,seconds:100}],limit:2,
    jobs:[{id:'a',ability:'Dark',level:1,key:'crop',name:'Reaping',cycle:1801,order:0,seconds:[5],point:[0,0]}]};
 const result=selectCropPeakTeam(input);
 assert.deepEqual(result.counts,[2]);
 assert.deepEqual(result.withoutHelper,[104]);
 assert.equal(result.observations,368);
 assert.deepEqual(result.shares,{crop:[{member:0,share:1}]});
 assert.deepEqual(result.copyShares,{'crop|0':[[1,1]]});
});

test('do not pile on marginal Crop support additions or shortfall copies when target cannot be reached',()=>{
 const recipes=[
  {name:'quick_strawberry',facility:'Farmland',jobs:[['Reclaiming','Earth',1],['Sowing','Grass',1],['Collecting','Grass',1]],job_workloads:[['Reclaiming',8],['Sowing',6],['Collecting',6]]},
  {name:'quick_maple_syrup',facility:'Woodland',jobs:[['Logging','Dark',1],['Reclaiming','Earth',1],['Sowing','Grass',1]],job_workloads:[['Logging',10],['Reclaiming',8],['Sowing',6]]},
  {name:'ore',facility:'Chimney Kiln',aniimo:['Fire',2]},
 ];
 const sites=[];
 for(let i=0;i<24;i++)sites.push({facility:'Farmland',crop:'quick_strawberry',x:(i%6)*3,y:Math.floor(i/6)*3,w:2,h:2,cycle:900,load:1,batchWeight:4});
 for(let i=0;i<18;i++)sites.push({facility:'Woodland',crop:'quick_maple_syrup',x:52+(i%6)*3,y:Math.floor(i/6)*3,w:2,h:2,cycle:900,load:1,batchWeight:4});
 sites.push({facility:'Chimney Kiln',crop:'ore',x:18,y:25,w:2,h:2,cycle:120,load:0.7,batchWeight:21});
 const spreadLayout={storages:[{x:18,y:12,w:2,h:2}],pieces:[{members:sites}]};
 const members=[
  {name:'Ignitis',count:2,abilities:{Dark:4,Fire:3},assumed:false},
  {name:'Glameep',count:1,abilities:{Grass:3,Water:2},assumed:false},
  {name:'Bailite',count:1,abilities:{Earth:3,Hauling:3},assumed:false},
  {name:'Irisalis',count:30,abilities:{Grass:4},assumed:true,catalogTemplate:true},
 ];
 const routes=[
  {member:0,facility:'Chimney Kiln',item:'ore',job_rate:0.7/120,visits:0.7/120,jobs:[['',0.7]],walking:0.02},
  {member:0,facility:'Woodland',item:'quick_maple_syrup',job_rate:18/900,visits:18/900,jobs:[['Logging',0.12]],walking:0.05},
  {member:1,facility:'Farmland',item:'quick_strawberry',job_rate:12/900,visits:24/900,jobs:[['Sowing',0.06],['Collecting',0.06]],walking:0.04},
  {member:3,facility:'Farmland',item:'quick_strawberry',job_rate:12/900,visits:24/900,jobs:[['Sowing',0.05],['Collecting',0.05]],walking:0.04},
  {member:3,facility:'Woodland',item:'quick_maple_syrup',job_rate:18/900,visits:18/900,jobs:[['Sowing',0.08]],walking:0.04},
  {member:2,facility:'Farmland',item:'quick_strawberry',job_rate:24/900,visits:24/900,jobs:[['Reclaiming',0.14]],walking:0.06},
  {member:2,facility:'Woodland',item:'quick_maple_syrup',job_rate:18/900,visits:18/900,jobs:[['Reclaiming',0.11]],walking:0.05},
 ];
 const result=selectCropPeakTeam(cropPeakInput({layout:spreadLayout,recipes,members,busy:[0.85,0.16,0.36,0.25],permanent:[0,0,0,0],routes,delivery:[[2,0.55]],limit:15}));
 const totalAdded=result.additions.reduce((s,a)=>s+a.count,0);
 const totalShortfall=result.shortfall.reduce((s,a)=>s+a.count,0);
 assert.ok(totalAdded<=3,`expected bounded meaningful additions, got ${totalAdded}`);
 assert.equal(totalShortfall,0,`expected no marginal shortfall copies, got ${totalShortfall}`);
});

test('cropPeakInput models hauling spillover onto crop growers when a workshop co-courier is busy',()=>{
 const recipes=[
  {name:'quick_strawberry',facility:'Farmland',jobs:[['Collecting','Grass',1],['Reclaiming','Earth',1],['Sowing','Grass',1]],job_workloads:[['Collecting',3],['Reclaiming',5],['Sowing',3]]},
  {name:'coarse_sifted_ore',facility:'Chimney Kiln',aniimo:['Fire',2]},
 ];
 const sites=[];
 for(let i=0;i<25;i++)sites.push({facility:'Farmland',crop:'quick_strawberry',x:(i%5)*3,y:Math.floor(i/5)*3,w:2,h:2,cycle:180,load:1,batchWeight:4});
 sites.push({facility:'Chimney Kiln',crop:'coarse_sifted_ore',x:24,y:6,w:2,h:2,cycle:60,load:0.37,batchWeight:20});
 const map={storages:[{x:20,y:12,w:2,h:2}],pieces:[{members:sites}]};
 const members=[
  {name:'Infergon',count:1,abilities:{Fire:4,Hauling:4}},
  {name:'Shrubclaw',count:3,abilities:{Grass:2,Earth:3,Hauling:3}},
  {name:'Lunara',count:1,abilities:{Light:3,Hauling:3}},
 ];
 const routes=[
  {member:0,facility:'Chimney Kiln',item:'coarse_sifted_ore',job_rate:0.37/60,visits:0.37/60,jobs:[['',0.37]],walking:0.01},
  {member:1,facility:'Farmland',item:'quick_strawberry',job_rate:25/180,visits:75/180,jobs:[['Collecting',0.06],['Reclaiming',0.12],['Sowing',0.06]],walking:0.07},
 ];
 // Only Infergon (38% workshop) + Shrubclaw (31% crops) hauling -> Infergon workshop blocks dump hauling onto Shrubclaw.
 const noCourier=cropPeakInput({layout:map,recipes,members:members.slice(0,2),busy:[0.38,0.31],permanent:[0,0],routes,delivery:[[0,0.16],[1,0.275]],limit:10});
 assert.ok(noCourier.outside[1].haulingSurge>0.50,`expected Shrubclaw surge hauling > 50%, got ${noCourier.outside[1].haulingSurge}`);
 assert.ok(Math.abs(noCourier.outside[1].haulingSurgeFraction-0.38)<0.02);
 // Adding pure courier Lunara (0% workshop) absorbs the spillover and cuts Shrubclaw surge hauling sharply.
 const withCourier=cropPeakInput({layout:map,recipes,members,busy:[0.38,0.31,0],permanent:[0,0,0],routes,delivery:[[0,0.09],[1,0.156],[2,0.22]],limit:10});
 assert.ok(withCourier.outside[1].haulingSurge<0.25,`expected Lunara to cut Shrubclaw surge hauling < 25%, got ${withCourier.outside[1].haulingSurge}`);
 const peakWithout=selectCropPeakTeam({...noCourier,counts:[1,1],members:[members[0],{...members[1],count:1}],recommend:false});
 const peakWith=selectCropPeakTeam({...withCourier,counts:[1,1,1],members:[members[0],{...members[1],count:1},members[2]],recommend:false});
 assert.ok(peakWith.completion<peakWithout.completion-0.5,
  `expected pure courier to improve regrowth under surge (${peakWith.completion.toFixed(2)}s vs ${peakWithout.completion.toFixed(2)}s)`);
});

test('plannedCropPeakTeam models hauling contention and storage returns on Hauling-capable growers including plot pickups',()=>{
 const recipes=[
  {name:'orange_flower',facility:'Woodland',jobs:[['Collecting','Grass',1],['Reclaiming','Earth',1],['Sowing','Grass',1]],job_workloads:[['Collecting',3],['Reclaiming',5],['Sowing',3]]},
 ];
 const sites=[];
 // 18 Woodland plots with 4 hauling trips/hr each (weight:4 > batchWeight:2) + distant high-traffic workshop & storage.
 for(let i=0;i<18;i++)sites.push({facility:'Woodland',crop:'orange_flower',x:(i%6)*2.5,y:Math.floor(i/6)*2.5,w:2,h:2,cycle:1800,batchWeight:2,weight:4});
 sites.push({facility:'Woodworking Bench',crop:'rough_lumber',x:50,y:30,w:2,h:2,jobs:[{item:'rough_lumber',rate:60/3600}],weight:60});
 const map={storages:[{x:6,y:10,w:2,h:2},{x:54,y:30,w:2,h:2}],pieces:[{members:sites}]};
 const makePools=(hasHauling,courierBusy)=>[
  {count:1,abilities:hasHauling?{Earth:4,Hauling:4}:{Earth:4},busy:0.25+(hasHauling&&courierBusy?0.4:0),
   allocations:[{siteKey:'Woodland|orange_flower',ability:'Earth',busy:0.25,critical:true}]},
  {count:1,abilities:{Grass:4},busy:0.30,
   allocations:[{siteKey:'Woodland|orange_flower',ability:'Grass',busy:0.30,critical:true}]},
  ...(courierBusy>0?[{count:1,abilities:{Ice:4,Hauling:4},busy:courierBusy,allocations:[{ability:'Hauling',busy:courierBusy}]}]:[]),
 ];
 const noHaul=plannedCropPeakTeam({layout:map,recipes,pools:makePools(false,0.75),limit:5,recommend:false});
 const withContention=plannedCropPeakTeam({layout:map,recipes,pools:makePools(true,0.75),limit:5,recommend:false});
 assert.ok(withContention.completion>noHaul.completion+1.5,
  `expected Hauling-capable grower contention + storage returns to slow regrowth (${withContention.completion.toFixed(2)}s vs ${noHaul.completion.toFixed(2)}s)`);
 // Candidate Crop support helper without Hauling beats an otherwise-identical Hauling helper under heavy hauling.
 const tightRecipes=[
  {name:'orange_flower',facility:'Woodland',jobs:[['Collecting','Grass',1],['Reclaiming','Earth',1],['Sowing','Grass',1]],job_workloads:[['Collecting',3],['Reclaiming',20],['Sowing',3]]},
 ];
 const withCandidates=[
  ...makePools(true,0.85),
  {count:0,abilities:{Earth:4,Hauling:4},busy:0,allocations:[]},
  {count:0,abilities:{Earth:4},busy:0,allocations:[]},
 ];
 const chosen=plannedCropPeakTeam({layout:map,recipes:tightRecipes,pools:withCandidates,limit:5,recommend:true});
 assert.ok(chosen.beforeCompletion>=21,`expected tight workload to exceed 21s before support, got ${chosen.beforeCompletion.toFixed(2)}s`);
 assert.ok(chosen.additions.some(a=>a.member===4),
  `expected non-Hauling Earth helper (idx 4) over Hauling helpers (idx 0/3), got ${JSON.stringify(chosen.additions)}`);
 assert.ok(!chosen.additions.some(a=>a.member===0||a.member===3),
  `expected no Hauling Earth helper when equal non-Hauling helper exists, got ${JSON.stringify(chosen.additions)}`);
});

test('recurring hauling models multi-trip delivery bursts with longer tail waits than single-trip periodic work',()=>{
 const jobs=Array.from({length:12},(_,i)=>({id:'p'+i,ability:'Earth',level:1,key:'crop|Earth',name:'Reclaiming',
  cycle:1800,order:i,seconds:[3],point:[0,0]}));
 const base={members:[{abilities:{Earth:1},count:1}],counts:[1],limit:1,recommend:false,jobs};
 const periodic=selectCropPeakTeam({...base,outside:[{busy:0.45,hauling:0,otherSeconds:12,tripSeconds:0,origins:[{point:[0,0],weight:1}],storageOrigins:[{point:[0,0],weight:1}]}]});
 const bursty=selectCropPeakTeam({...base,outside:[{busy:0.45,hauling:0.45,otherSeconds:0,tripSeconds:12,origins:[{point:[0,0],weight:1}],storageOrigins:[{point:[0,0],weight:1}]}]});
 assert.ok(bursty.completion>periodic.completion+0.8,
  `expected hauling bursts to raise mean completion (${bursty.completion.toFixed(2)}s vs ${periodic.completion.toFixed(2)}s)`);
 assert.ok(bursty.worstCompletion>periodic.worstCompletion+5,
  `expected hauling bursts to raise worst-case tail wait (${bursty.worstCompletion.toFixed(2)}s vs ${periodic.worstCompletion.toFixed(2)}s)`);
});

test('crop support recommendations avoid duplicating Prismana forms when a non-Prismana grower is eligible',()=>{
 const jobs=Array.from({length:8},(_,i)=>({id:'p'+i,ability:'Dark',level:1,key:'crop|Dark',name:'Reaping',
  cycle:1800,order:i,seconds:[25,25],point:[0,0]}));
 const res=selectCropPeakTeam({
  members:[
   {name:'Hexxin (Prismana Form)',catalogId:'hexxin-prismana',abilities:{Dark:4,Grass:3},count:1},
   {name:'Stellarys',catalogId:'stellarys',abilities:{Dark:3},count:1},
  ],
  counts:[1,1],
  outside:[{busy:0.5,otherSeconds:30},{busy:0.5,otherSeconds:30}],
  limit:4,
  recommend:true,
  jobs,
 });
 assert.ok(res.additions.length>0,'expected crop support additions');
 assert.ok(res.additions.every(a=>a.member!==0),
  `expected non-Prismana additions instead of duplicating Hexxin (Prismana Form), got ${JSON.stringify(res.additions)}`);
});

test('recurring workshop-heavy growers model batch bursts on crop waves and clear p95 when shared',()=>{
 const jobs=Array.from({length:12},(_,i)=>({id:'d'+i,ability:'Dark',level:1,key:'crop|Dark',name:'Logging',
  cycle:1800,order:i,seconds:[1.5],point:[i*2,0]}));
 const outside=[{busy:0.58,workshop:0.58,hauling:0,otherSeconds:31.6,tripSeconds:0,origins:[{point:[0,0],weight:1}]}];
 const solo=selectCropPeakTeam({members:[{abilities:{Dark:4},count:1}],counts:[1],outside,limit:2,recommend:false,jobs});
 assert.equal(solo.targetMet,false,`expected workshop-burst tail wait to exceed 35s p95, got p95=${solo.p95?.toFixed(2)}`);
 assert.ok(solo.p95>35,`expected p95 > 35s, got ${solo.p95?.toFixed(2)}`);
 const shared=selectCropPeakTeam({members:[{abilities:{Dark:4},count:2}],counts:[2],outside,limit:2,recommend:false,jobs});
 assert.equal(shared.targetMet,true,`expected 2 copies to clear p95 target, got p95=${shared.p95?.toFixed(2)}`);
 assert.ok(shared.p95<35,`expected p95 < 35s, got ${shared.p95?.toFixed(2)}`);
});
