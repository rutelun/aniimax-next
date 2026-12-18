import test from 'node:test';
import assert from 'node:assert/strict';
import {measureLayoutDispatch,measureRosterDispatch,buildReactiveDispatch,permanentWorkers,measuredDispatchWork,attachDeliveryFlows} from '../web/reactive-dispatch.js';

const layout={pieces:[{members:[{facility:'Chimney Kiln',crop:'ore',x:0,y:0,w:2,h:2,weight:1},
    {facility:'Farmland',crop:'crop',x:20,y:0,w:2,h:2,weight:1,stockLimit:40}]}],storages:[{x:24,y:0,w:2,h:2}]};
const recipes=[{name:'ore',facility:'Chimney Kiln',aniimo:['Fire',2]},
    {name:'crop',facility:'Farmland',jobs:[['Reaping','Dark',1]],yieldAmount:10}];
const members=[{count:2,abilities:{Fire:3,Dark:4,Hauling:3}},{count:1,abilities:{Dark:3}}];
const routes=[{member:0,facility:'Chimney Kiln',item:'ore',job_rate:.1},
    {member:1,facility:'Farmland',item:'crop',job_rate:.1}];

test('map scoring preserves measured work and delivery with unpriced jobs in the same worker pool',()=>{
    const assignments=[{...routes[0],jobs:[['',1]],visits:.1,walking:.02},
        {...routes[1],jobs:[['Reaping',1]],visits:.25,walking:.05}];
    const plan={roster_routes:assignments,coin_items:[
        {facility:'Farmland',item_name:'crop',status:'producing',cycle_time:10,busy_units:1},
        {facility:'Chimney Kiln',item_name:'ore',status:'idle',cycle_time:20,busy_units:0},
    ]};
    const context={layout,recipes,members,routes:assignments,busy:[1.8,.5]};
    const full=buildReactiveDispatch(context);
    const measured=measureLayoutDispatch(context,plan);
    assert.ok(full['Chimney Kiln|ore|Hauling'][0].travel_seconds>0);
    const expected=measuredDispatchWork(plan,full,recipes);
    assert.equal(expected.walking.length,2);
    assert.ok(expected.delivery.length>0);
    assert.deepEqual(measured,expected);
});

test('previous work origins follow actual production rates, not number of matching buildings',()=>{
 const m={pieces:[{members:[9,1,0].map(rate=>({facility:'Chimney Kiln',jobs:[{item:'ore',rate}]}))}]};
 attachDeliveryFlows(m,{},recipes,members,[{member:0,facility:'Chimney Kiln',item:'ore',job_rate:10}]);
 assert.deepEqual(m.pieces[0].members.map(s=>s.deliveryOrigins),[[[0,32400]],[[0,3600]],[]]);
});

test('a fully occupied specialist retains its own work instead of becoming ineligible',()=>{
    const team=[{count:1,abilities:{Fire:4}},{count:1,abilities:{Fire:2}}];
    const actual=[{member:0,facility:'Chimney Kiln',item:'ore',job_rate:.1,jobs:[['',1]],walking:0}];
    const p=buildReactiveDispatch({layout,recipes,members:team,routes:actual,busy:[1,0]});
    assert.deepEqual(p['Chimney Kiln|ore|Production'].map(e=>[e.member,e.share]),[[0,1]]);
});

test('a dedicated processor operator locks to its station while an unlocked multi-task operator shares pickup',()=>{
    const recipe={name:'flour',facility:'Carousel Mill',ingredients:['wheat'],aniimo:['Wind',3]};
    const members=[{count:1,abilities:{Wind:3}},{count:3,abilities:{Wind:4}},
        {count:1,abilities:{Wind:4}},{count:1,abilities:{Wind:3}}];
    const routes=[{member:0,facility:recipe.facility,item:recipe.name,job_rate:.006,jobs:[['',.486]]}];
    const context={layout:{pieces:[{members:[{x:0,y:0,w:2,h:2,facility:recipe.facility,crop:recipe.name,weight:1}]}],storages:[]},
        recipes:[recipe],members,routes,busy:[.486,.5,1,0],permanent:[0,0,1,0]};
    const key='Carousel Mill|flour|Production';
    // Dedicated Wind 3 operator (no other work) locks to Carousel Mill: 100% share.
    assert.deepEqual(buildReactiveDispatch(context)[key].map(e=>[e.member,e.share]),[[0,1]]);
    // When Wind 3 also does other work (unlocked, busy > route work), free deployed Wind 4 shares pickup.
    const unlocked={...context,busy:[.686,.5,1,0]};
    const entries=buildReactiveDispatch(unlocked)[key];
    assert.equal(entries.length, 2);
    assert.ok(Math.abs(entries[0].share - 0.8/1.3) < 1e-12 && entries[0].member === 0);
    assert.ok(Math.abs(entries[1].share - 0.5/1.3) < 1e-12 && entries[1].member === 1);
    unlocked.busy[1]=1;
    assert.deepEqual(buildReactiveDispatch(unlocked)[key].map(e=>[e.member,e.share]),[[0,1]]);
});

test('only the fraction blocked by other work can be captured, conserving task demand',()=>{
    const team=[{count:1,abilities:{Fire:4}},{count:1,abilities:{Fire:2}}];
    const actual=[{member:0,facility:'Chimney Kiln',item:'ore',job_rate:.1,jobs:[['',.6]],walking:0}];
    const p=buildReactiveDispatch({layout,recipes,members:team,routes:actual,busy:[1,0]});
    const shares=p['Chimney Kiln|ore|Production'];
    assert.ok(Math.abs(shares.find(e=>e.member===0).share-.6)<1e-9);
    assert.ok(Math.abs(shares.find(e=>e.member===1).share-.4)<1e-9);
});

test('unexpected crop pickup conserves requests and starts at previous production site',()=>{
    const p=buildReactiveDispatch({layout,recipes,members,routes,busy:[1.8,.5],permanent:[1,0]});
    const crop=p['Farmland|crop|Dark'];
    assert.ok(crop.find(e=>e.member===0).share>0);
    assert.ok(Math.abs(crop.reduce((s,e)=>s+e.share,0)-1)<1e-12);
    assert.equal(crop.find(e=>e.member===0).travel_seconds,(360*5+1.5*1)/361.5);
    assert.equal(crop.find(e=>e.member===1).travel_seconds,0);
});
test('only permanent shifts exclude copies; no imaginary workplace reservation',()=>{
    const fixed=permanentWorkers({staffing:[['Heat Furnace',0,1.0000000000000009]],workplace_anchors:[[0,1]]},members,new Set());
    assert.deepEqual(fixed,[1,0]);
    const p=buildReactiveDispatch({layout,recipes,members,routes,busy:[2,1],permanent:fixed});
    assert.ok(p['Farmland|crop|Dark'].length===2,'busy workers queue jobs instead of deleting all demand');
    const allFixed=buildReactiveDispatch({layout,recipes,members,routes,busy:[2,0],permanent:[2,0]});
    assert.deepEqual(allFixed['Farmland|crop|Dark'].map(e=>e.member),[1]);
});
test('hauling replaces depot approximation with prior task to pickup to storage and40% cargo',()=>{
    const p=buildReactiveDispatch({layout,recipes,members,routes,busy:[1.8,.5],permanent:[1,0]});
    // Two ten-item harvests reach40% of40. One trip per two batches.
    // 360 previous production completions/hour plus 1.5 completed deliveries.
    // Those deliveries end at storage, so the next approach starts there.
    assert.equal(p['Farmland|crop|Hauling'][0].travel_seconds,((360*5+1.5*1)/361.5+1)/2);
});
test('measured dispatch preserves overload and subtracts old travel rather than repeating execution',()=>{
    const p={'Farmland|crop|Dark':[{member:0,share:1,travel_seconds:10}],
        'Farmland|crop|Hauling':[{member:0,share:1,travel_seconds:2}]};
    const plan={roster_routes:[{facility:'Farmland',item:'crop',member:0,jobs:[['Reaping',.2]],visits:.2,walking:.1}],
        coin_items:[{status:'producing',facility:'Farmland',item_name:'crop',cycle_time:10,facility_count:1,busy_units:1}]};
    const result=measuredDispatchWork(plan,p,recipes);
    assert.deepEqual(result.walking,[[0,1.9]]);
    assert.deepEqual(result.delivery,[[0,.2]]);
});

test('a changed ability cannot retain a stale dispatch share or lose remaining demand',()=>{
    const previous={'Farmland|crop|Dark':[{member:0,share:.25},{member:1,share:.75}]};
    const changed=[{count:2,abilities:{Fire:3}},members[1]];
    const p=buildReactiveDispatch({layout,recipes,members:changed,previous,routes});
    assert.deepEqual(p['Farmland|crop|Dark'].map(e=>[e.member,e.share]),[[1,1]]);
});

test('one well per worker does not invent travel between identical recipes',()=>{
 const recipe={name:'water',facility:'Well',aniimo:['Water',1]};
 const site=(x,crew)=>({x,y:0,w:2,h:2,facility:'Well',crop:'water',crew,batchWeight:60});
 const args={layout:{pieces:[{members:[site(0,0),site(20,1)]}],storages:[]},recipes:[recipe],members:[{count:1,abilities:{Water:4}},{count:1,abilities:{Water:4}}],busy:[1,1],routes:[0,1].map(member=>({member,facility:'Well',item:'water',station:null,job_rate:1/60,jobs:[['',1]],walking:0}))};
 for(const assigned of [true,false]){
   if(!assigned)args.layout.pieces[0].members.forEach(s=>s.crew=null);
   const p=buildReactiveDispatch(args);
   assert.ok(p['Well|water|Production'].every(e=>e.travel_seconds===0));
 }
});

test('unequal shares across identical wells retain real travel between sites',()=>{
 const recipe={name:'water',facility:'Well',aniimo:['Water',1]},key='Well|water|Production';
 const args={layout:{pieces:[{members:[0,20].map(x=>({x,y:0,w:2,h:2,facility:'Well',crop:'water',batchWeight:60}))}],storages:[]},recipes:[recipe],
 members:[{count:1,abilities:{Water:4}},{count:1,abilities:{Water:4}}],busy:[.9,.3],previous:{[key]:[{member:0,share:.75},{member:1,share:.25}]},
 routes:[.75,.25].map((share,member)=>({member,facility:'Well',item:'water',station:null,job_rate:share/30,jobs:[['',share]],walking:0}))};
 assert.ok(buildReactiveDispatch(args)[key].every(e=>e.travel_seconds>0));
});

test('resident Leisure work and inactive recipes cannot invent a second job for a well worker',()=>{
 const recipes=[{name:'water',facility:'Well',aniimo:['Water',1]}, {name:'other_water',facility:'Well',aniimo:['Water',1]},
 {name:'pearl',facility:'Tidewhisper Sandcastle',aniimo:['Leisure',1]}, {name:'rice',facility:'Carousel Mill',aniimo:['Artisanship',1]}];
 const p=buildReactiveDispatch({layout:{pieces:[{members:[{x:0,y:0,w:2,h:2,facility:'Well',crop:'water',batchWeight:60},
 {x:20,y:0,w:2,h:2,facility:'Tidewhisper Sandcastle',crop:'pearl',batchWeight:60},
 {x:10,y:0,w:2,h:2,facility:'Carousel Mill',crop:'rice',batchWeight:60,electric_level:3}]}],storages:[]},recipes,
 members:[{count:1,abilities:{Water:4,Leisure:4,Artisanship:4}}],busy:[1],routes:[{member:0,facility:'Well',item:'water',job_rate:1/60,jobs:[['',1]],walking:0}]});
 assert.equal(p['Tidewhisper Sandcastle|pearl|Production'],undefined);
 assert.equal(p['Well|water|Production'][0].travel_seconds,0);
});


test('a delivery reserve is priced only for real overload within the roster limit',()=>{
    const context={layout,recipes,members:[{count:1,abilities:{Fire:3,Hauling:3}}],
        busy:[1],permanent:[0],routes:[]};
    const plan={coin_items:[{facility:'Chimney Kiln',item_name:'ore',status:'producing',
        busy_units:1,cycle_time:30}]};
    const key='Chimney Kiln|ore|Hauling';
    const proposal=measureRosterDispatch(context,plan,null,2);
    assert.ok(proposal.delivery.some(([id,load])=>id===1 && load>0));
    assert.deepEqual(proposal.context.busy,[1,0]);
    assert.equal(context.members.length,1);
    assert.deepEqual(buildReactiveDispatch({...proposal.context,previous:proposal.policy})[key],proposal.policy[key]);
    for(const limit of [0,1])assert.equal(measureRosterDispatch(context,plan,null,limit).context,context);
    assert.equal(measureRosterDispatch(context,{},null,2).context,context);
    const spare={...context,busy:[0]};
    assert.equal(measureRosterDispatch(spare,plan,null,2).context,spare);
});

test('My Aniimo prefers a dedicated grower, then the lightest outside shift, excluding deliveries',()=>{
    const key='Farmland|crop|Dark';
    const team=[0,1,2].map(()=>({count:1,abilities:{Dark:3,Fire:2,Hauling:2}}));
    const route=(member,work,walking=0)=>({...routes[0],member, jobs:[['',work]],walking});
    const harvest={...routes[1],member:0,jobs:[['Reaping',.02]],walking:.01};
    const assign=(outside,busy)=>buildReactiveDispatch({layout,recipes,members:team,
        routes:[harvest,...outside],busy})[key].map(e=>[e.member,e.share]);
    // Two workshop jobs and their walks together take 11%. Member 2
    // has deliveries but no outside production, so can stay on the plots.
    const outside=[route(0,.05,.01),route(0,.04,.01),route(1,.10)];
    assert.deepEqual(assign(outside,[.14,.10,.45]),[[2,1]]);
    assert.deepEqual(assign([...outside,route(2,.2)],[.14,.10,.65]),[[1,1]]);
    assert.deepEqual(assign([...outside,route(1,.03),route(2,.2)],[.14,.13,.65]),[[0,1]]);
});

test('crop work uses a free sibling and keeps enough capacity for the complete harvest',()=>{
    const team=[{count:2,abilities:{Dark:3,Fire:3}},{count:1,abilities:{Dark:3,Fire:3}}];
    const assignments=[{...routes[0],jobs:[['',1]],walking:0},
        {...routes[0],member:1,jobs:[['',.2]],walking:0},
        {...routes[1],member:1,jobs:[['Reaping',.6]],walking:0}];
    const get=(routes,busy)=>buildReactiveDispatch({layout,recipes,members:team,routes,busy})['Farmland|crop|Dark'];
    assert.deepEqual(get(assignments,[1,.8]).map(e=>[e.member,e.share]),[[0,1]]);
    const more=[...assignments,{...assignments[2],member:0,jobs:[['Reaping',.6]]}];
    const shares=get(more,[1.6,.8]);
    assert.ok(shares.find(e=>e.member===0).share<=1/1.2+1e-8);
    assert.ok(Math.abs(shares.reduce((sum,e)=>sum+e.share,0)-1)<1e-9);
});

test('an unstarted workshop keeps its only operator when another idle Aniimo can reap',()=>{
    const team=[{count:1,abilities:{Dark:3,Fire:2}},{count:1,abilities:{Dark:3}},{count:1,abilities:{Fire:1,Dark:3}}];
    const policy=buildReactiveDispatch({layout,recipes,members:team,busy:[0,0,.6],
        routes:[{...routes[0],facility:'Mine',item:'shell',member:2,jobs:[['',.6]],walking:0}]});
    assert.deepEqual(policy['Farmland|crop|Dark'].map(e=>[e.member,e.share]),[[1,1]]);
    assert.deepEqual(policy['Chimney Kiln|ore|Production'].map(e=>[e.member,e.share]),[[0,1]]);
});

test('equally focused growers keep their harvest shares when a workshop worker is excluded',()=>{
    const members=[0,1,2].map(()=>({count:1,abilities:{Dark:3,Fire:2}}));
    const field=(member,load)=>({...routes[1],member,job_rate:load,jobs:[['Reaping',load]],walking:0});
    const p=buildReactiveDispatch({layout,recipes,members,busy:[.05,.05,.45],
        routes:[field(0,.05),field(1,.05),{...routes[0],member:2,jobs:[['',.45]],walking:0}]});
    assert.deepEqual(p['Farmland|crop|Dark'].map(e=>[e.member,e.share]),[[0,.5],[1,.5]]);
});

test('same-speed free operators share an open processor proportionally instead of pinning it to one worker',()=>{
    const recipe={name:'rough_lumber',facility:'Woodworking Bench',ingredients:['wood'],aniimo:['Artisanship',2]};
    const team=[
        {count:1,abilities:{Artisanship:4}},
        {count:1,abilities:{Artisanship:4}},
        {count:1,abilities:{Artisanship:4}},
    ];
    const work=[{member:0,facility:recipe.facility,item:recipe.name,job_rate:.02,jobs:[['',.7]]}];
    const benchLayout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:recipe.facility,crop:recipe.name,weight:1}]}],storages:[]};
    const p=buildReactiveDispatch({layout:benchLayout,recipes:[recipe],members:team,routes:work,busy:[.75,.1,.25],permanent:[0,0,0]});
    const shares=p['Woodworking Bench|rough_lumber|Production'];
    // All three deployed Artisanship 4 workers are free when batches start (0.95, 0.90, 0.75)
    assert.equal(shares.length,3);
    assert.ok(shares.every(e=>e.share>0.25 && e.share<0.40));
});

test('fresh hauling dispatch shares deliveries proportionally to free capacity across eligible couriers',()=>{
    const recipe={name:'rough_lumber',facility:'Woodworking Bench',ingredients:['wood'],aniimo:['Artisanship',2]};
    const team=[
        {count:1,abilities:{Hauling:4}},
        {count:1,abilities:{Hauling:4,Fire:4}},
        {count:1,abilities:{Hauling:3,Earth:3}},
    ];
    const benchLayout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:recipe.facility,crop:recipe.name,weight:1}]}],storages:[{x:4,y:0,w:2,h:2}]};
    const p=buildReactiveDispatch({layout:benchLayout,recipes:[recipe],members:team,routes:[],busy:[0,.5,.5],permanent:[0,0,0]});
    const shares=p['Woodworking Bench|rough_lumber|Hauling'];
    assert.equal(shares.length,3);
    // Free capacities are 1.0, 0.5, 0.5 => shares 50%, 25%, 25%
    assert.ok(Math.abs(shares.find(e=>e.member===0).share - 0.5) < 1e-6);
    assert.ok(Math.abs(shares.find(e=>e.member===1).share - 0.25) < 1e-6);
    assert.ok(Math.abs(shares.find(e=>e.member===2).share - 0.25) < 1e-6);
});

test('a multi-copy pool with one full-time Well copy gets zero Well travel and does not spill Well work onto its sibling',()=>{
    const waterRecipe={name:'water',facility:'Well',aniimo:['Water',3]};
    const cropRecipe={name:'crop',facility:'Farmland',jobs:[['Watering','Water',1]],yieldAmount:10};
    const multiLayout={
        pieces:[{members:[
            {x:0,y:0,w:2,h:2,facility:'Well',crop:'water',crew:0,load:1,cycle:1500,batchWeight:2.4},
            {x:30,y:0,w:2,h:2,facility:'Farmland',crop:'crop',load:1,cycle:60,batchWeight:60},
        ]}],
        storages:[{x:32,y:0,w:2,h:2}],
    };
    const team=[{count:2,abilities:{Water:3}}];
    const multiRoutes=[
        {member:0,facility:'Well',item:'water',job_rate:1/1500,jobs:[['',1]],walking:0},
        {member:0,facility:'Farmland',item:'crop',job_rate:1/60,jobs:[['Watering',0.5]],walking:0.05},
    ];
    const p=buildReactiveDispatch({layout:multiLayout,recipes:[waterRecipe,cropRecipe],members:team,busy:[1.55],routes:multiRoutes});
    assert.equal(p['Well|water|Production'][0].travel_seconds,0);
    // Copy 2's Watering approach must not be dragged 30 tiles back to Copy 1's dedicated Well.
    assert.equal(p['Farmland|crop|Water'][0].travel_seconds,0);
});

test('any level >= 1 of an element participates in open ingredient-fed processor pickup',()=>{
    const jar={name:'candied_strawberries',facility:'Pickling Jar',ingredients:['strawberry'],aniimo:['Dark',3]};
    const team=[
        {count:1,abilities:{Dark:4,Artisanship:4}},
        {count:1,abilities:{Water:3,Dark:2,Leisure:3}},
        {count:1,abilities:{Dark:1,Leisure:1}},
    ];
    const work=[{member:0,facility:jar.facility,item:jar.name,job_rate:.01,jobs:[['',.5]]}];
    const jarLayout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:jar.facility,crop:jar.name,weight:1}]}],storages:[]};
    const p=buildReactiveDispatch({layout:jarLayout,recipes:[jar],members:team,routes:work,busy:[.6,.3,.2],permanent:[0,0,0]});
    const shares=p['Pickling Jar|candied_strawberries|Production'];
    assert.equal(shares.length,3,'Dark 4, Dark 2, and Dark 1 workers all share open Pickling Jar pickup');
    assert.ok(shares.some(e=>e.member===1 && e.share>0.15),'Dark 2 worker gets a nonzero share');
    assert.ok(shares.some(e=>e.member===2 && e.share>0.15),'Dark 1 worker gets a nonzero share');
});

test('buildReactiveDispatch clamps assumed member capacity by member.count outside Hauling',()=>{
    const jar={name:'candied_strawberries',facility:'Pickling Jar',aniimo:['Dark',4],ingredients:[['strawberry',1]]};
    const rice={name:'rice',facility:'Farmland',jobs:[['Reaping','Dark',1]]};
    const team=[
        {count:1,abilities:{Dark:4},assumed:false},
        {count:1,abilities:{Dark:4},assumed:true},
    ];
    // Member 1 is an assumed template reduced to count=1 (with 1 permanent post) while
    // its previous busy was 1.4. Capacity must clamp to 1 (0 mobile copies), not jump to ceil(1.4)=2.
    const layoutBoth={pieces:[{members:[
        {x:0,y:0,w:2,h:2,facility:jar.facility,crop:jar.name,weight:1},
        {x:4,y:0,w:2,h:2,facility:rice.facility,crop:rice.name,weight:1},
    ]}],storages:[]};
    const p=buildReactiveDispatch({layout:layoutBoth,recipes:[jar,rice],members:team,routes:[],busy:[.5,1.4],permanent:[0,1]});
    const jarShares=p['Pickling Jar|candied_strawberries|Production'];
    const cropShares=p['Farmland|rice|Dark'];
    assert.ok(!jarShares.some(e=>e.member===1 && e.share>0),'clamped assumed template with 1 permanent post gets 0 processor share');
    assert.ok(!cropShares.some(e=>e.member===1 && e.share>0),'clamped assumed template with 1 permanent post gets 0 crop share');
});

test('nearly full worker (99.99% busy) does not grab stray micro-shares of open workshops or hauling',()=>{
    const bench={name:'rough_lumber',facility:'Woodworking Bench',aniimo:['Artisanship',3],ingredients:[['wood',1]]};
    const team=[
        {count:1,abilities:{Artisanship:4,Hauling:3},assumed:false}, // 99.99% busy on Aniipod Maker
        {count:1,abilities:{Artisanship:4,Hauling:4},assumed:false}, // 50% busy
    ];
    const layout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:bench.facility,crop:bench.name,weight:10}]}],storages:[{x:4,y:0,w:2,h:2}]};
    const p=buildReactiveDispatch({layout,recipes:[bench],members:team,routes:[],busy:[0.9999,0.5],permanent:[0,0]});
    const prod=p['Woodworking Bench|rough_lumber|Production']||[];
    const haul=p['Woodworking Bench|rough_lumber|Hauling']||[];
    assert.ok(!prod.some(e=>e.member===0 && e.share>0),'99.99%-busy worker must not grab stray open-workshop micro-share');
    assert.ok(!haul.some(e=>e.member===0 && e.share>0),'99.99%-busy worker must not grab stray hauling micro-share');
    assert.equal(prod[0]?.member,1);
    assert.equal(haul[0]?.member,1);
});

test('measureRosterDispatch prefers pure/non-family Hauling template over resident Leisure template for reserve courier',()=>{
    const recipe={name:'rough_lumber',facility:'Woodworking Bench',aniimo:['Artisanship',3],ingredients:[['wood',1]],yield:1};
    const members=[
        {count:1,abilities:{Artisanship:4},assumed:false},
        {count:6,abilities:{Ice:3,Hauling:3,Leisure:3},family:'1063',assumed:true}, // resident template (e.g. Sugarslime)
        {count:12,abilities:{Hauling:3},family:null,assumed:true},                 // pure hauling template
    ];
    const layout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:recipe.facility,crop:recipe.name,weight:100,batchWeight:100}]}],storages:[{x:20,y:0,w:2,h:2}]};
    const plan={coin_items:[{status:'producing',facility:recipe.facility,item_name:recipe.name,facility_count:1,busy_units:1,cycle_time:30}],roster_routes:[]};
    const measured=measureRosterDispatch({layout,recipes:[recipe],members,busy:[0.8,2,0],permanent:[0,2,0],routes:[]},plan,null,10);
    const haul=measured.policy['Woodworking Bench|rough_lumber|Hauling']||[];
    assert.ok(haul.some(e=>e.member===2 && e.share>0),'reserve courier uses pure non-family Hauling template');
    assert.ok(!haul.some(e=>e.member===1 && e.share>0),'resident Leisure template is not recruited as reserve courier');
});

test('identical owned members on shift pool open-processor pickup proportionally to active copies',()=>{
    const kiln={name:'coarse_sifted_ore',facility:'Chimney Kiln',aniimo:['Fire',1],ingredients:[['silver_ore',1]]};
    const team=[
        {count:2,abilities:{Fire:3,Dark:4,Artisanship:4},personalities:['Practical','Nimble'],family:null,assumed:false},
        {count:1,abilities:{Fire:3,Dark:4,Artisanship:4},personalities:['Nimble','Practical'],family:null,assumed:false},
    ];
    const layout={pieces:[{members:[{x:0,y:0,w:2,h:2,facility:kiln.facility,crop:kiln.name,weight:10}]}],storages:[{x:4,y:0,w:2,h:2}]};
    const p=buildReactiveDispatch({layout,recipes:[kiln],members:team,routes:[],busy:[2.0,0.02],permanent:[0,0]});
    const prod=p['Chimney Kiln|coarse_sifted_ore|Production']||[];
    const s0=prod.find(e=>e.member===0)?.share||0;
    const s1=prod.find(e=>e.member===1)?.share||0;
    assert.ok(Math.abs(s0-2/3)<1e-6,`2-copy clone gets 2/3 share, got ${s0}`);
    assert.ok(Math.abs(s1-1/3)<1e-6,`1-copy clone gets 1/3 share, got ${s1}`);
});
