import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import {refineStaffing} from '../web/staffing-search.js';

const wasm = new URL('../web/pkg/aniimax_bg.wasm', import.meta.url);
for (const [sand, canSwap] of [[800, true], [800000, false]]) {
test(canSwap ? 'a supply-limited kiln releases a faster producer from a permanent furnace post'
        : 'a continuously running kiln keeps its producer if a swap would change the output',
    {skip:!fs.existsSync(wasm)}, async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const highs = await highsModule({
        wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print(){}, printErr(){},
    });
    const input = {currency:'coins', always_running:true, aniimo:'roster',
        quest_income_per_day:{mineral_sand:sand}, level_up:{cost:[['coarse_sifted_ore',100]],stock:[]},
        fixed_homeland:{groups:[{facility:'Chimney Kiln',count:1,level:1,lit:false,powered:false}],
            climate:{'Heat Furnace':2},generators:0},
        roster:{members:[{count:2,abilities:{Fire:3,Artisanship:4}},{count:1,abilities:{Fire:2}}],
            environment:{'Heat Furnace':'Fire'}, residents:[], movement_seconds:5}};
    const payload = JSON.stringify(input), stage = JSON.stringify({pace:1});
    const problem = JSON.parse(pkg.exact_problem(payload, stage));
    const solve = async p => {
        const result = highs.solve(p.lp, {mip_rel_gap:0, mip_abs_gap:0});
        if (result.Status !== 'Optimal') return null;
        return {values:Array.from({length:p.variables}, (_,i)=>result.Columns['x'+i]?.Primal??0),
            objective:result.ObjectiveValue,proven:true};
    };
    const furnace = problem.variable_keys.indexOf('staff:Heat Furnace:owned:0#0');
    assert.ok(furnace >= 0);
    const incumbent = await solve({...problem,lp:problem.lp.replace('Subject To',
        'Subject To\n original_staff: x'+furnace+' = 2')});
    assert.ok(incumbent);
    const report = result => JSON.parse(pkg.exact_plan(payload, stage, JSON.stringify({...result,bound:0})));
    const before = report(incumbent);
    assert.equal(before.success, true, before.error);
    const after = report(await refineStaffing(problem, incumbent, solve));
    assert.equal(after.success, true, after.error);
    assert.equal(after.staffing.some(([building,member,count]) => building==='Heat Furnace' && member===1 && count===1), canSwap);
    const kilnRate = plan => plan.coin_items.filter(row=>row.item_name==='coarse_sifted_ore' && row.status==='producing')
        .reduce((total,row)=>total+row.busy_units/row.cycle_time,0);
    assert.ok(kilnRate(before)>0);
    assert.ok(Math.abs(kilnRate(before)-kilnRate(after))<1e-9);
    const days = plan => plan.roster_workload.reduce((a,b)=>a+b,0);
    if (canSwap) assert.ok(days(after) < days(before) - 1e-4);
    else assert.ok(Math.abs(days(after)-days(before)) < 1e-8);
    assert.equal(after.level_up.seconds,before.level_up.seconds);
});
}

test('a shorter shift cannot spread one active worker across two new workers',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const p={variables:3,lp:'Maximize\n obj: + 1 x0\nSubject To\n jobs: x0 + x1 + x2 = 1\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 0.5\n 0 <= x2 <= 0.5\nEnd\n',
        staffing_groups:[[0,1,2]],
        staffing_pools:[0.8,0.4,0.4].map((time,i)=>({work:[[i,time]],crop:[],anchors:[],reserve:false,active:null}))};
    const before={values:[1,0,0]},after=await refineStaffing(p,before,async problem=>{
        const result=highs.solve(problem.lp);
        assert.equal(result.Status,'Optimal');
        return {values:[0,1,2].map(i=>result.Columns['x'+i].Primal)};
    });
    assert.deepEqual(after.values,before.values);
});

test('a quicker workshop worker keeps the slack needed for its existing harvest jobs',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const p={variables:3,lp:'Maximize\n obj: + 1 x0\nSubject To\n harvest: x0 = 1\n workshop: x1 + x2 = 1\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= 1\nEnd\n',
        staffing_groups:[[0],[1,2]],staffing_pools:[
            {work:[[0,0.4],[2,0.2]],crop:[0],anchors:[],reserve:false,active:null},
            {work:[[1,0.8]],crop:[],anchors:[],reserve:false,active:null},
        ]};
    const original={values:[1,1,0]};
    const after=await refineStaffing(p,original,async problem=>{
        const result=highs.solve(problem.lp);
        assert.equal(result.Status,'Optimal');
        return {values:[0,1,2].map(i=>result.Columns['x'+i].Primal)};
    });
    assert.deepEqual(after.values,original.values);
});

import {refineElectricStaffing} from '../web/electric-staffing.js';
test('draft staffing reuses feasible physical shifts below the relaxed target and retries missing results',async()=>{
    const problem={variables:3,variable_keys:['rate:ore','rate:ore:electric','extra#0'],
        recipe_options:[[0,'ore','Chimney Kiln',false,false,1],[1,'ore','Chimney Kiln',false,true,1]],
        lp:'Maximize\n obj: x0\nSubject To\nBounds\n 0 <= x2 <= 1\nGeneral\n x2\nEnd',
        staffing_pools:[{work:[[0,1]],anchors:[],crop:[]}]};
    const input={roster:{members:[]},always_running:true,map_dispatch_pending:true,
        facilities:{'Chimney Kiln':[{count:1,level:2}]}};
    for(const fail of ['none','count','work','replay','below-target']){
        const calls=[];
        const solve=async(model,settings,unused,seed)=>{
            const phase=settings.objective_target!=null?'replay':model.lp.includes('minimum_team:')?'work':
                model.primary_objective.length===1?'count':'original';
            calls.push(phase);
            const integers=model.lp.split('\nGeneral\n')[1].split('\nEnd')[0].trim().split(/\s+/);
            assert.equal(integers.includes('x2'),phase==='replay'||phase==='original');
            assert.ok(integers.includes('x3'));
            if(phase==='replay')assert.deepEqual(seed,[1,0,0,1]);
            if(phase==='replay' && fail==='below-target')return {proven:false,values:[1,0,0,1],objective:-11};
            if(phase===fail)return phase==='replay'?null:{proven:false,values:[1,0,0,1],objective:-1};
            return {proven:true,objective:0,values:[0,1,0,0]};
        };
        const result=await refineElectricStaffing(problem,{values:[1,0,0]},solve,{input});
        assert.deepEqual(result.values,fail==='below-target'?[1,0,0]:[0,1,0]);
        assert.deepEqual(calls,fail==='count'?['count','original']:fail==='work'?['count','work','original']:
            fail==='replay'?['count','work','replay','original']:['count','work','replay']);
    }
});
test('an idle owned copy can take a reserve furnace post while its sibling keeps the harvest shift',async()=>{
    const keys=['rate:crop','staff:Heat Furnace:owned:0#0','staff:Heat Furnace:reserve#0'];
    const p={variables:3,variable_keys:keys,lp:'Maximize\n obj: x0\nSubject To\n furnace: x1 + x2 = 1\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= 1\nGeneral\n x1 x2\nEnd',
        recipe_options:[[0,'crop','Farmland',false,false,1]],recipe_variables:[[0,'crop']],
        staffing_pools:[{work:[[0,.25],[1,1]],crop:[0],anchors:[1],reserve:false},
            {work:[[2,1]],crop:[],anchors:[2],reserve:true}]};
    const before={values:[1,0,1]};
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    for(const [count,helpers,canMove] of [[1,0,false],[2,0,true],[2,1,false]]){
        const input={roster:{dispatch:{measured:[]},members:[{count}]},crop_peak_helpers:[helpers]};
        const solve=async model=>{
            const result=highs.solve(model.lp);
            assert.equal(result.Status,'Optimal');
            return {values:model.variable_keys.map((_,v)=>result.Columns['x'+v].Primal)};
        };
        const chosen=await refineElectricStaffing(p,before,solve,{input});
        assert.deepEqual(chosen.values,canMove?[1,1,0]:before.values);
        // A neighborhood solve can return its incumbent. Check the physical
        // post transfer independently and retain only a native-verified swap.
        for(const loss of [0,1]){
            const checked=await refineStaffing(p,before,async()=>null,{
                input,
                report:values=>({success:true,rate_per_second:100-loss*values[1]})
            });
            assert.deepEqual(checked.values,canMove && !loss?[1,1,0]:before.values);
        }
    }
});
test('the final My Aniimo shift keeps income, selected priorities and RV time',async()=>{
    const before={values:[1,0]},values=[0,1];
    const pool=(v,seconds)=>({work:[[v,seconds]],crop:[],anchors:[],reserve:false,active:null});
    const problem={variables:2,lp:'Maximize\n obj: x0\nSubject To\nBounds\nEnd',staffing_groups:[[0,1]],
        staffing_pools:[pool(0,1),pool(1,.5)]};
    const baseline={success:true,rate_per_second:10,level_up_preview:{seconds:100},priorities:[{target:'wood',per_second:5}]};
    for(const change of [{},{rate_per_second:9.99},{level_up_preview:{seconds:101}},{priorities:[{target:'wood',per_second:4}]}]){
        const result=await refineStaffing(problem,before,async()=>({values}),{input:{roster:{dispatch:{measured:[]}}},
            report:shift=>shift===before.values?baseline:{...baseline,...change}});
        assert.deepEqual(result.values,Object.keys(change).length?before.values:values);
    }
});
test('measured staffing uses an owned resident and keeps only the lamps required for coverage',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const original=[0,2,2,2];
    const keys=['rate:pearl:owned','rate:pearl:reserve','environment:Sunlamp:Adequate:light','sold:pearl'];
    for(const required of [1,2]){
        const problem={variables:4,variable_keys:keys,
            lp:'Maximize\n obj: x3\nSubject To\n pearl: x0 + x1 - x3 = 0\n light: x2 >= '+required+
                '\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 2\n 0 <= x2 <= 2\nGeneral\n x0 x1 x2\nEnd',
            recipe_options:[0,1].map(v=>[v,'pearl','Tidewhisper Sandcastle',true,false,1]),
            recipe_variables:[[0,'pearl'],[1,'pearl']],staffing_groups:[[0,1]],
            staffing_pools:[0,1,2].map(v=>({work:[[v,1]],anchors:[],crop:[],reserve:v!==0,active:null})),
            primary_objective:[[3,1]]};
        const solve=async(model,settings)=>{
            const solution=highs.solve(model.lp,settings);
            assert.equal(solution.Status,'Optimal');
            return {values:Array.from({length:model.variables},(_,i)=>solution.Columns['x'+i]?.Primal??0)};
        };
        const result=await refineElectricStaffing(problem,{values:original},solve,{input:{roster:{dispatch:{'Mill|flour|Production':[]}}}});
        assert.deepEqual(result.values,[1,1,required,2]);
    }
});
for(const mode of ['minimum','best']){
    test(mode+' prefers E-mode only when total occupied Aniimo and every priority are preserved',async()=>{
        const keys=['rate:ore#0','rate:ore__electric1#0','sold:ore#0','generators#0'];
        const problem={variable_keys:keys,variables:4,
            lp:'Maximize\n obj: x2\nSubject To\n power: x1 - x3 <= 0\nBounds\nGeneral\n x3\nEnd',
            recipe_options:[[0,'ore','Mine',true,false,1],[1,'ore','Mine',true,true,1]],primary_objective:[[2,1]]};
        const pkg={get_all_items:()=>JSON.stringify([{name:'ore',aniimo:['Earth',1]}])};
        const makeReport=(extra={})=>([manual,,sale,generators])=>({success:true,rate_per_second:sale,power_generators:generators,
            level_up_preview:{seconds:100},priorities:[{target:'aniimo_exp',per_second:5}],...extra,
            coin_items:[...(extra.fixedItems??[]),...(manual?[{status:'producing',facility:'Mine',item_name:'ore',facility_count:1,
                aniimo_tasks:[{ability:'Earth',level:1,busy:manual}]}]:[])]});
        const candidate={values:[0,.4,.4,1]},solve=async()=>candidate;
        const options={pkg,input:{aniimo:mode},report:makeReport()};
        // Switching 0.4 manual (1 Earth Aniimo) to E-mode (1 Lightning generator) keeps people=1 and reduces manual work.
        const staffed={values:[.4,0,.4,0]};
        assert.deepEqual((await refineElectricStaffing(problem,staffed,solve,options)).values,candidate.values);
        // If another manual job keeps the Earth Aniimo occupied, adding a generator raises people 1 -> 2 and is rejected.
        const sharedEarth={...options,report:makeReport({fixedItems:[{status:'producing',facility:'Mine',item_name:'clay',facility_count:1,
            aniimo_tasks:[{ability:'Earth',level:1,busy:.2}]}]})};
        assert.equal(await refineElectricStaffing(problem,staffed,solve,sharedEarth),staffed);
        // Switching to E-mode on an already-running generator reduces both people and manual work.
        const runningGenerator={values:[.4,0,.4,1]};
        assert.deepEqual((await refineElectricStaffing(problem,runningGenerator,solve,options)).values,candidate.values);
        // Any loss in income, upgrade ETA, or another priority rejects the E-mode switch.
        const losingIncome=async()=>({values:[0,.4,.39,1]});
        assert.equal(await refineElectricStaffing(problem,runningGenerator,losingIncome,options),runningGenerator);
        const losingPriority={...options,report:vals=>({...makeReport()(vals),
            priorities:[{target:'aniimo_exp',per_second:vals[1]>0?4.9:5}]})};
        assert.equal(await refineElectricStaffing(problem,runningGenerator,solve,losingPriority),runningGenerator);
        const slowerUpgrade={...options,report:vals=>({...makeReport()(vals),
            level_up_preview:{seconds:vals[1]>0?101:100}})};
        assert.equal(await refineElectricStaffing(problem,runningGenerator,solve,slowerUpgrade),runningGenerator);
    });
}
test('My Aniimo switches fractional manual work to E-mode with a new generator when occupied Aniimo and priorities stay equal',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const keys=['rate:candied_strawberries#0','rate:candied_strawberries__electric4#0','sold:candied_strawberries#0','staff:Crackle Generator:owned:1#0'];
    const problem={variable_keys:keys,variables:4,
        lp:'Maximize\n obj: x2\nSubject To\n out: x0 + x1 - x2 = 0\n pwr: 144 x1 - 1000 x3 <= 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 2\n 0 <= x2 <= 1\n 0 <= x3 <= 1\nGeneral\n x3\nEnd',
        recipe_options:[[0,'candied_strawberries','Pickling Jar',false,false,1],[1,'candied_strawberries','Pickling Jar',false,true,1]],
        primary_objective:[[2,1]],
        staffing_pools:[
            {work:[[0,0.75]],anchors:[],crop:[],reserve:false,active:null},
            {work:[[3,1]],anchors:[3],crop:[],reserve:false,active:null},
        ]};
    const solve=async(model,settings)=>{
        const r=highs.solve(model.lp,settings);
        assert.equal(r.Status,'Optimal');
        return {values:Array.from({length:model.variables},(_,i)=>r.Columns['x'+i]?.Primal??0)};
    };
    const original=[1,0,1,0];
    const baseReport=vals=>({success:true,rate_per_second:vals[2],level_up_preview:{seconds:500},
        priorities:[{target:'aniimo_exp',per_second:10},{target:'coins',per_second:vals[2]}]});
    const input={always_running:true,roster:{members:[{count:1,abilities:{Dark:4}},{count:1,abilities:{Lightning:4}}],dispatch:{'Pickling Jar|candied_strawberries|Production':[]}}};
    // 0.75 manual Dark Aniimo -> 0 manual + 1 Lightning generator: people stays 1, priorities stay identical -> switches to E-mode.
    const switched=await refineElectricStaffing(problem,{values:original},solve,{input,report:baseReport});
    assert.ok(Math.abs(switched.values[1]-1)<1e-9);
    assert.equal(Math.round(switched.values[3]),1);
    // If switching would drop any priority, keep the incumbent.
    const priorityDrop=vals=>({...baseReport(vals),priorities:[{target:'aniimo_exp',per_second:vals[1]>0.1?9.9:10},{target:'coins',per_second:vals[2]}]});
    assert.deepEqual((await refineElectricStaffing(problem,{values:original},solve,{input,report:priorityDrop})).values,original);
    // If switching would add a reserve Aniimo (Lightning is reserve), keep the incumbent.
    const reserveProblem={...problem,staffing_pools:[problem.staffing_pools[0],{...problem.staffing_pools[1],reserve:true}]};
    assert.deepEqual((await refineElectricStaffing(reserveProblem,{values:original},solve,{input,report:baseReport})).values,original);
});
test('My Aniimo spends limited power on a contested ingredient when earnings and team size are equal',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const recipes=[{name:'flour',facility:'Carousel Mill',raw_materials:['wheat'],aniimo:['Wind',3]},
        {name:'sugar',facility:'Simmering Pot',raw_materials:['wheat'],aniimo:['Fire',3]},
        {name:'fabric',facility:'Joy Wheel Loom',raw_materials:['yarn'],aniimo:['Wind',3]}];
    const pkg={get_all_items:()=>JSON.stringify(recipes)}, members=[3,4].map(Wind=>({abilities:{Wind}}));
    const original=[.4,0,0,.4,.4,.4];
    const keys=['rate:flour','rate:flour__electric','rate:fabric','rate:fabric__electric','rate:sugar','sold:total'];
    const problem={variable_keys:keys,variables:6,lp:'Maximize\n obj: x5\nSubject To\n power: x1 + x3 <= 0.4\nBounds\nGeneral\nEnd',
        primary_objective:[[5,1]],recipe_options:[[0,'flour','Carousel Mill',false,false,1],[1,'flour','Carousel Mill',false,true,1],
            [2,'fabric','Joy Wheel Loom',false,false,1],[3,'fabric','Joy Wheel Loom',false,true,1],[4,'sugar','Simmering Pot',false,false,1]],
        staffing_pools:[{work:[[0,.25],[2,1],[4,.5]],anchors:[],crop:[],reserve:false,active:null}]};
    const report=()=>({success:true,rate_per_second:1,roster_workload:[.4,.2],coin_items:recipes.map(r=>({item_name:r.name,status:'producing',busy_units:.4,facility_count:1,cycle_time:1}))});
    // The original dispatch sent every batch to Wind 3. The other active
    // worker can still take a request, so that nominal share cannot hide risk.
    const dispatch={'Carousel Mill|flour|Production':[{member:0,share:1}]};
    const phases=[];
    const solve=async(model,options)=>{
        const r=highs.solve(model.lp,options);
        assert.equal(r.Status,'Optimal');
        const maxCoeff=Math.max(...model.primary_objective.map(([,c])=>Math.abs(c)));
        phases.push({maxCoeff,hasRiskBound:model.lp.includes('power_shift_risk:')});
        return {values:Array.from({length:model.variables},(_,i)=>r.Columns['x'+i]?.Primal??0)};
    };
    const settings={input:{always_running:true,roster:{members,dispatch}},pkg,report};
    const result=await refineElectricStaffing(problem,{values:original},solve,settings);
    // Two-phase contested-shift solve: phase 1 uses unit weights (-1) with no risk bound,
    // phase 2 constrains power_shift_risk without Big-M distortion.
    assert.equal(phases.length,2);
    assert.equal(phases[0].maxCoeff,1);
    assert.equal(phases[0].hasRiskBound,false);
    assert.equal(phases[1].hasRiskBound,true);
    assert.ok(phases[1].maxCoeff<10);
    assert.ok(Math.abs(result.values[1]-.4)<1e-9);
    assert.equal(result.values[5],.4);
    const loss=values=>({...report(),rate_per_second:values[1] > .01 ? .999 : 1});
    assert.deepEqual((await refineElectricStaffing(problem,{values:original},solve,{...settings,report:loss})).values,original);
    const idle=()=>({...report(),roster_workload:[.4,0]});
    assert.deepEqual((await refineElectricStaffing(problem,{values:original},solve,{...settings,report:idle})).values,original);
    const surplus=()=>({...report(),income_streams:[{item_name:'wheat',units_per_second:1}]});
    assert.deepEqual((await refineElectricStaffing(problem,{values:original},solve,{...settings,report:surplus})).values,original);
});
test('fixed-output E-mode saves a whole Fire worker before relieving a larger shared Earth shift',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const keys=['rate:a#0','rate:a__electric1#0','rate:b#0','rate:b__electric1#0','rate:c#0','sold:a#0','generators#0'];
    const original=[.84,0,.15,0,.06,.84,1];
    const p={lp:'Maximize\n obj: x5\nSubject To\n power: x1 + 6 x3 <= 1\n sale: x0 + x1 - x5 = 0\nBounds\n'+
        keys.map((k,i)=>' 0 <= x'+i+' <= 1').join('\n')+'\nGeneral\n x6\nEnd',
        variables:keys.length,variable_keys:keys,recipe_options:[[0,'a','Mine',true,false,1],[1,'a','Mine',true,true,1],
            [2,'b','Stove',false,false,1],[3,'b','Stove',false,true,1],[4,'c','Mine',true,false,1]],
        primary_objective:[[5,1]],staffing_pools:[[[0,1],[4,1]],[[2,1]],[[6,1]]].map(work=>({work,crop:[],anchors:[],active:null}))};
    p.lp=p.lp.replace(' power:', ' keep_generator: x6 = 1\n power:');
    const solve=async model=>{
        const r=highs.solve(model.lp,{mip_rel_gap:0});
        assert.equal(r.Status,'Optimal');
        return {values:Array.from({length:model.variables},(_,i)=>r.Columns['x'+i]?.Primal??0)};
    };
    const r=await refineElectricStaffing(p,{values:original},solve);
    assert.ok(Math.abs(r.values[3]-.15)<1e-9);
    assert.equal(r.values[5],original[5]);
    assert.equal(r.values[6],1);
});

import {compactMeasuredTeam} from '../web/measured-team.js';

test('a measured kiln shift releases either Fire worker only when the deployed team can finish every batch',
    {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const ore='coarse_sifted_ore',facility='Chimney Kiln',key=facility+'|'+ore+'|Production';
    const members=[{count:1,abilities:{Fire:4}},{count:1,abilities:{Fire:3}},{count:1,abilities:{Earth:1}}];
    const dispatch={[key]:[0,1].map(member=>({member,share:.5,travel_seconds:0}))};
    for(const [sand,expected] of [[8000,[0,1,1]],[80000,[1,0,1]],[120000,null]]){
        const input={currency:'coins',always_running:true,always_running_recipes:[ore],aniimo:'roster',priorities:['coins'],
            quest_income_per_day:{mineral_sand:sand},roster:{members,environment:{},residents:[],dispatch,movement_seconds:0},
            fixed_homeland:{groups:[{facility,count:2,level:1,lit:false,powered:false},
                {facility:'Mine',count:1,level:1,lit:false,powered:false}],climate:{},generators:0}};
        const payload=JSON.stringify(input),stage=JSON.stringify({maximize_material_work:true});
        const model=JSON.parse(pkg.exact_problem(payload,stage)),solution=highs.solve(model.lp);
        assert.equal(solution.Status,'Optimal');
        const values=model.variable_keys.map((_,v)=>solution.Columns['x'+v]?.Primal??0);
        const plan=JSON.parse(pkg.exact_plan(payload,stage,JSON.stringify({values,proven:false,bound:0,verify_only:true})));
        assert.equal(plan.success,true,plan.error);
        Object.assign(plan,{continuous_production_checked:true,continuous_checked_recipes:[ore],
            comparison_seed:{keys:model.variable_keys,values},comparison_goals:{floors:[],currency:'coins'},
            comparison_scores:{material_work:model.primary_objective.reduce((n,[v,c])=>n+values[v]*c,0)},
            continuous_upper_bounds:[[JSON.stringify(['coins',{floors:[]}]),plan.rate_per_second]],
            crop_peaks:{counts:[1,1,1],completion:0,targetSeconds:21},reactive_dispatch:dispatch,delivery_assignments:[]});
        const rate=p=>p.roster_routes.filter(r=>r.item===ore).reduce((sum,r)=>sum+r.job_rate,0);
        const context={members,busy:plan.roster_workload,permanent:[0,0,0],routes:plan.roster_routes,
            recipes:[{name:ore,facility,ingredients:['mineral_sand'],workload:34,aniimo:['Fire',2]}],
            layout:{storages:[],pieces:[{members:[{facility,crop:ore,x:0,y:0,w:4,h:4,batchWeight:rate(plan)*3600}]}]}};
        const result=compactMeasuredTeam(pkg,highs,{input,plan,context,limit:3});
        if(expected){
            assert.deepEqual(result.crop_peaks.counts,expected);
            assert.ok(Math.abs(rate(result)-rate(plan))<1e-9);
            assert.ok(Math.abs(result.rate_per_second-plan.rate_per_second)<1e-9);
            assert.equal(result.roster_dispatch[key].length,1);
            assert.equal(result.roster_dispatch[key][0].share,1);
        }else assert.equal(result,null);
    }
});

test('a harvest worker can lend an idle copy to a resident post while preserving every recipe rate',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const keys=['rate:crop','rate:pearl:owned','rate:pearl:reserve','units:pearl:owned','units:pearl:reserve'];
    const problem={variables:5,variable_keys:keys,
        lp:['Maximize',' obj: x0','Subject To',' owned: x1 - x3 = 0',' reserve: x2 - x4 = 0',
            ' residence: x3 + x4 = 1','Bounds',...keys.map((_,i)=>' 0 <= x'+i+' <= 1'),'General',' x3',' x4','End'].join('\n'),
        recipe_options:[[0,'crop','Farmland',true,false,1],[1,'pearl','Sandcastle',true,false,1],[2,'pearl','Sandcastle',true,false,1]],
        recipe_variables:[[0,'crop'],[1,'pearl'],[2,'pearl'],[3,'pearl'],[4,'pearl']],
        staffing_groups:[[0],[1,2],[3,4]],
        staffing_pools:[{work:[[0,.25],[3,1]],crop:[0],anchors:[3],reserve:false},
            {work:[[4,1]],crop:[],anchors:[4],reserve:true}]};
    const solve=async model=>{
        const solution=highs.solve(model.lp);assert.equal(solution.Status,'Optimal');
        return {values:model.variable_keys.map((_,v)=>solution.Columns['x'+v].Primal)};
    };
    for(const helpers of [0,1]){
        const before={values:[1,0,1,0,1]},input={roster:{dispatch:{measured:[]},members:[{count:2}]},crop_peak_helpers:[helpers]};
        const after=await refineElectricStaffing(problem,before,solve,{input});
        assert.deepEqual(after.values,helpers?before.values:[1,1,0,1,0]);
    }
});

test('an idle Royalby takes both reserve loom jobs before and after their routes are measured', {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const recipes=[
        {name:'wool_fabric',facility:'Joy Wheel Loom',ingredients:['woolen_yarn'],aniimo:['Wind',3]},
        {name:'woolen_yarn',facility:'Joy Wheel Loom',ingredients:['wool'],aniimo:['Wind',2]},
    ];
    const members=[{count:1,abilities:{Wind:4,Light:3,Artisanship:4}},{count:1,abilities:{Leisure:4},family:'1026'}];
    const dispatch=Object.fromEntries(recipes.map(r=>[r.facility+'|'+r.name+'|Production',[{member:2,share:1,travel_seconds:0}]]));
    const names=['wool',...recipes.map(r=>r.name)];
    const input={currency:'coins',always_running:true,always_running_recipes:names,restrict_to_checked_recipes:true,
        exclude:JSON.parse(pkg.get_all_items()).map(r=>r.name).filter(n=>!names.includes(n)),
        facilities:{'Joy Wheel Loom':[{count:2,level:3}],'Nimbus Bed':[{count:1,level:1}]},
        aniimo:'roster',priorities:['coins'],
        roster:{members,environment:{},residents:['Nimbus Bed'],dispatch,movement_seconds:0}};
    const draftInput={...input,map_dispatch_pending:true,roster:{...input.roster,dispatch:{},movement_seconds:10}};
    const draftPayload=JSON.stringify(draftInput),draftModel=JSON.parse(pkg.exact_problem(draftPayload,'{}'));
    const solve=model=>{
        const result=highs.solve(model.lp);
        assert.equal(result.Status,'Optimal');
        return {values:model.variable_keys.map((_,v)=>result.Columns['x'+v]?.Primal??0)};
    };
    const holdReserve=draftModel.variable_keys.flatMap((k,v)=>k.startsWith('rate:') &&
        (k.includes('__byowned:0') || k.includes('__byreserve:{"Leisure"')) ? [' draft_'+v+': x'+v+' = 0'] : []);
    const original=solve({...draftModel,lp:draftModel.lp.replace('Subject To','Subject To\n'+holdReserve.join('\n'))});
    const report=values=>JSON.parse(pkg.exact_plan(draftPayload,'{}',JSON.stringify({values,verify_only:true,proven:false,bound:0})));
    assert.deepEqual(report(original.values).roster_routes.map(r=>r.member),[2,2]);
    const draft=report((await refineStaffing(draftModel,original,solve,{input:draftInput,report})).values);
    assert.deepEqual(draft.roster_routes.map(r=>r.member),[0,0]);
    assert.ok(Math.abs(draft.rate_per_second-report(original.values).rate_per_second)<1e-9);

    const payload=JSON.stringify(input),model=JSON.parse(pkg.exact_problem(payload,'{}'));
    const result=highs.solve(model.lp);
    assert.equal(result.Status,'Optimal');
    const values=model.variable_keys.map((_,v)=>result.Columns['x'+v]?.Primal??0);
    const plan=JSON.parse(pkg.exact_plan(payload,'{}',JSON.stringify({values,proven:true,bound:result.ObjectiveValue,verify_only:true})));
    assert.equal(plan.success,true,plan.error);
    assert.equal(plan.assumed_aniimo[0][1],'Wind');
    assert.deepEqual(plan.roster_routes.map(r=>r.member),[2,2]);
    Object.assign(plan,{continuous_production_checked:true,continuous_checked_recipes:names,comparison_seed:{keys:model.variable_keys,values},
        comparison_goals:{floors:[],currency:'coins'},continuous_upper_bounds:[[JSON.stringify(['coins',{floors:[]}]),plan.rate_per_second]],
        crop_peaks:{counts:[0,1,1],targetSeconds:21,completion:0},reactive_dispatch:dispatch});
    const sites=plan.roster_routes.map((r,i)=>({facility:r.facility,crop:r.item,x:i*4,y:0,w:2,h:2,batchWeight:r.job_rate*3600}));
    const pools=[...members];
    for(const [id,ability,level,count,family] of plan.assumed_aniimo)pools[id]={count,family,abilities:{[ability]:level},assumed:true};
    const context={members:pools,busy:plan.roster_workload,
        permanent:[0,1,0],routes:plan.roster_routes,recipes,layout:{pieces:[{members:sites}],storages:[]}};
    const after=compactMeasuredTeam(pkg,highs,{input,plan,context,limit:2});
    assert.ok(after,'replace the reserve while keeping the same number of workers');
    assert.deepEqual(after.crop_peaks.counts,[1,1,0]);
    assert.deepEqual(after.roster_routes.map(r=>[r.item,r.member]),plan.roster_routes.map(r=>[r.item,0]));
    assert.ok(Math.abs(after.rate_per_second-plan.rate_per_second)<1e-9);
});

test('an idle Sparki takes an equivalent furnace post from Magmarex even if the staffing solve retains its incumbent', async()=>{
    const problem={variables:2,variable_keys:['staff:Heat Furnace:owned:0#0','staff:Heat Furnace:owned:1#0'],
        climate_skills:[[0,11],[1,2]],staffing_pools:[0,1].map(v=>({anchors:[v],work:[[v,1]],crop:[],reserve:false}))};
    const input={roster:{members:[{count:1,abilities:{Fire:4,Dark:3,Hauling:4}},{count:1,abilities:{Fire:2}}],
        dispatch:{measured:[]}}};
    for(const [helpers,valid,expected] of [[0,true,[0,1]],[1,true,[1,0]],[0,false,[1,0]]]){
        const shift=await refineStaffing(problem,{values:[1,0]},async()=>null,{input:{...input,crop_peak_helpers:[0,helpers]},
            report:values=>({success:valid||values[1]===0,rate_per_second:1})});
        assert.deepEqual(shift.values,expected);
    }
});

test('the native plan verifies Sparki at the furnace with the same mine output', {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const input={currency:'coins',aniimo:'roster',always_running:true,
        fixed_homeland:{groups:[{facility:'Mine',count:1,level:1,lit:false,powered:false}],climate:{'Heat Furnace':1},generators:0},
        roster:{members:[{count:1,abilities:{Fire:4,Dark:3,Hauling:4}},{count:1,abilities:{Fire:2}},{count:1,abilities:{Earth:3}}],
            environment:{'Heat Furnace':'Fire'},residents:[],movement_seconds:0}};
    const payload=JSON.stringify(input),problem=JSON.parse(pkg.exact_problem(payload,'{}'));
    const furnace=problem.variable_keys.indexOf('staff:Heat Furnace:owned:0#0');
    const solved=highs.solve(problem.lp.replace('Subject To','Subject To\n initial_furnace: x'+furnace+' = 1'));
    assert.equal(solved.Status,'Optimal');
    const original={values:problem.variable_keys.map((_,v)=>solved.Columns['x'+v]?.Primal??0)};
    const report=values=>JSON.parse(pkg.exact_plan(payload,'{}',JSON.stringify({values,proven:false,bound:0,verify_only:true})));
    const before=report(original.values);
    assert.deepEqual(before.staffing,[['Heat Furnace',0,1]]);
    const after=report((await refineStaffing(problem,original,async()=>null,{input,report})).values);
    assert.equal(after.success,true,after.error);
    assert.deepEqual(after.staffing,[['Heat Furnace',1,1]]);
    assert.deepEqual(after.roster_workload,[0,1,before.roster_workload[2]]);
    assert.equal(after.rate_per_second,before.rate_per_second);
});

test('always_running omits dominated crop WorkPosts and prioritizes freeing Hauling couriers from climate posts', {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const input={currency:'coins',aniimo:'roster',always_running:true,
        facilities:{'Farmland':[{count:4,level:1}],'Heat Furnace':[{count:1,level:1}]},
        roster:{members:[
            {count:1,abilities:{Fire:3,Hauling:4}},
            {count:1,abilities:{Fire:3,Wind:4}},
            {count:1,abilities:{Grass:3,Dark:3,Water:3}},
        ],environment:{'Heat Furnace':'Fire'},residents:[],movement_seconds:15}};
    const model=JSON.parse(pkg.exact_problem(JSON.stringify(input),'{}'));
    // No crop WorkPost integers should be created under always_running when mobile work dominates.
    assert.equal(model.variable_keys.filter(k=>k.startsWith('post:wheat:')).length, 0);
    // Equal skill-sum workers on Heat Furnace: the Hauling 4 courier gets a higher climate_skills penalty.
    const idxCourier=model.variable_keys.indexOf('staff:Heat Furnace:owned:0#0');
    const idxWind=model.variable_keys.indexOf('staff:Heat Furnace:owned:1#0');
    const skills=new Map(model.climate_skills);
    assert.ok(skills.get(idxCourier) > skills.get(idxWind), `expected courier penalty (${skills.get(idxCourier)}) > non-courier (${skills.get(idxWind)})`);
});

test('prefers putting an assumed worker on a static climate post over using an assumed workshop worker when owned Aniimo is more effective on workshops', async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    // Owned Royalby {Wind:4, Light:3, Artisanship:4} is initially stuck on Sunlamp (x0=1),
    // while ASSUMED Wind Lv.3 runs a Wind workshop (x3=1, load 0.35). Swapping Royalby onto
    // the workshop (x2=1, load 0.22) and placing ASSUMED Light on Sunlamp (x1=1) keeps reserve
    // headcount = 1, eliminates non-climate reserves, and reduces total work-days.
    const keys=[
        'staff:Sunlamp:owned:0#0',
        'staff:Sunlamp:reserve:{"Light": 3}:None#0',
        'rate:milled_rice__byowned:0#0',
        'rate:milled_rice__byreserve:{"Wind": 3}:None#0',
    ];
    const lp=[
        'Maximize',
        ' obj: + 1 x2 + 1 x3',
        'Subject To',
        ' sunlamp: + 1 x0 + 1 x1 = 1',
        ' royalby_cap: + 1 x0 + 0.22 x2 <= 1',
        ' workshop: + 1 x2 + 1 x3 = 1',
        'Bounds',
        ' 0 <= x0 <= 1',
        ' 0 <= x1 <= 1',
        ' 0 <= x2 <= 1',
        ' 0 <= x3 <= 1',
        'General',
        ' x0',
        ' x1',
        'End',
    ].join('\n');
    const problem={
        variables:4,
        variable_keys:keys,
        lp,
        staffing_groups:[[2,3]],
        climate_skills:[[0,41],[1,9]],
        staffing_pools:[
            {work:[[0,1],[2,0.22]],anchors:[0],crop:[],reserve:false,active:null},
            {work:[[1,1]],anchors:[1],crop:[],reserve:true,active:null},
            {work:[[3,0.35]],anchors:[],crop:[],reserve:true,active:null},
        ],
    };
    const solve=async model=>{
        const res=highs.solve(model.lp);
        assert.equal(res.Status,'Optimal');
        return {values:model.variable_keys.map((_,v)=>res.Columns['x'+v]?.Primal??0)};
    };
    const after=await refineStaffing(problem,{values:[1,0,0,1]},solve);
    const expected=[0,1,1,0];
    assert.equal(after.values.length,expected.length);
    for(let i=0;i<expected.length;i++)assert.ok(Math.abs(after.values[i]-expected[i])<1e-9,`x${i}=${after.values[i]} expected ${expected[i]}`);
});

test('Lunara (Light 3, Hauling 3) gets a lower Sunlamp climate_skills penalty than Royalby (Wind 4, Light 3, Artisanship 4)', {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const input={currency:'coins',aniimo:'roster',always_running:true,
        facilities:{'Farmland':[{count:4,level:1}],'Sunlamp':[{count:1,level:1}]},
        roster:{members:[
            {count:1,abilities:{Wind:4,Light:3,Artisanship:4}},
            {count:1,abilities:{Light:3,Hauling:3}},
        ],environment:{'Sunlamp':'Light'},residents:[],movement_seconds:15}};
    const model=JSON.parse(pkg.exact_problem(JSON.stringify(input),'{}'));
    const skills=new Map(model.climate_skills);
    const idxRoyalby=model.variable_keys.indexOf('staff:Sunlamp:owned:0#0');
    const idxLunara=model.variable_keys.indexOf('staff:Sunlamp:owned:1#0');
    assert.ok(skills.get(idxLunara) < skills.get(idxRoyalby),
        `expected Lunara (${skills.get(idxLunara)}) < Royalby (${skills.get(idxRoyalby)})`);
});

test('solveDraftShift accepts verified shift within solver tolerance without falling through to replay', async () => {
    const nInts = 16;
    const keys = ['rate:ore', 'rate:ore:electric', ...Array.from({length: nInts}, (_, i) => `units:site_${i}`), 'extra#0'];
    const extraIdx = 2 + nInts;
    const gen = [...Array.from({length: nInts}, (_, i) => ` x${2 + i}`), ` x${extraIdx}`].join('\n');
    const bounds = keys.map((_, i) => ` 0 <= x${i} <= 1`).join('\n');
    const problem = {
        variables: keys.length,
        variable_keys: keys,
        recipe_options: [[0, 'ore', 'Chimney Kiln', false, false, 1], [1, 'ore', 'Chimney Kiln', false, true, 1]],
        lp: `Maximize\n obj: x0\nSubject To\nBounds\n${bounds}\nGeneral\n${gen}\nEnd`,
        staffing_pools: [{ work: [[0, 1]], anchors: [], crop: [] }],
    };
    const input = { roster: { members: [] }, always_running: true, map_dispatch_pending: true,
        facilities: { 'Chimney Kiln': [{ count: 1, level: 2 }] } };
    const phases = [];
    const solve = async (model, settings) => {
        const phase = model.lp.includes('draft_work_fix_') ? 'verified'
            : settings.objective_target != null ? 'replay'
            : model.lp.includes('minimum_team:') ? 'work'
            : model.primary_objective.length === 1 ? 'count' : 'original';
        phases.push(phase);
        const vals = Array(model.variables).fill(0);
        vals[1] = 1;
        // Simulate 1e-9 HiGHS primal solver tolerance drift on the verified pass.
        if (phase === 'verified') vals[0] = 1e-9;
        return { proven: true, objective: 0, values: vals };
    };
    const initial = Array(keys.length).fill(0);
    initial[0] = 1;
    const result = await refineElectricStaffing(problem, { values: initial }, solve, { input });
    assert.deepEqual(phases, ['count', 'work', 'verified']);
    assert.equal(result.values[1], 1);
});

test('compactMeasuredTeam retires redundant field workers into Unassigned and tightens upper_bound beyond LP relaxation',
    {skip:!fs.existsSync(wasm)}, async()=>{
    const pkg=await import('../web/pkg/aniimax.js');
    pkg.initSync({module:fs.readFileSync(wasm)});
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const {buildReactiveDispatch,measuredDispatchWork}=await import('../web/reactive-dispatch.js');
    const {cropPeakInput,selectCropPeakTeam}=await import('../web/crop-peaks.js');
    const {priorityCeiling}=await import('../web/priority-ceilings.js');
    const {productionObjective}=await import('../web/priority-search.js');
    const recipes=JSON.parse(pkg.get_all_items()).map(r=>({...r,ingredients:r.raw_materials}));
    const crop='wheat', facility='Farmland';
    const wheat=recipes.find(r=>r.facility===facility && r.name===crop);
    assert.ok(wheat?.jobs?.length,'wheat has plot jobs');
    const reqAbilities=Object.fromEntries(wheat.jobs.map(([,a,l])=>[a,l+1]));
    const sharedJob=wheat.jobs.find(([name])=>name==='Watering') || wheat.jobs[0];
    const members=[
        {count:1,abilities:{...reqAbilities,Hauling:3},personalities:[]},
        {count:1,abilities:{[sharedJob[1]]:sharedJob[2]},personalities:[]},
    ];
    const dispatch={
        ...Object.fromEntries([...new Map(wheat.jobs.map(([,a])=>[a,a])).values()].map(a=>[
            `${facility}|${crop}|${a}`,
            a===sharedJob[1]
                ? [{member:0,share:.5,travel_seconds:0},{member:1,share:.5,travel_seconds:0}]
                : [{member:0,share:1,travel_seconds:0}],
        ])),
        [`${facility}|${crop}|Hauling`]:[{member:0,share:1,travel_seconds:0}],
    };
    const input={
        currency:'coins',always_running:true,always_running_recipes:[crop],restrict_to_checked_recipes:true,
        exclude:recipes.map(r=>r.name).filter(n=>n!==crop),
        fixed_homeland:{groups:[{facility,count:2,level:1,lit:false,powered:false}],climate:{},generators:0},
        aniimo:'roster',priorities:['coins'],
        roster:{members,environment:{},residents:[],dispatch,movement_seconds:0},
    };
    const payload=JSON.stringify(input);
    const model=JSON.parse(pkg.exact_problem(payload,'{}'));
    const sol=highs.solve(model.lp);
    assert.equal(sol.Status,'Optimal');
    const values=model.variable_keys.map((_,v)=>sol.Columns['x'+v]?.Primal??0);
    const plan=JSON.parse(pkg.exact_plan(payload,'{}',JSON.stringify({values,proven:true,bound:sol.ObjectiveValue,verify_only:true})));
    assert.equal(plan.success,true,plan.error);
    assert.equal((plan.assumed_aniimo || []).length,0,'owned roster covers all wheat jobs');
    const sites=Array.from({length:2},(_,i)=>({facility,crop,x:i*4,y:0,w:2,h:2,cycle:plan.coin_items.find(c=>c.item_name===crop)?.cycle_time||60,batchWeight:30}));
    const layout={storages:[{x:10,y:0,w:2,h:2}],pieces:sites.map(s=>({members:[s]}))};
    const m0=measuredDispatchWork(plan,dispatch,recipes);
    const context={layout,recipes,members,busy:plan.roster_workload,permanent:[0,0],routes:plan.roster_routes};
    const peaks=selectCropPeakTeam(cropPeakInput({...context,delivery:m0.delivery,limit:2}));
    assert.deepEqual(peaks.counts,[1,1],'both field workers start deployed');
    Object.assign(plan,{
        continuous_production_checked:true,continuous_checked_recipes:[crop],
        comparison_seed:{keys:model.variable_keys,values},
        comparison_goals:{floors:[],currency:'coins'},
        continuous_upper_bounds:[[JSON.stringify(['coins',{floors:[]}]),plan.rate_per_second]],
        crop_peaks:peaks,reactive_dispatch:dispatch,roster_dispatch:dispatch,delivery_assignments:m0.delivery,
    });
    const after=compactMeasuredTeam(pkg,highs,{input,plan,context,limit:2});
    assert.ok(after,'retires the redundant field worker automatically');
    assert.deepEqual(after.crop_peaks.counts,[1,0]);
    assert.ok(Math.abs(after.rate_per_second-plan.rate_per_second)<1e-9);
    assert.ok(after.upper_bound<=after.rate_per_second*1.001+1e-7,'keeps upper bound tight within 0.1%');
    // Verify app.js fixed-point validation keeps retired worker unassigned under previous dispatch.
    const projected=buildReactiveDispatch({...context,busy:after.roster_workload,routes:after.roster_routes,previous:after.roster_dispatch});
    const charged=measuredDispatchWork(after,projected,recipes);
    assert.ok(charged.walking.every(([,d])=>Math.abs(d)<1e-7));
    assert.ok(after.roster_routes.every(r=>r.member!==1 || !(r.job_rate>0)));

    // Now test LP relaxation tightening: unlock a higher-value Farmland crop (rice) while holding a
    // level_up wheat pace on 1 Farmland plot so LP relaxation splits the plot (>1% gap), while integer
    // always_running site exclusion keeps wheat exclusive and tightens upper_bound to <=0.1%.
    const otherCrop=recipes.find(r=>r.facility===facility && r.name==='rice');
    assert.ok(otherCrop,'finds higher-value Farmland crop');
    const allAbilities=Object.fromEntries([...wheat.jobs,...(otherCrop.jobs||[])].map(([,a,l])=>[a,Math.max(reqAbilities[a]||0,l+1)]));
    const members2=[
        {count:1,abilities:{...allAbilities,Hauling:3},personalities:[]},
        {count:1,abilities:{[sharedJob[1]]:sharedJob[2]},personalities:[]},
    ];
    const pace=0.00001; // 0.001 wheat/s = 3.6% of 1 Farmland plot
    const input2={
        currency:'coins',always_running:true,always_running_recipes:[crop],restrict_to_checked_recipes:true,
        exclude:recipes.map(r=>r.name).filter(n=>n!==crop && n!==otherCrop.name),
        level_up:{cost:[[crop,100]],stock:[]},
        fixed_homeland:{groups:[{facility,count:1,level:3,lit:false,powered:false}],climate:{},generators:0},
        aniimo:'roster',priorities:['level_up','coins'],
        roster:{members:members2,environment:{},residents:[],dispatch,movement_seconds:0},
    };
    const stage2=JSON.stringify({pace,floors:[]});
    const model2=JSON.parse(pkg.exact_problem(JSON.stringify(input2),stage2));
    const sol2=highs.solve(model2.lp);
    assert.equal(sol2.Status,'Optimal');
    const values2=model2.variable_keys.map((_,v)=>sol2.Columns['x'+v]?.Primal??0);
    const plan2=JSON.parse(pkg.exact_plan(JSON.stringify(input2),stage2,JSON.stringify({values:values2,proven:true,bound:sol2.ObjectiveValue,verify_only:true})));
    assert.equal(plan2.success,true,plan2.error);
    const sites2=[{facility,crop,x:0,y:0,w:2,h:2,cycle:plan2.coin_items.find(c=>c.item_name===crop)?.cycle_time||60,batchWeight:30}];
    const layout2={storages:[{x:10,y:0,w:2,h:2}],pieces:[{members:sites2}]};
    const m2=measuredDispatchWork(plan2,dispatch,recipes);
    const ctx2={layout:layout2,recipes,members:members2,busy:plan2.roster_workload,permanent:[0,0],routes:plan2.roster_routes};
    const peaks2=selectCropPeakTeam(cropPeakInput({...ctx2,delivery:m2.delivery,limit:2}));
    Object.assign(plan2,{
        continuous_production_checked:true,continuous_checked_recipes:[crop],
        comparison_seed:{keys:model2.variable_keys,values:values2},
        comparison_goals:{pace,floors:[],currency:'coins'},
        continuous_upper_bounds:[
            [JSON.stringify(['level_up',{floors:[]}]),pace],
            [JSON.stringify(['coins',{pace,floors:[]}]),plan2.rate_per_second],
        ],
        crop_peaks:peaks2,reactive_dispatch:dispatch,roster_dispatch:dispatch,delivery_assignments:m2.delivery,
    });
    const after2=compactMeasuredTeam(pkg,highs,{input:input2,plan:plan2,context:ctx2,limit:2});
    assert.ok(after2,'compacts team with level_up pace');
    const relaxedModel=productionObjective(JSON.parse(pkg.exact_priority_problem(
        JSON.stringify({...input2,always_running_recipes:[],restrict_to_checked_recipes:false,roster:{...input2.roster,dispatch:after2.roster_dispatch}}),
        stage2,'coins')));
    const lpCeiling=priorityCeiling(highs,relaxedModel,'coins');
    assert.ok(lpCeiling>after2.rate_per_second*1.01,'pure LP relaxation has >1% gap on shared Farmland');
    assert.ok(after2.upper_bound<=after2.rate_per_second*1.001+1e-7,
        `tightens compacted upper_bound (${after2.upper_bound}) from LP (${lpCeiling}) down to <=0.1% of ${after2.rate_per_second}`);

    // Also verify compactMeasuredTeam works when comparison_seed came from compact_dispatch + relax_pair_coverage
    // (like tryPriorityPlan on overlapping-climate seasonal configs), where pair_relax:* replaces exact pair:* keys.
    const compactPayload=JSON.stringify({...input,compact_dispatch:true,relax_pair_coverage:true});
    const compactModel=JSON.parse(pkg.exact_problem(compactPayload,'{}'));
    const compactSol=highs.solve(compactModel.lp);
    assert.equal(compactSol.Status,'Optimal');
    const compactVals=compactModel.variable_keys.map((_,v)=>compactSol.Columns['x'+v]?.Primal??0);
    const compactPlan=JSON.parse(pkg.exact_plan(compactPayload,'{}',JSON.stringify({values:compactVals,proven:true,bound:compactSol.ObjectiveValue,verify_only:true})));
    assert.equal(compactPlan.success,true,compactPlan.error);
    const syntheticSeed={keys:[...compactModel.variable_keys,'pair_relax:synthetic'],values:[...compactVals,0]};
    Object.assign(compactPlan,{
        continuous_production_checked:true,continuous_checked_recipes:[crop],
        comparison_seed:syntheticSeed,
        comparison_goals:{floors:[],currency:'coins'},
        continuous_upper_bounds:[[JSON.stringify(['coins',{floors:[]}]),compactPlan.rate_per_second]],
        crop_peaks:peaks,reactive_dispatch:dispatch,roster_dispatch:dispatch,delivery_assignments:m0.delivery,
    });
    const afterCompact=compactMeasuredTeam(pkg,highs,{input,plan:compactPlan,context,limit:2});
    assert.ok(afterCompact,'compacts team when seed comes from compact_dispatch + relax_pair_coverage');
    assert.deepEqual(afterCompact.crop_peaks.counts,[1,0]);
});

test('refineElectricStaffing retries gathering E-mode shift with presolve=off when presolve=on stalls on warm', async () => {
    const { refineElectricStaffing } = await import('../web/electric-staffing.js');
    // Synthetic model with 16+ non-extra integers, a gathering recipe (`quartz_ore`) with manual + E-mode
    // variants, and a non-gathering workshop held fixed in `solveGatheringShift`.
    // Mock `solve` simulates HiGHS presolve='on' falsely returning `warm` as Optimal on the gathering sub-MIP,
    // while `presolve='off'` switches `quartz_ore` to E-mode and drops 2 miners to 0.
    const fillerCount = 16;
    const keys = [
        'rate:quartz_ore__byowned:0#0', 'units:quartz_ore__byowned:0#0',
        'rate:quartz_ore__electric5#0', 'units:quartz_ore__electric5#0',
        'generators#0', 'staff:Crackle Generator:owned:1#0',
        ...Array.from({ length: fillerCount }, (_, i) => `units:bread__byowned:2#${i}`),
    ];
    const extraVars = [];
    for (let i = 0; i < fillerCount; i++) extraVars.push(` x${6 + i}`);
    const lp = `Maximize\n obj: + 1 x0\nSubject To\n c0: + 1 x0 <= 10\nBounds\n`
        + keys.map((_, i) => ` 0 <= x${i} <= 10`).join('\n')
        + `\nGeneral\n x1\n x3\n x4\n x5\n${extraVars.join('\n')}\nEnd\n`;
    const problem = {
        lp,
        variables: keys.length,
        variable_keys: keys,
        primary_objective: [[0, 1], [2, 1]],
        recipe_variables: [[0, 'quartz_ore'], [2, 'quartz_ore']],
        recipe_options: [
            [0, 'quartz_ore', 'Mine', true, false, 1500],
            [2, 'quartz_ore', 'Mine', true, true, 1500],
        ],
        staffing_pools: [
            { work: [[0, 1500]], anchors: [], crop: [], reserve: false, active: null },
            { work: [[5, 1]], anchors: [5], crop: [], reserve: false, active: null },
            { work: [], anchors: [], crop: [], reserve: false, active: null },
        ],
        staffing_groups: [],
    };
    const orig = [0.002, 3, 0, 0, 1, 1, ...Array(fillerCount).fill(1)];
    const switched = [0, 0, 0.002, 3, 1, 1, ...Array(fillerCount).fill(1)];
    const calls = [];
    const mockSolve = async (m, opts, _msg, warm) => {
        calls.push({ presolve: opts?.presolve ?? 'on', hasHold: m.lp.includes('draft_gath_hold_') });
        const padSwitched = () => [...switched, 0, 1];
        if (m.lp.includes('draft_gath_hold_')) {
            if (opts?.presolve === 'off') {
                const v = padSwitched();
                return { values: v, objective: m.primary_objective.reduce((s, [i, c]) => s + c * v[i], 0), proven: true };
            }
            const v = warm ? [...warm] : [...orig, 3, 1];
            return { values: v, objective: m.primary_objective.reduce((s, [i, c]) => s + c * v[i], 0), proven: true };
        }
        // Full non-draft solve returns warm unimproved (simulating presolve='on' stall on full model too)
        const v = warm ? [...warm] : [...orig, 3, 1];
        return { values: v, objective: m.primary_objective.reduce((s, [i, c]) => s + c * v[i], 0), proven: true };
    };
    const input = {
        always_running: true,
        map_dispatch_pending: false,
        roster: {
            dispatch: { 'Mine|quartz_ore': [{ member: 0, share: 1 }] },
            members: [
                { count: 6, abilities: { Earth: 3 }, personalities: ['Playful'], suggested: true },
                { count: 1, abilities: { Lightning: 3 }, personalities: [] },
                { count: 1, abilities: { Fire: 3 }, personalities: [] },
            ],
        },
    };
    const res = await refineElectricStaffing(problem, { values: orig, proven: true }, mockSolve, { input });
    assert.ok(calls.some(c => c.hasHold && c.presolve === 'off'), 'retried gathering sub-MIP with presolve=off');
    assert.equal(res.values[3], 3, 'switched all 3 quartz_ore Mines to E-mode');
    assert.equal(res.values[1], 0, 'dropped all 3 manual miners');
});

test('refineElectricStaffing polishes unpolished 1e-8 MIP residuals before strict native verification', async () => {
    const highs = await highsModule({ wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)), print() {}, printErr() {} });
    // Gathering Mine with 1500.0000000000002 cycle coefficient: manual vs E-mode.
    // A draft MIP with default 1e-7 tolerance can return rate slightly off by ~1e-8
    // from units / 1500.0000000000002, which fails strict 1e-9 native verification unless polished.
    const keys = [
        'rate:silver_ore__byowned:0#0', 'units:silver_ore__byowned:0#0',
        'rate:silver_ore__electric7#0', 'units:silver_ore__electric7#0',
        'generators#0', 'staff:Crackle Generator:1',
    ];
    const cycle = 1800 / 1.2; // 1500.0000000000002
    const lp = [
        'Maximize',
        ' obj: + 1 x0 + 1 x2',
        'Subject To',
        ` c_m: + ${cycle} x0 - 1 x1 = 0`,
        ` c_e: + ${cycle} x2 - 1 x3 = 0`,
        ' c_cap: + 1 x1 + 1 x3 <= 5',
        ' c_pow: + 252 x3 - 1500 x4 <= 0',
        ' c_gen: + 1 x5 - 1 x4 = 0',
        'Bounds',
        ' x0 >= 0',
        ' 0 <= x1 <= 5',
        ' x2 >= 0',
        ' 0 <= x3 <= 5',
        ' 0 <= x4 <= 2',
        ' 0 <= x5 <= 2',
        'General',
        ' x1',
        ' x3',
        ' x4',
        ' x5',
        'End',
    ].join('\n');
    const problem = {
        variable_keys: keys,
        variables: keys.length,
        lp,
        primary_objective: [[0, 1], [2, 1]],
        recipe_options: [
            [0, 'silver_ore', 'Mine', true, false, cycle],
            [2, 'silver_ore', 'Mine', true, true, cycle],
        ],
        recipe_variables: [
            [0, 'silver_ore'], [1, 'silver_ore'],
            [2, 'silver_ore'], [3, 'silver_ore'],
        ],
        staffing_pools: [
            { work: [[0, cycle]], anchors: [], crop: [], reserve: true, active: null },
            { work: [[5, 1]], anchors: [5], crop: [], reserve: false, active: null },
        ],
    };
    const exactRate = 5 / cycle;
    const orig = [exactRate, 5, 0, 0, 1, 1];
    // Simulate a MIP returning 1e-8 residual on c_e (`cycle * x2 - x3 = -1e-8`),
    // which would fail strict 1e-9 native verification without polishSolution.
    const noisySwitched = [0, 0, (5 - 1e-8) / cycle, 5, 1, 1];
    const mockSolve = async (m, _opts, _msg, warm) => {
        const v = [...noisySwitched, ...Array(m.variables - noisySwitched.length).fill(0)];
        // active counts for pool 0 = 0, pool 1 = 1
        if (m.variables >= 8) { v[6] = 0; v[7] = 1; }
        const obj = m.primary_objective.reduce((s, [i, c]) => s + c * v[i], 0);
        return { values: v, objective: obj, proven: true };
    };
    const strictReport = vals => {
        const residM = Math.abs(cycle * vals[0] - Math.round(vals[1]));
        const residE = Math.abs(cycle * vals[2] - Math.round(vals[3]));
        if (residM > 1e-9 || residE > 1e-9) return { success: false, error: 'violated 1e-9 check' };
        return {
            success: true,
            rate_per_second: vals[0] + vals[2],
            priorities: [],
            coin_items: [],
            income_streams: [],
        };
    };
    const input = {
        always_running: true,
        map_dispatch_pending: true,
        roster: {
            dispatch: {},
            members: [
                { count: 6, abilities: { Earth: 3 }, personalities: ['Playful'], suggested: true },
                { count: 1, abilities: { Lightning: 3 }, personalities: [] },
            ],
        },
    };
    // Without polish, noisySwitched fails strictReport:
    assert.equal(strictReport(noisySwitched).success, false);
    // With highs passed, refineElectricStaffing polishes the residual and passes strictReport:
    const res = await refineElectricStaffing(problem, { values: orig, proven: true }, mockSolve, {
        input, report: strictReport, highs,
    });
    assert.equal(Math.round(res.values[3]), 5, 'switched all 5 silver_ore Mines to E-mode after polishing');
    assert.equal(Math.abs(res.values[1]), 0, 'dropped all 5 manual miners');
    assert.equal(strictReport(res.values).success, true, 'polished values pass strict 1e-9 native check');
});

test('refineElectricStaffing post-pass switches a remaining manual Well onto spare watts even with coupled extra# flags', async () => {
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const cycle = 1800 / 1.2;
    const keys = [
        'rate:quick_fresh_water#0', 'units:quick_fresh_water#0',
        'rate:quick_fresh_water__electric6#0', 'units:quick_fresh_water__electric6#0',
        'rate:workshop_item#0', 'units:workshop_item#0',
        'rate:workshop_item__electric6#0', 'units:workshop_item__electric6#0',
        'generators#0', 'staff:Crackle Generator:owned:1#0', 'extra#0',
    ];
    // Pool 0 (Water 3, count=2) works 0.59 on fixed crop + 1.00 on manual Well (x0).
    // Pool 1 (Lightning 3, count=1) runs 1 generator (x9=1, 1500W) — coupled with depleted flag extra#0 (x10).
    // If workshop switches to E-mode (1000W), 500W remains spare, enough for Well E6 (216W) to save 1 Water worker.
    const lp = [
        'Maximize',
        ' obj: + 1 x0 + 1 x2 + 1 x4 + 1 x6',
        'Subject To',
        ` c_wm: + ${cycle} x0 - 1 x1 = 0`,
        ` c_we: + ${cycle} x2 - 1 x3 = 0`,
        ' c_km: + 100 x4 - 1 x5 = 0',
        ' c_ke: + 100 x6 - 1 x7 = 0',
        ' c_pow: + 216 x3 + 1000 x7 - 1500 x8 <= 0',
        ' c_gen: + 1 x9 - 1 x8 = 0',
        ' c_dep_lo: - 1 x9 + 1 x10 <= 0',
        ' c_dep_hi: + 1 x9 - 1 x10 <= 0',
        'Bounds',
        ' x0 >= 0', ' 0 <= x1 <= 1', ' x2 >= 0', ' 0 <= x3 <= 1',
        ' x4 >= 0', ' 0 <= x5 <= 1', ' x6 >= 0', ' 0 <= x7 <= 1',
        ' 0 <= x8 <= 1', ' 0 <= x9 <= 1', ' 0 <= x10 <= 1',
        'General',
        ' x1', ' x3', ' x5', ' x7', ' x8', ' x9', ' x10',
        'End',
    ].join('\n');
    const problem = {
        variable_keys: keys,
        variables: keys.length,
        lp,
        primary_objective: [[0, 1], [2, 1], [4, 1], [6, 1]],
        recipe_options: [
            [0, 'quick_fresh_water', 'Well', true, false, cycle],
            [2, 'quick_fresh_water', 'Well', true, true, cycle],
            [4, 'workshop_item', 'Crafting Table', false, false, 100],
            [6, 'workshop_item', 'Crafting Table', false, true, 100],
        ],
        recipe_variables: [
            [0, 'quick_fresh_water'], [1, 'quick_fresh_water'],
            [2, 'quick_fresh_water'], [3, 'quick_fresh_water'],
            [4, 'workshop_item'], [5, 'workshop_item'],
            [6, 'workshop_item'], [7, 'workshop_item'],
        ],
        staffing_pools: [
            { work: [[0, cycle]], anchors: [], crop: [], reserve: true, active: null },
            { work: [[9, 1]], anchors: [9], crop: [], reserve: false, active: null },
            { work: [[4, 100]], anchors: [], crop: [], reserve: true, active: null },
        ],
    };
    // Incumbent: 0 gens (extra#0=0), both Well and Workshop manual (2 reserve workers).
    const orig = [1 / cycle, 1, 0, 0, 1 / 100, 1, 0, 0, 0, 0, 0];
    // Simulate a replay solver that switches Workshop + turns on generator (1000/1500 W)
    // but leaves Well manual (e.g., stopped at draftGap / node limit), while post-pass
    // solveGatheringShift uses HiGHS with presolve='off' and frees coupled extra#0.
    let gathCalls = 0;
    const solve = async (m, opts) => {
        if (m.lp.includes('draft_gath_hold_')) {
            gathCalls++;
            const r = highs.solve(m.lp, { presolve: opts.presolve ?? 'off', mip_rel_gap: 0 });
            if (r.Status !== 'Optimal') return null;
            const values = Array.from({ length: m.variables }, (_, i) => r.Columns['x' + i]?.Primal ?? 0);
            return { values, objective: r.ObjectiveValue, proven: true };
        }
        // Main replay returns Workshop on E-mode + 1 generator, Well still manual.
        const v = [1 / cycle, 1, 0, 0, 0, 0, 1 / 100, 1, 1, 1, 1, ...Array(m.variables - keys.length).fill(0)];
        if (m.variables >= keys.length + 3) { v[keys.length] = 1; v[keys.length + 1] = 1; v[keys.length + 2] = 0; }
        const obj = m.primary_objective.reduce((s, [i, c]) => s + c * v[i], 0);
        return { values: v, objective: obj, proven: false };
    };
    const input = {
        always_running: true,
        roster: {
            dispatch: {},
            members: [
                { count: 2, abilities: { Water: 3 }, personalities: ['Faithful'], suggested: true },
                { count: 1, abilities: { Lightning: 3 }, personalities: [] },
                { count: 1, abilities: { Artisanship: 3 }, personalities: [], suggested: true },
            ],
        },
    };
    const res = await refineElectricStaffing(problem, { values: orig, proven: true }, solve, { input, highs });
    assert.ok(gathCalls >= 1, 'ran gathering shift pass');
    assert.equal(Math.round(res.values[3]), 1, 'switched Well to E-mode using spare generator watts');
    assert.equal(Math.round(res.values[7]), 1, 'kept Workshop on E-mode');
    assert.equal(Math.round(res.values[8]), 1, 'turned on 1 generator with coupled extra#0 updated to 1');
    assert.equal(Math.round(res.values[10]), 1, 'coupled depleted extra#0 freed and updated');
});

test('refineElectricStaffing fixes pair_relax variables to zero so E-mode shifts are never rejected by read_external_plan', async () => {
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });
    const keys = [
        'rate:orange_flower_incense#0', 'units:orange_flower_incense#0',
        'rate:orange_flower_incense__electric6#0', 'units:orange_flower_incense__electric6#0',
        'generators#0', 'staff:Crackle Generator:owned:1#0',
        'environment:Heat Furnace:Scorching#0', 'staff:Heat Furnace:owned:2#0',
        'pair_relax:("Heat Furnace", "Cooling Unit"):("Scorching", "Cool")#0',
    ];
    // Without fixing pair_relax (x8) to 0, the MIP would set x8=1 and x6=x7=0 to save a
    // fake climate worker, causing the strict native verifier (which forbids pair_relax > 0)
    // to reject the entire E-mode switch and leave Phonolfactory Table (x0/x1) manual.
    const rate = 0.225 / 135;
    const lp = [
        'Maximize',
        ' obj: + 1 x0 + 1 x2',
        'Subject To',
        ' c_pm: + 135 x0 - 1 x1 <= 0',
        ' c_pe: + 90 x2 - 1 x3 <= 0',
        ` c_dem: + 1 x0 + 1 x2 <= ${rate}`,
        ' c_fac: + 1 x1 + 1 x3 <= 1',
        ' c_pow: + 108 x3 - 1200 x4 <= 0',
        ' c_gen: + 1 x5 - 1 x4 = 0',
        ' c_cov: + 1 x6 + 1 x8 >= 1',
        ' c_clim: + 1 x7 - 1 x6 >= 0',
        'Bounds',
        ' x0 >= 0', ' 0 <= x1 <= 1', ' x2 >= 0', ' 0 <= x3 <= 1',
        ' 0 <= x4 <= 1', ' 0 <= x5 <= 1', ' 0 <= x6 <= 1', ' 0 <= x7 <= 1', ' 0 <= x8 <= 1',
        'General',
        ' x1', ' x3', ' x4', ' x5', ' x6', ' x7', ' x8',
        'End',
    ].join('\n');
    const problem = {
        variable_keys: keys,
        variables: keys.length,
        lp,
        primary_objective: [[0, 1], [2, 1]],
        recipe_options: [
            [0, 'orange_flower_incense', 'Phonolfactory Table', false, false, 135],
            [2, 'orange_flower_incense', 'Phonolfactory Table', false, true, 90],
        ],
        recipe_variables: [
            [0, 'orange_flower_incense'], [1, 'orange_flower_incense'],
            [2, 'orange_flower_incense'], [3, 'orange_flower_incense'],
        ],
        staffing_pools: [
            { work: [[0, 135]], anchors: [], crop: [], reserve: false, active: null },
            { work: [[5, 1]], anchors: [5], crop: [], reserve: false, active: null },
            { work: [[7, 1]], anchors: [7], crop: [], reserve: false, active: null },
        ],
    };
    // Incumbent: 1 generator already running (1200W spare), Phonolfactory Table manual (0.225),
    // 1 real Heat Furnace staffed (x6=1, x7=1), pair_relax=0 (x8=0).
    const orig = [rate, 1, 0, 0, 1, 1, 1, 1, 0];
    const solve = async (m, opts) => {
        const r = highs.solve(m.lp, { presolve: opts?.presolve ?? 'on', mip_rel_gap: 0 });
        if (r.Status !== 'Optimal') return null;
        return { values: Array.from({ length: m.variables }, (_, i) => r.Columns['x' + i]?.Primal ?? 0), objective: r.ObjectiveValue, proven: true };
    };
    const report = vals => vals[8] > 0.5
        ? { success: false }
        : { success: true, rate_per_second: vals[0] + vals[2], priorities: [] };
    const input = {
        always_running: true,
        roster: {
            dispatch: { 'Phonolfactory Table|orange_flower_incense|Production': [{ member: 0, share: 1, travel_seconds: 0 }] },
            members: [
                { count: 2, abilities: { Perfumery: 3 }, personalities: ['Instinctive'] },
                { count: 1, abilities: { Lightning: 3 }, personalities: [] },
                { count: 1, abilities: { Fire: 3 }, personalities: [] },
            ],
        },
    };
    const res = await refineElectricStaffing(problem, { values: orig, proven: true }, solve, { input, highs, report });
    assert.equal(Math.round(res.values[8]), 0, 'pair_relax stayed fixed at 0');
    assert.equal(Math.round(res.values[3]), 1, 'Phonolfactory Table switched to E-mode using spare watts');
    assert.equal(Math.round(res.values[1]), 0, 'manual Phonolfactory Table worker eliminated');
    assert.equal(report(res.values).success, true, 'passes strict native pair_relax check');
});

test('refineElectricStaffing accepts an unproven presolve=off count retry and frees extra# binaries coupled through gathering rate vars', async () => {
    const { refineElectricStaffing } = await import('../web/electric-staffing.js');
    // x0: rate:silver_ore__byowned:0#0 (continuous, 1500s)
    // x1: units:silver_ore__byowned:0#0 (integer, 0..7)
    // x2: rate:silver_ore__electric7#0 (continuous, 1500s)
    // x3: units:silver_ore__electric7#0 (integer, 0..7)
    // x4: generators#0 (integer, 0..3)
    // x5: staff:Crackle Generator:owned:1#0 (integer, 0..3)
    // x6: extra#0 (binary coupled ONLY to continuous x0/x2 rate variables, NOT directly to x1/x3!)
    // x7: units:bread__byowned:0#0 (unrelated non-gathering integer so solveGatheringShift builds holdNonGathering)
    const keys = [
        'rate:silver_ore__byowned:0#0', 'units:silver_ore__byowned:0#0',
        'rate:silver_ore__electric7#0', 'units:silver_ore__electric7#0',
        'generators#0', 'staff:Crackle Generator:owned:1#0',
        'extra#0', 'units:bread__byowned:0#0',
    ];
    const rate = 7 / 1500;
    const lp = [
        'Maximize',
        ' obj: + 1 x0 + 1 x2',
        'Subject To',
        ' c_m: + 1500 x0 - 1 x1 <= 0',
        ' c_e: + 1500 x2 - 1 x3 <= 0',
        ' c_fac: + 1 x1 + 1 x3 <= 7',
        ' c_pow: + 252 x3 - 1500 x4 <= 0',
        ' c_gen: + 1 x5 - 1 x4 = 0',
        ` c_x0: + 1 x0 - ${rate} x6 <= 0`,
        ` c_x2: + 1 x2 + ${rate} x6 <= ${rate}`,
        'Bounds',
        ' x0 >= 0', ' 0 <= x1 <= 7', ' x2 >= 0', ' 0 <= x3 <= 7',
        ' 0 <= x4 <= 3', ' 0 <= x5 <= 3', ' 0 <= x6 <= 1', ' 0 <= x7 <= 0',
        'General',
        ' x1', ' x3', ' x4', ' x5', ' x6', ' x7',
        'End',
    ].join('\n');
    const problem = {
        variable_keys: keys,
        variables: keys.length,
        lp,
        primary_objective: [[0, 1], [2, 1]],
        recipe_options: [
            [0, 'silver_ore', 'Mine', true, false, 1500],
            [2, 'silver_ore', 'Mine', true, true, 1500],
        ],
        recipe_variables: [
            [0, 'silver_ore'], [1, 'silver_ore'],
            [2, 'silver_ore'], [3, 'silver_ore'],
            [7, 'bread'],
        ],
        staffing_pools: [
            { work: [[0, 1500]], anchors: [1], crop: [], reserve: false, active: null },
            { work: [[5, 1]], anchors: [5], crop: [], reserve: false, active: null },
        ],
    };
    // Warm incumbent: all 7 Mines manual (x1=7, x6=1), 0 generators (x4=0).
    // Switching to E-mode requires flipping x6 from 1 -> 0 (coupled only via continuous x0/x2)
    // and reduces team headcount from 7 miners -> 2 generators.
    const orig = [rate, 7, 0, 0, 0, 0, 1, 0];
    const input = {
        always_running: true,
        map_dispatch_pending: true,
        roster: {
            dispatch: {},
            members: [
                { count: 12, abilities: { Earth: 3 }, personalities: ['Playful'], suggested: true },
                { count: 12, abilities: { Lightning: 3 }, personalities: [], suggested: true },
            ],
        },
    };
    const highs = await highsModule({
        wasmBinary: fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
        print() {}, printErr() {},
    });

    // Case 1: solveGatheringShift must NOT hold extra#0 (x6) fixed, so it finds E-mode directly.
    let gathSawFreeExtra = false;
    const solveReal = async (m, opts) => {
        if (m.lp.includes('draft_gath_hold_')) {
            gathSawFreeExtra = !m.lp.includes('draft_gath_hold_6:');
        }
        const r = highs.solve(m.lp, { presolve: opts?.presolve ?? 'on', mip_rel_gap: 0 });
        if (r.Status !== 'Optimal') return null;
        return { values: Array.from({ length: m.variables }, (_, i) => r.Columns['x' + i]?.Primal ?? 0), objective: r.ObjectiveValue, proven: true };
    };
    const res1 = await refineElectricStaffing(problem, { values: orig, proven: true }, solveReal, { input, highs });
    assert.equal(gathSawFreeExtra, true, 'solveGatheringShift keeps extra# coupled to continuous gathering rates free');
    assert.equal(Math.round(res1.values[3]), 7, 'all 7 Mines switched to E-mode');
    assert.equal(Math.round(res1.values[4]), 2, '2 generators power all 7 Mines');

    // Case 2: even if solveGatheringShift does not improve and presolve=on stalls on warm=7,
    // an unproven (Search limit reached) presolve=off count retry with team=2 must still be accepted.
    const solveSimulatedLimit = async (m, opts, _, warm) => {
        if (m.lp.includes('draft_gath_hold_')) {
            return { values: warm.slice(0, m.variables), objective: -1000, proven: true };
        }
        const isPresolveOff = opts?.presolve === 'off';
        const r = highs.solve(m.lp, { presolve: 'off', mip_rel_gap: 0 });
        if (r.Status !== 'Optimal') return null;
        const vals = Array.from({ length: m.variables }, (_, i) => r.Columns['x' + i]?.Primal ?? 0);
        if (!isPresolveOff && !m.lp.includes('minimum_team:') && !m.lp.includes('draft_work_fix_')) {
            // Simulate HiGHS presolve=on falsely claiming warm (team=7) is Optimal.
            return { values: warm.slice(0, m.variables), objective: -7, proven: true };
        }
        if (isPresolveOff && !m.lp.includes('minimum_team:') && !m.lp.includes('draft_work_fix_')) {
            // Simulate presolve=off count retry finding team=2 but hitting Search limit reached (proven=false).
            return { values: vals, objective: r.ObjectiveValue, proven: false };
        }
        return { values: vals, objective: r.ObjectiveValue, proven: true };
    };
    const res2 = await refineElectricStaffing(problem, { values: orig, proven: true }, solveSimulatedLimit, { input, highs });
    assert.equal(Math.round(res2.values[3]), 7, 'unproven presolve=off count retry still switches all 7 Mines to E-mode');
    assert.equal(Math.round(res2.values[4]), 2, 'uses 2 generators instead of 7 manual miners');
});
