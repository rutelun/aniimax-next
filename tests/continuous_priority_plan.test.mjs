import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import {solveWithIncumbent} from '../web/highs-solve.js';
import {tryPriorityPlan, restoreCatalogue} from '../web/continuous-priority-plan.js';
import {searchProductionSites} from '../web/production-site-search.js';

test('measured dispatch proves the attainable whole-post pace before optimizing income',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
    const keys=['rate:crop#0','units:crop#0','pace#0'];
    let fullCapacity=1;
    const build=(payload,stage,key)=>{
        const full=JSON.parse(payload).always_running_recipes===undefined;
        const goal=key==='level_up'?2:0;
        return JSON.stringify({variables:3,variable_keys:keys,primary_objective:[[goal,1]],tiebreak:[],
            recipe_variables:[[0,'crop'],[1,'crop']],recipe_options:[[0,'crop','Farm',false,false,1]],
            integer_groups:[['crop',[[1,1]],1]],
            lp:['Maximize',' obj: x'+goal,'Subject To',' produce: x0 - x1 <= 0',
                ' upgrade: x2 - 0.5 x1 <= 0',' posts: x1 <= 1.5',' income: x0 <= '+(full?fullCapacity:1),
                ' prior: x2 >= '+(JSON.parse(stage).pace??0),'Bounds',' x0 >= 0',' x1 >= 0',' x2 >= 0',
                'General',' x1','End'].join('\n')});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,exact_plan:(_payload,_stage,report)=>
        JSON.stringify({success:true,rate_per_second:JSON.parse(report).values[0]})};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns?{values:keys.map((_,v)=>r.Columns['x'+v].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal'}:null;
    };
    const input={always_running:true,priorities:['level_up','coins'],roster:{dispatch:{crop:[1]}}};
    const initialWitness={recipes:['crop'],seed:{keys,values:[1,1,.75]}};
    const solve=(solver=solveModel)=>tryPriorityPlan(pkg,input,{highs,solveModel:solver,initialWitness});
    const plan=await solve();
    assert.equal(plan.comparison_goals.pace,.5);
    const deferred=await tryPriorityPlan(pkg,input,{highs,solveModel,initialWitness:{...initialWitness,goals:{pace:.75}}});
    assert.equal(deferred.comparison_goals.pace,.5);
    assert.equal(deferred.rate_per_second,plan.rate_per_second);
    assert.equal(plan.rate_per_second,1);
    assert.equal(plan.continuous_production_checked,true);
    const switched=await tryPriorityPlan(pkg,{...input,recipe_switching_relaxation:true},{
        highs,solveModel,initialWitness,
    });
    assert.equal(switched.continuous_production_checked,true);
    assert.deepEqual(switched.comparison_goals,plan.comparison_goals);
    assert.equal(await tryPriorityPlan(pkg,{...input,roster:{dispatch:{}},recipe_switching_relaxation:true},
        {highs,solveModel,initialWitness}),null);
    // A tied relaxed shift may fail the first full-catalogue check. The
    // checked recipes can still supply another shift at the same income.
    let restores=0;
    const alternate=await solve((problem,...args)=>{
        if(problem.lp.includes('actual_shift_') && ++restores===1)return null;
        return solveModel(problem,...args);
    });
    assert.ok(restores>1);
    assert.equal(alternate.rate_per_second,1);
    assert.equal(alternate.continuous_production_checked,true);
    // The fastest shift leaves the site empty. The income shift runs it
    // within the native pace slack and is a valid seed for the wider search.
    const withSlack=(payload,stage,key)=>{
        const model=JSON.parse(build(payload,stage,key));
        model.lp=model.lp.replace('x2 - 0.5 x1 <= 0','x2 + 0.00005 x1 <= 1')
            .replace('prior: x2 >= 1','prior: x2 >= 0.9999');
        return JSON.stringify(model);
    };
    let warm;
    const result=await tryPriorityPlan({...pkg,exact_priority_problem:withSlack,exact_problem:withSlack},input,{
        highs,solveModel,initialWitness:{...initialWitness,goals:{pace:1}},onIncumbent:plan=>{warm=plan;},
    });
    assert.equal(result,null);
    assert.equal(warm?.rate_per_second,1);
    assert.equal(warm?.continuous_production_checked,true);
    fullCapacity=.5;
    assert.equal(await solve(),null);
});

test('fast priority plan checks the occupied recipe and returns the actual shift',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const model={variables:2,variable_keys:['rate:crop#0','units:crop#0'],primary_objective:[[0,1]],tiebreak:[],
        integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',false,false,4]],recipe_variables:[[0,'crop'],[1,'crop']],
        lp:'Maximize\n obj: + 1 x0\nSubject To\n capacity: + 4 x0 - 1 x1 <= 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\nGeneral\n x1\nEnd'};
    const pkg={exact_priority_problem:()=>JSON.stringify(model),exact_problem:()=>JSON.stringify(model),
        exact_plan:(input,_stage,result)=>{
            assert.equal(JSON.parse(input).always_running_recipes,undefined);
            assert.equal(JSON.parse(input).restrict_to_checked_recipes,false);
            const report=JSON.parse(result);
            assert.equal(report.verify_only,true);
            assert.deepEqual(report.values,[.25,1]);
            return JSON.stringify({success:true,rate_per_second:report.values[0]});
        }};
    const solveModel=(p,options,_,seed)=>{
        const r=solveWithIncumbent(highs,p,options,seed,false);
        return r.Columns?{values:p.variable_keys.map((_key,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue,
            proven:r.Status==='Optimal',upper:r.UpperBound}:null;
    };
    const input={currency:'coins',priorities:['coins'],always_running:true,roster:{dispatch:{work:[1]}}};
    const plan=await tryPriorityPlan(pkg,input,{highs,solveModel});
    assert.equal(plan.rate_per_second,.25);
    assert.deepEqual(plan.continuous_upper_bounds,[['["coins",{"floors":[]}]',.25]]);
    assert.deepEqual(plan.continuous_site_counts,{crop:1});
    const implicit=await tryPriorityPlan(pkg,{...input,priorities:['tokens']},{highs,solveModel});
    assert.deepEqual(implicit.comparison_goals.floors,[['tokens',.25],['coins',.25]]);
    assert.deepEqual(implicit.continuous_upper_bounds.map(([key])=>JSON.parse(key)[0]),['tokens','coins']);
    const generated=await tryPriorityPlan(pkg,{currency:'coins',priorities:['coins'],always_running:true},{highs,solveModel});
    assert.equal(generated.rate_per_second,.25);
    const switching = {...input, facilities:{'Chimney Kiln':[{count:5,level:2}]}};
    const fixedShift = await tryPriorityPlan(pkg,switching,{highs,solveModel});
    assert.equal(fixedShift?.rate_per_second,plan.rate_per_second);
    assert.equal(await tryPriorityPlan(pkg,{...switching,recipe_switching_relaxation:true},{highs,solveModel}),null);
    assert.deepEqual(generated.continuous_upper_bounds,plan.continuous_upper_bounds);
    const measured=await tryPriorityPlan(pkg,{...input,season_crop_minimums:{crop:1}},{
        highs,solveModel,initialWitness:plan,
        evaluateCounts:()=>assert.fail('alternate buildings cannot improve a checked shift at its ceiling'),
    });
    assert.equal(measured.rate_per_second,.25);
    assert.deepEqual(measured.continuous_upper_bounds,plan.continuous_upper_bounds);
});

test('a site proposal that violates full climate coverage cannot certify its revenue',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const model={variables:3,variable_keys:['rate:crop#0','units:crop#0','environment:heat#0'],
        production_only:true,primary_objective:[[0,1]],recipe_variables:[[0,'crop'],[1,'crop']],
        recipe_options:[[0,'crop','Farmland',false,false,1]],
        lp:'Maximize\n obj: x0\nSubject To\n shift: x0 - x1 = 0\n heat: x1 - x2 <= 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= 0\nGeneral\n x1\n x2\nEnd'};
    assert.equal(await searchProductionSites(highs,model,model,()=>model),null);
    const heated={...model,lp:model.lp.replace('0 <= x2 <= 0','0 <= x2 <= 1')};
    const verified=await searchProductionSites(highs,heated,heated,()=>heated);
    assert.equal(verified.best.objective,1);
    assert.equal(verified.upper,1);
});

test('a shift feasible only with omitted recipes cannot become the published incumbent',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const build=payload=>{
        const input=JSON.parse(payload),maximum=input.always_running_recipes===undefined ? 0.1 : 0.25;
        return JSON.stringify({variables:2,variable_keys:['rate:crop#0','units:crop#0'],primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',false,false,4]],recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: + 1 x0\nSubject To\n capacity: + 4 x0 - 1 x1 <= 0\n supply: + 1 x0 <= ${maximum}\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\nGeneral\n x1\nEnd`});
    };
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns?{values:p.variable_keys.map((_k,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal'}:null;
    };
    const pkg={exact_priority_problem:build,exact_problem:build,exact_plan:()=>assert.fail('mismatched shift reached publication')};
    const plan=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,roster:{dispatch:{fixed:[1]}}},{highs,solveModel});
    assert.equal(plan,null);
});

test('restoring a shift accounts for unsold output left by an earlier priority floor',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const build=payload=>{
        const sale=JSON.parse(payload).always_running_recipes===undefined ? 1 : 0.9999;
        return JSON.stringify({variables:3,variable_keys:['rate:crop#0','units:crop#0','sold:token#0'],
            primary_objective:[[0,1]],tiebreak:[],integer_groups:[['crop',[[1,1]],1]],
            recipe_options:[[0,'crop','Farm',false,false,1]],recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: + 1 x0\nSubject To\n work: x0 - x1 = 0\n balance: ${sale} x0 - x2 = 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= 1\nGeneral\n x1\nEnd`});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,exact_plan:(_input,_stage,report)=>{
        assert.deepEqual(JSON.parse(report).values,[1,1,1]);
        return JSON.stringify({success:true,rate_per_second:1});
    }};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns?{values:p.variable_keys.map((_k,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue}:null;
    };
    const plan=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,roster:{members:[]}},{highs,solveModel});
    assert.equal(plan?.rate_per_second,1);
});

test('a measured shift at the 0.1% income gap is accepted and a 0.12% gap keeps searching',async()=>{
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    let ceiling = .5006;
    const build=payload=>{
        const config=JSON.parse(payload);
        const relaxed=config.always_running_recipes != null && !config.restrict_to_checked_recipes;
        return JSON.stringify({variables:2,variable_keys:['rate:crop#0','units:crop#0'],primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',false,false,1]],recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: x0\nSubject To\n shift: x0 - x1 <= 0\nBounds\n 0 <= x0 <= ${relaxed?ceiling:0.5}\n 0 <= x1 <= 1\nGeneral\n x1\nEnd`});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,exact_plan:(payload,_stage,report)=>{
        assert.equal(JSON.parse(payload).always_running_recipes,undefined);
        assert.equal(JSON.parse(report).verify_only,true);
        assert.deepEqual(JSON.parse(report).values,[.5,1]);
        return JSON.stringify({success:true,rate_per_second:.5});
    }};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns?{values:p.variable_keys.map((_k,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue}:null;
    };
    let fallback;
    const input={currency:'coins',always_running:true,roster:{dispatch:{fixed:[1]}}};
    const search=()=>tryPriorityPlan(pkg,input,{highs,solveModel,evaluateCounts:()=>null,onIncumbent:plan=>{fallback=plan;}});
    const fast=await search();
    assert.equal(fast,null);
    assert.equal(fallback?.rate_per_second,.5);
    assert.equal(fallback.continuous_production_checked,true);
    // The old map earned exactly as much, but cannot certify the new map.
    fallback = null;
    const {solveEconomicBound}=await import('../web/economic-bound.js');
    const repairFloors=[];
    const observedHighs=new Proxy(highs,{get(target,key){
        if(key!=='solve')return target[key];
        return (lp,...args)=>{
            const match=lp.match(/ local_income: [^\n]* >= ([^\n]+)/);
            if(match)repairFloors.push(Number(match[1]));
            return target.solve(lp,...args);
        };
    }});
    const carried=await tryPriorityPlan(pkg,input,{highs:observedHighs,solveModel,evaluateCounts:()=>null,
        evaluateBound:(p,o)=>o.exact?null:solveEconomicBound(highs,p,o),
        initialWitness:{seed:{keys:['rate:crop#0','units:crop#0'],values:[.5,1]},goals:{currency_value:.5},recipes:['crop']},
        onIncumbent:plan=>{fallback=plan;}
    });
    assert.equal(carried,null);
    assert.equal(fallback?.rate_per_second,.5);
    assert.ok(repairFloors.some(floor=>floor<=.5 && floor>=.5-1e-7));
    ceiling = .5005;
    fallback = null;
    const accepted = await search();
    assert.equal(accepted?.rate_per_second,.5);
    assert.equal(fallback,null);
});

test('a fully audited shift within the measured bound can finish without an exact full-catalogue solve', async () => {
    const highs = await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys = ['rate:crop#0','units:crop#0'];
    const build = payload => {
        const config = JSON.parse(payload);
        const complete = config.always_running_recipes == null || config.restrict_to_checked_recipes;
        const cap = complete ? .25 : .2501;
        return JSON.stringify({variables:2,variable_keys:keys,primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',true,false,1]],
            recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: x0\nSubject To\n shift: x0 - x1 <= 0\nBounds\n 0 <= x0 <= ${cap}\n 0 <= x1 <= 1\nGeneral\n x1\nEnd`});
    };
    const pkg = {exact_priority_problem:build,exact_problem:build,exact_plan:(_payload,_stage,report)=>{
        const {values} = JSON.parse(report);
        assert.deepEqual(values,[.25,1]);
        return JSON.stringify({success:true,rate_per_second:values[0]});
    }};
    const solveModel = (p,o,_,seed) => {
        const r = solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns && {values:keys.map((_,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue};
    };
    const {solveEconomicBound} = await import('../web/economic-bound.js');
    let fullProofs = 0;
    const evaluateBound = (p,o) => {
        if (o.exact && !o.scope) {
            fullProofs++;
            assert.deepEqual(o.seed.values,[.25,1]);
            assert.doesNotMatch(p.lp,/retain_currency/);
        }
        return solveEconomicBound(highs,p,o);
    };
    const plan = await tryPriorityPlan(pkg,{currency:'coins',always_running:true,roster:{dispatch:{work:[1]}}},{
        highs,solveModel,evaluateBound,initialWitness:{recipes:['crop'],counts:{crop:1},seed:{keys,values:[.2501,1]}},
    });
    assert.equal(fullProofs,0);
    assert.equal(plan?.rate_per_second,.25);
    assert.equal(plan.upper_bound ?? plan.continuous_upper_bounds[0][1],.2501);
    assert.ok(plan.continuous_production_checked);

    // After a physical refit raises the initial zero income, a tighter bound
    // on this same scope suffices without adding another recipe.
    const scoped=[];
    const newModel=payload=>build(payload).replace(' shift:',' scoped_shift:');
    const refined=await tryPriorityPlan({...pkg,exact_priority_problem:newModel},{
        currency:'coins',always_running:true,roster:{dispatch:{work:[1]}},
    },{
        highs,solveModel,initialWitness:{recipes:['crop'],seed:{keys,values:[0,0]}},
        evaluateBound:(model,settings)=>{
            const result=solveEconomicBound(highs,model,settings);
            scoped.push(settings.scope);
            return settings.relativeGap?{...result,proven:false,upper:.26}:result;
        },
    });
    assert.deepEqual(scoped,[[],[]]);
    assert.equal(refined?.rate_per_second,.25);
    assert.equal(refined.continuous_upper_bounds[0][1],.2501);

    // A seasonal measured map may earn more than the old map. Only a joint
    // shift closing against the new bound can finish on Round 0 without
    // checking the old site counts or solving a tighter bound round.
    for(const ceiling of [.2501,.251]){
        const measuredProblem=payload=>{
            const p=JSON.parse(build(payload)),config=JSON.parse(payload);
            if(config.always_running_recipes && !config.restrict_to_checked_recipes){
                p.variables++;p.variable_keys.push('unused#0');
                p.lp=p.lp.replace('0.2501',String(ceiling)).replace('\nGeneral','\n 0 <= x2 <= 0\nGeneral');
            }
            return JSON.stringify(p);
        };
        let countFits=0, boundCalls=0;
        const checked=await tryPriorityPlan({...pkg,exact_priority_problem:measuredProblem,exact_crop_variety_problem:build},{
            currency:'coins',always_running:true,season:'event',season_crop_minimums:{crop:1},roster:{dispatch:{work:[1]}},
        },{
            highs,solveModel:(model,...args)=>{
                if(model.lp.includes(' local_sites_'))countFits++;
                return solveModel(model,...args);
            },
            evaluateBound:(p,o)=>{boundCalls++;return evaluateBound(p,o);},
            initialWitness:{goals:{currency_value:.1},counts:{crop:1},recipes:['crop'],seed:{keys,values:[.1,1]}},
            onIncumbent:()=>{},
        });
        if(ceiling===.2501){
            assert.equal(checked?.rate_per_second,.25);
            assert.equal(countFits,0);
            assert.equal(boundCalls,1);
        }else{
            assert.equal(checked,null);
            assert.ok(boundCalls>1);
        }
    }
});

test('Round-0 fitJoint retains a sub-closing shift without pruning at the bound threshold', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:crop#0','continuous_site:Farm|crop#0'];
    const build=payload=>{
        const config=JSON.parse(payload);
        const restricted=Boolean(config.restrict_to_checked_recipes);
        const full=config.always_running_recipes == null;
        const cap=restricted || full ? 1 : 1.0005;
        const extra=restricted || full ? '' : '\n 0 <= x2 <= 0';
        const varKeys=restricted || full ? keys : [...keys,'unused#0'];
        return JSON.stringify({
            variables:varKeys.length,variable_keys:varKeys,primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',true,false,1]],
            recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: x0\nSubject To\n shift: x0 - x1 <= 0\nBounds\n 0 <= x0 <= ${cap}\n 0 <= x1 <= 1${extra}\nGeneral\n x1\nEnd`,
        });
    };
    const pkg={exact_priority_problem:build,exact_problem:build,exact_crop_variety_problem:build,
        exact_plan:(_p,_s,report)=>JSON.stringify({success:true,rate_per_second:JSON.parse(report).values[0]})};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns && {values:p.variable_keys.map((_,i)=>r.Columns['x'+i]?.Primal??0),objective:r.ObjectiveValue};
    };
    const {solveEconomicBound}=await import('../web/economic-bound.js');
    const calls=[];
    const plan=await tryPriorityPlan(pkg,{
        currency:'coins',always_running:true,season:'event',season_crop_minimums:{crop:1},roster:{dispatch:{work:[1]}},
    },{
        highs,solveModel,
        // Seed omits continuous_site:Farm|crop#0 (matching a non-compact draft seed).
        // Round-0 bound returns upper=1.002 > 1*1.001, objective=1.0005 <= 1*1.001.
        // Retaining the joint shift (1.0) lets Round 0 close on the initial scope retry.
        initialWitness:{goals:{currency_value:.9},counts:{crop:1},recipes:['crop'],seed:{keys:['rate:crop#0','units:crop#0'],values:[.9,1]}},
        evaluateBound:(model,settings)=>{
            calls.push({scope:settings.scope,exactGap:settings.exactGap,incomeTarget:settings.incomeTarget});
            const r=solveEconomicBound(highs,model,settings);
            if(calls.length===1)return {...r,upper:1.002,objective:1.0005,proven:false};
            return r;
        },
        onIncumbent:()=>{},
    });
    assert.equal(plan?.rate_per_second,1);
    assert.equal(calls.length,2);
    assert.deepEqual(calls[0].scope,['crop']);
    assert.deepEqual(calls[1].scope,['crop']);
    assert.equal(calls[1].exactGap,true);
});

test('measured income certification omits a redundant incumbent floor', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:crop#0','units:crop#0'];
    const problem={variables:2,variable_keys:keys,primary_objective:[[0,1]],tiebreak:[],
        integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',true,false,1]],
        recipe_variables:[[0,'crop'],[1,'crop']],lp:'Maximize\n obj: x0\nSubject To\n capacity: x0 - x1 <= 0\nBounds\n 0 <= x0 <= .5\n 0 <= x1 <= 1\nGeneral\n x1\nEnd'};
    const pkg={exact_priority_problem:()=>JSON.stringify(problem),exact_problem:()=>JSON.stringify(problem),
        exact_plan:(_payload,_stage,report)=>JSON.stringify({success:true,rate_per_second:JSON.parse(report).values[0]})};
    const solveModel=(p,o,_,seed)=>{
        const result=solveWithIncumbent(highs,p,o,seed,false);
        return result.Columns && {values:keys.map((_key,v)=>result.Columns['x'+v].Primal),objective:result.ObjectiveValue};
    };
    const {solveEconomicBound}=await import('../web/economic-bound.js');
    const evaluateBound=(p,o)=>{
        // The real seasonal RV12 dispatch model has a feasible better shift that
        // presolve loses only when the current income is duplicated as a row.
        assert.doesNotMatch(p.lp,/retain_currency/);
        return solveEconomicBound(highs,p,o);
    };
    const plan=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,roster:{dispatch:{measured:[1]}}},{
        highs,solveModel,evaluateBound,initialWitness:{recipes:['crop'],counts:{crop:1},seed:{keys,values:[.4,1]}}
    });
    assert.equal(plan.rate_per_second,.5);
    assert.equal(plan.continuous_upper_bounds[0][1],.5);
});

test('priorities after currency unlock unused producer recipes and skip duplicate pair retries on open gap', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:coin_crop#0','units:coin_crop#0','rate:exp_dish#0','units:exp_dish#0'];
    const build=(payload,_stage,key)=>{
        const cfg=JSON.parse(payload);
        const allowExp=!cfg.restrict_to_checked_recipes || cfg.always_running_recipes?.includes('exp_dish');
        const obj=key==='aniimo_exp'?[[2,1]]:[[0,1]];
        const expUb=allowExp?1:0;
        return JSON.stringify({variables:4,variable_keys:keys,primary_objective:obj,tiebreak:[],
            integer_groups:[['coin_crop',[[1,1]],1],['exp_dish',[[3,1]],1]],
            recipe_options:[[0,'coin_crop','Farmland',false,false,1],[2,'exp_dish','Dance Pad Polisher',false,false,1]],
            recipe_variables:[[0,'coin_crop'],[1,'coin_crop'],[2,'exp_dish'],[3,'exp_dish']],
            lp:`Maximize\n obj: + 1 x${obj[0][0]}\nSubject To\n c0: x0 - x1 <= 0\n c1: x2 - x3 <= 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= ${expUb}\n 0 <= x3 <= ${expUb}\nGeneral\n x1\n x3\nEnd`});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,
        exact_plan:(_payload,_stage,report)=>{
            const {values}=JSON.parse(report);
            return JSON.stringify({success:true,rate_per_second:values[0],priorities:[{target:'coins',per_second:values[0]},{target:'aniimo_exp',per_second:values[2]}]});
        }};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns&&{values:keys.map((_,v)=>r.Columns['x'+v].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper:r.UpperBound};
    };
    const plan=await tryPriorityPlan(pkg,{currency:'coins',priorities:['coins','aniimo_exp'],always_running:true},{highs,solveModel});
    assert.equal(plan?.rate_per_second,1);
    assert.equal(plan?.comparison_goals?.floors?.find(([t])=>t==='aniimo_exp')?.[1],1);

    // When relax_pair_coverage=true hits an open gap (needsWiderSearch) with
    // pair_relax=0, tryPriorityPlan must not re-run with relax_pair_coverage=false.
    let exactPairCalls=0;
    const gapBuild=payload=>{
        const cfg=JSON.parse(payload);
        if(!cfg.relax_pair_coverage)exactPairCalls++;
        const relaxed=cfg.always_running_recipes!=null && !cfg.restrict_to_checked_recipes;
        return JSON.stringify({variables:2,variable_keys:['rate:crop#0','units:crop#0'],primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',false,false,1]],recipe_variables:[[0,'crop'],[1,'crop']],
            lp:`Maximize\n obj: x0\nSubject To\n s: x0 - x1 <= 0\nBounds\n 0 <= x0 <= ${relaxed?.505:.5}\n 0 <= x1 <= 1\nGeneral\n x1\nEnd`});
    };
    let inc=null;
    const gapRes=await tryPriorityPlan(
        {exact_priority_problem:gapBuild,exact_problem:gapBuild,exact_plan:(_p,_s,r)=>JSON.stringify({success:true,rate_per_second:JSON.parse(r).values[0]})},
        {currency:'coins',always_running:true,roster:{dispatch:{fixed:[1]}}},
        {highs,solveModel:(p,o,_,s)=>{const r=solveWithIncumbent(highs,p,o,s,false);return r.Columns&&{values:p.variable_keys.map((_,v)=>r.Columns['x'+v].Primal),objective:r.ObjectiveValue};},
            evaluateCounts:()=>null,onIncumbent:p=>{inc=p;}});
    assert.equal(gapRes,null);
    assert.equal(inc?.rate_per_second,.5);
    assert.equal(exactPairCalls,0);
});

test('relaxed pass clears unnecessary pair_relax via restoreCatalogue instead of retrying full pair pass', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:crop#0','units:crop#0','pair_relax:("Heat Furnace", "Cooling Unit"):("Warm", "Freeze")#0'];
    let exactPairCalls=0;
    const build=payload=>{
        const cfg=JSON.parse(payload);
        if(!cfg.relax_pair_coverage)exactPairCalls++;
        return JSON.stringify({variables:3,variable_keys:keys,primary_objective:[[0,1]],tiebreak:[],
            integer_groups:[['crop',[[1,1]],1]],recipe_options:[[0,'crop','Farm',false,false,1]],
            recipe_variables:[[0,'crop'],[1,'crop']],
            lp:'Maximize\n obj: + 1 x0\nSubject To\n c0: x0 - x1 <= 0\nBounds\n 0 <= x0 <= 1\n 0 <= x1 <= 1\n 0 <= x2 <= 2\nGeneral\n x1\n x2\nEnd'});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,
        exact_plan:(_p,_s,r)=>JSON.stringify({success:true,rate_per_second:JSON.parse(r).values[0]})};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        if(!r.Columns)return null;
        const values=p.variable_keys.map((_,v)=>r.Columns['x'+v].Primal);
        // Simulate HiGHS choosing a free pair_relax > 0 when not constrained to 0.
        if(!p.lp.includes('no_relax_pair_'))values[2]=2;
        return {values,objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper:r.UpperBound};
    };
    const plan=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,roster:{dispatch:{fixed:[1]}}},{
        highs,solveModel,initialWitness:{recipes:['crop'],counts:{crop:1},seed:{keys,values:[1,1,2]}},
    });
    assert.equal(plan?.rate_per_second,1);
    assert.equal(exactPairCalls,0);
});

test('draft refines an integer-infeasible level_up LP ceiling and dispatched integerPace falls through to iterative proof', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:crop#0','units:crop#0','pace#0'];
    const build=(payload,stage,key)=>{
        const goal=key==='level_up'?2:0;
        const paceFloor=JSON.parse(stage).pace??0;
        return JSON.stringify({variables:3,variable_keys:keys,primary_objective:[[goal,1]],tiebreak:[],
            recipe_variables:[[0,'crop'],[1,'crop']],recipe_options:[[0,'crop','Farm',false,false,1]],
            integer_groups:[['crop',[[1,1]],1]],
            lp:['Maximize',' obj: x'+goal,'Subject To',' produce: x0 - x1 <= 0',
                ' upgrade: x2 - 0.5 x1 <= 0',' posts: x1 <= 1.5',' prior: x2 >= '+paceFloor,
                'Bounds',' 0 <= x0 <= 1',' 0 <= x1 <= 1.5',' x2 >= 0','General',' x1','End'].join('\n')});
    };
    const pkg={exact_priority_problem:build,exact_problem:build,
        exact_plan:(_p,_s,r)=>JSON.stringify({success:true,rate_per_second:JSON.parse(r).values[0]})};
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns&&{values:keys.map((_,v)=>r.Columns['x'+v].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper:r.UpperBound};
    };
    // Draft (no dispatch): LP level_up ceiling is 0.75 (from x1=1.5), integer max is 0.5.
    const draft=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,map_dispatch_pending:true,
        priorities:['level_up','coins'],roster:{members:[],dispatch:{}}},{highs,solveModel});
    assert.equal(draft?.comparison_goals?.pace,0.5);
    assert.equal(draft?.rate_per_second,1);
    assert.equal(draft?.continuous_production_checked,true);

    // Dispatched with >2 witness recipes: skips monolithic zero-gap shortcut and
    // closes through the iterative dispatched proof loop even when integerPace triggers.
    const dispatched=await tryPriorityPlan(pkg,{currency:'coins',always_running:true,
        priorities:['level_up','coins'],roster:{members:[],dispatch:{crop:[1]}}},{
        highs,solveModel,initialWitness:{recipes:['crop','unused_a','unused_b'],seed:{keys,values:[1,1,0.5]}},
    });
    assert.equal(dispatched?.comparison_goals?.pace,0.5);
    assert.equal(dispatched?.rate_per_second,1);
    assert.equal(dispatched?.continuous_production_checked,true);
});

test('restoreCatalogue native fast path enforces allowPairRelax=false and short-circuits infeasible lifts', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    // Build a 66-variable model so restoreCatalogue uses its native single-model bound-fixing path.
    const n=66;
    const keys=['rate:crop#0','units:crop#0','environment:Heat Furnace:Warm#0','pair_relax:a:b#0',
        ...Array.from({length:n-4},(_,i)=>`rate:idle_${i}#0`)];
    const lp=[
        'Maximize',' obj: + 10 x0',
        'Subject To',
        ' produce: x0 - x1 <= 0',
        ' cover: x2 + x3 - x1 >= 0',
        ' cap_env: x2 <= 0',
        'Bounds',
        ' 0 <= x0 <= 1',' 0 <= x1 <= 1',' 0 <= x2 <= 1',' 0 <= x3 <= 1',
        ...Array.from({length:n-4},(_,i)=>` 0 <= x${i+4} <= 1`),
        'General',' x1',' x2',' x3','End',
    ].join('\n');
    const problem={variables:n,variable_keys:keys,primary_objective:[[0,10]],tiebreak:[],lp};
    const values=Array(n).fill(0);
    values[0]=1; values[1]=1; values[3]=1;
    let solveModelCalls=0;
    const solveModel=async()=>{solveModelCalls++;return null;};
    // With allowPairRelax=true, pair_relax x3=1 is allowed and lift succeeds without calling solveModel.
    const relaxed=await restoreCatalogue(highs,solveModel,problem,{keys,values},{allowPairRelax:true});
    assert.ok(relaxed?.polished);
    assert.equal(relaxed.values[3],1);
    assert.equal(solveModelCalls,0);
    // With allowPairRelax=false, x3 is fixed to 0 while x2 <= 0 cannot cover x1=1 -> returns null via LP check.
    const strict=await restoreCatalogue(highs,solveModel,problem,{keys,values},{allowPairRelax:false});
    assert.equal(strict,null);
    assert.equal(solveModelCalls,0);
});

test('restoreCatalogue warm-integer LP fast path skips MIP when warm staff matches LP ceiling and falls back when infeasible', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const n=66;
    const keys=['rate:crop#0','units:crop#0','staff:Farm:a#0','staff:Farm:b#0',
        ...Array.from({length:n-4},(_,i)=>`rate:idle_${i}#0`)];
    // LP relaxation prefers fractional x2=0.5, x3=0.5 (or symmetric 0.5/0.5) to satisfy 2*x2 + 2*x3 >= 2
    // while objective has -0.001*x2 - 0.001*x3? No: make x2 + x3 <= 1, cap: x2 <= 0.5 + x0?
    // Simpler: x0 <= x1, 2*x2 + 2*x3 >= x1, x2 <= 1, x3 <= 1, cap_a: 2*x2 <= 1 + x3?
    // If 2*x2 + 2*x3 >= x1 (with x1=1) and x2 + x3 <= 1, LP has fractional x2=0.5, x3=0, obj=10 (primary_objective=[[0,10]]).
    const lp=[
        'Maximize',' obj: + 10 x0',
        'Subject To',
        ' produce: x0 - x1 <= 0',
        ' staff_req: 2 x2 + 2 x3 - x1 >= 0',
        ' staff_cap: x2 + x3 <= 1',
        'Bounds',
        ' 0 <= x0 <= 1',' 0 <= x1 <= 1',' 0 <= x2 <= 1',' 0 <= x3 <= 1',
        ...Array.from({length:n-4},(_,i)=>` 0 <= x${i+4} <= 1`),
        'General',' x1',' x2',' x3','End',
    ].join('\n');
    const problem={variables:n,variable_keys:keys,primary_objective:[[0,10]],tiebreak:[],lp};
    const values=Array(n).fill(0);
    values[0]=1; values[1]=1; values[2]=1; values[3]=0;
    let solveModelCalls=0;
    const solveModel=async()=>{solveModelCalls++;return null;};
    const res=await restoreCatalogue(highs,solveModel,problem,{keys,values},{allowPairRelax:false});
    assert.ok(res?.proven && res?.polished);
    assert.equal(res.objective,10);
    assert.equal(res.values[2],1);
    assert.equal(res.values[3],0);
    assert.equal(solveModelCalls,0);
    // When warm-start has an infeasible integer staff assignment (x2=0, x3=0), it falls back to MIP and still finds x2+x3>=1.
    const badWarm=Array(n).fill(0);
    badWarm[0]=1; badWarm[1]=1;
    const fallback=await restoreCatalogue(highs,solveModel,problem,{keys,values:badWarm},{allowPairRelax:false});
    assert.ok(fallback?.proven && fallback?.polished);
    assert.equal(fallback.objective,10);
    assert.ok(fallback.values[2]+fallback.values[3]>=1);
    assert.equal(solveModelCalls,0);
});

test('refines integer-infeasible non-level_up prefix priorities before coins instead of failing', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    // aniipods LP ceiling is 1.5 (from fractional site x1 <= 1.5), while integer max is 1.0.
    // Without prefix MIP refinement, locking aniipods >= 1.5 makes coins infeasible.
    const keys=['rate:pod#0','units:pod#0','rate:crop#0','units:crop#0'];
    const build=(payload,stageJson,key)=>{
        const stage=JSON.parse(stageJson);
        const podFloor=(stage.floors??[]).find(([n])=>n==='aniipods')?.[1]??0;
        const goal=key==='aniipods'?0:2;
        const coef=key==='aniipods'?1:10;
        return JSON.stringify({
            variables:4,variable_keys:keys,primary_objective:[[goal,coef]],tiebreak:[],
            recipe_variables:[[0,'pod'],[1,'pod'],[2,'crop'],[3,'crop']],
            recipe_options:[[0,'pod','Aniipod Maker',false,false,1],[2,'crop','Farm',false,false,1]],
            integer_groups:[['pod',[[1,1]],1],['crop',[[3,1]],1]],
            production_only:true,
            lp:[
                'Maximize',` obj: ${coef} x${goal}`,
                'Subject To',
                ' pod_cap: x0 - x1 <= 0',
                ' pod_sites: x1 <= 1.5',
                ' crop_cap: x2 - x3 <= 0',
                ' crop_sites: x3 <= 2',
                ` pod_floor: x0 >= ${podFloor}`,
                'Bounds',' x0 >= 0',' x1 >= 0',' x2 >= 0',' x3 >= 0',
                'General',' x1',' x3','End',
            ].join('\n'),
        });
    };
    const pkg={
        exact_priority_problem:build,
        exact_problem:(payload,stage)=>build(payload,stage,'coins'),
        exact_plan:(_p,_s,rep)=>JSON.stringify({success:true,rate_per_second:10*JSON.parse(rep).values[2]}),
    };
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        return r.Columns&&{values:keys.map((_,v)=>r.Columns['x'+v].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper:r.UpperBound};
    };
    const plan=await tryPriorityPlan(pkg,{
        currency:'coins',always_running:true,map_dispatch_pending:true,
        priorities:['aniipods','coins'],roster:{members:[],dispatch:{}},
    },{highs,solveModel});
    assert.ok(plan?.success,'prefix MIP refinement resolves integer-infeasible aniipods LP ceiling');
    assert.equal(plan.comparison_goals.floors.find(([k])=>k==='aniipods')?.[1],1);
    assert.equal(plan.rate_per_second,20);
});

test('falsely low dual bound below verified witness does not poison bestBoundUpper', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:crop#0','units:crop#0','rate:alt#0','units:alt#0'];
    const build=()=>JSON.stringify({
        variables:4,variable_keys:keys,primary_objective:[[0,10],[2,10]],tiebreak:[],
        recipe_variables:[[0,'crop'],[1,'crop'],[2,'alt'],[3,'alt']],
        recipe_options:[[0,'crop','Farm',false,false,1],[2,'alt','Farm',false,false,1]],
        integer_groups:[['crop',[[1,1]],1],['alt',[[3,1]],1]],
        lp:[
            'Maximize',' obj: 10 x0 + 10 x2',
            'Subject To',
            ' cap0: x0 - x1 <= 0',' cap2: x2 - x3 <= 0',
            ' sites: x1 + x3 <= 1',
            'Bounds',' x0 >= 0',' x1 >= 0',' x2 >= 0',' x3 >= 0',
            'General',' x1',' x3','End',
        ].join('\n'),
    });
    const pkg={
        exact_priority_problem:build,
        exact_problem:build,
        exact_plan:(_p,_s,rep)=>{
            const v=JSON.parse(rep).values;
            return JSON.stringify({success:true,rate_per_second:10*(v[0]+v[2])});
        },
    };
    let boundCalls=0;
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        if(!r.Columns)return null;
        const values=p.variable_keys.map((_k,i)=>r.Columns['x'+i].Primal);
        let upper=r.UpperBound;
        // Simulate a HiGHS presolve numerical quirk on Round 0 returning a dual bound
        // strictly below the physically verified witness (9.5 < 10.0).
        if(!p.lp.includes('actual_shift_') && !p.lp.includes('exact_count_') && ++boundCalls===1){
            upper=9.5;
        }
        return {values,objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper};
    };
    const input={currency:'coins',always_running:true,priorities:['coins'],roster:{members:[],dispatch:{crop:[1],alt:[1]}}};
    const plan=await tryPriorityPlan(pkg,input,{
        highs,solveModel,
        initialWitness:{recipes:['crop','alt','unused'],seed:{keys,values:[1,1,0,0]}},
    });
    assert.ok(plan?.success,'valid later bound closes even after a falsely low Round-0 dual');
    assert.equal(plan.rate_per_second,10);
    assert.ok(boundCalls<=3,`expected quick closure without extra rounds, got ${boundCalls} bound calls`);
});

test('skipCoinProof returns checked prefix plan without failing when coins gap exceeds threshold', async () => {
    const highs=await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),
        print(){},printErr(){}});
    const keys=['rate:pod#0','units:pod#0','rate:crop#0','units:crop#0','rate:alt#0','units:alt#0','staff:Farm:a#0'];
    const build=(_payload,stageJson,key)=>{
        const stage=JSON.parse(stageJson);
        const podFloor=(stage.floors??[]).find(([n])=>n==='aniipods')?.[1]??0;
        const obj=key==='aniipods' ? '1 x0' : '10 x2 + 15 x4';
        const pri=key==='aniipods' ? [[0,1]] : [[2,10],[4,15]];
        const rows=[
            ' cap0: x0 - x1 <= 0',' cap2: x2 - x3 <= 0',' cap4: x4 - x5 <= 0',
            ' cap_pod: x1 <= 1',' cap_crop: x3 <= 1',' cap_alt: x5 <= 1',
            ' staff_alt: x4 - x6 <= 0',' half_staff: 2 x6 <= 1',
            ...(podFloor>0 ? [` floor_pod: x0 >= ${podFloor}`] : []),
        ];
        return JSON.stringify({
            variables:7,variable_keys:keys,primary_objective:pri,tiebreak:[],
            recipe_variables:[[0,'pod'],[1,'pod'],[2,'crop'],[3,'crop'],[4,'alt'],[5,'alt']],
            recipe_options:[[0,'pod','Aniipod Maker',false,false,1],[2,'crop','Farm',false,false,1],[4,'alt','Farm',false,false,1]],
            integer_groups:[['pod',[[1,1]],1],['crop',[[3,1]],1],['alt',[[5,1]],1]],
            production_only:true,
            lp:['Maximize',' obj: '+obj,'Subject To',...rows,'Bounds',
                ' x0 >= 0',' x1 >= 0',' x2 >= 0',' x3 >= 0',' x4 >= 0',' x5 >= 0',' x6 >= 0',
                'General',' x1',' x3',' x5',' x6','End'].join('\n'),
        });
    };
    const pkg={
        exact_priority_problem:build,
        exact_problem:(p,s)=>build(p,s,'coins'),
        exact_plan:(_p,_s,rep)=>{
            const v=JSON.parse(rep).values;
            return JSON.stringify({success:true,rate_per_second:10*v[2]+15*v[4],priorities:[{target:'aniipods',per_second:v[0]}]});
        },
    };
    const solveModel=(p,o,_,seed)=>{
        const r=solveWithIncumbent(highs,p,o,seed,false);
        if(!r.Columns)return null;
        return {values:p.variable_keys.map((_k,i)=>r.Columns['x'+i].Primal),objective:r.ObjectiveValue,proven:r.Status==='Optimal',upper:r.UpperBound};
    };
    const baseInput={currency:'coins',always_running:true,priorities:['aniipods','coins'],roster:{members:[],dispatch:{}}};
    let incumbentSeen=null, boundCalls=0;
    const evaluateBound=async()=>{boundCalls++;return {upper:17.5,values:null,activeRecipes:[]};};
    const strict=await tryPriorityPlan(pkg,baseInput,{highs,solveModel,evaluateBound,onIncumbent:p=>{incumbentSeen=p;}});
    assert.equal(strict,null);
    assert.ok(incumbentSeen?.success);
    assert.ok(boundCalls>0);
    boundCalls=0;
    const fast=await tryPriorityPlan(pkg,baseInput,{highs,solveModel,evaluateBound,skipCoinProof:true});
    assert.ok(fast?.success,'skipCoinProof returns checked plan directly');
    assert.equal(boundCalls,0,'skipCoinProof skips economic bound rounds');
    assert.equal(fast.comparison_goals.floors.find(([k])=>k==='aniipods')?.[1],1);
    assert.equal(fast.rate_per_second,10);
});
