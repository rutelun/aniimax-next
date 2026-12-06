import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import highsModule from '../web/vendor/highs/highs.mjs';
import {economicRecipeUse, solveEconomicBound, suggestEconomicScope} from '../web/economic-bound.js';

const highs = await highsModule({wasmBinary:fs.readFileSync(new URL('../web/vendor/highs/highs.wasm', import.meta.url)),
    print(){}, printErr(){}});

test('unrestricted relaxation returns its bound and a keyed primal for auditing', () => {
    const problem = {
        lp:'Maximize\n obj: x0\nSubject To\n site: 2 x0 - x1 <= 0\n demand: x0 <= 0.25\nBounds\n 0 <= x0 <= 1\n 1 <= x1 <= 1\nGeneral\n x1\nEnd',
        variables:2, production_only:true, primary_objective:[[0,1]], variable_keys:['rate:a#0','units:a#0'],
        recipe_options:[[0,'a','Workshop',false,false,2]],
    };
    const result = solveEconomicBound(highs, problem, {scope:[], timeLimit:1});
    assert.equal(result.upper,.25);
    const exact = solveEconomicBound(highs, problem, {exact:true});
    assert.equal(exact.proven,true);
    assert.equal(exact.upper,result.upper);
    assert.equal(result.objective,.25);
    assert.deepEqual(result.keys,problem.variable_keys);
    assert.deepEqual(result.values,[.25,1]);
    assert.deepEqual(result.throttledRecipes,['a']);
    const discovery = solveEconomicBound(highs,problem,{discovery:true,timeLimit:1});
    assert.equal(discovery.objective,.25);
    assert.equal(discovery.upper,null);
    assert.equal(discovery.proven,false);
    assert.equal(solveEconomicBound(highs,{...problem,continuousRestricted:true}),null);
});

test('dispatch combines workers at one reservation and keeps electric sites separate', () => {
    const problem = {variable_keys:['rate:a__by1#0','rate:a__by2#0','continuous_site:Workshop|a#0',
        'rate:a__electric1#0','units:a__electric1#0','rate:b#0','units:b#0'],
    recipe_options:[[0,'a','Workshop',false,false,2],[1,'a','Workshop',false,false,4],
        [3,'a','Workshop',false,true,3],[5,'b','Oven',false,false,1]]};
    const result = economicRecipeUse(problem,[.25,.125,1,1/3,1,0,1]);
    assert.deepEqual(result.activeRecipes,['a']);
    assert.deepEqual(result.occupiedRecipes,['a','b']);
    assert.deepEqual(result.throttledRecipes,['b']);
});

test('unequal consumer loads identify the competing recipes and their source', () => {
    const problem = {variables:6, variable_keys:['rate:crop#0','units:crop#0','rate:a#0','units:a#0','rate:b#0','units:b#0'],
        recipe_options:[[0,'crop','Garden',false,false,1],[2,'a','Oven',false,false,1],[4,'b','Mill',false,false,1]],
        lp:'Maximize\n obj: x2\nSubject To\n balance: + 1 x0 - 1 x2 - 1 x4 >= 0\nBounds\nEnd'};
    assert.deepEqual(new Set(suggestEconomicScope(problem,[1,1,.25,1,.75,1],['mandatory'])),
        new Set(['mandatory','crop','a','b']));
    assert.deepEqual(suggestEconomicScope(problem,[1,1,.5,1,.5,1]),[]);
    const sellAll={...problem,variables:7,variable_keys:[...problem.variable_keys,'sold:crop#0'],
        lp:problem.lp.replace('x4 >= 0','x4 - 1 x6 = 0')};
    assert.deepEqual(new Set(suggestEconomicScope(sellAll,[1,1,.25,1,.75,1,0])),new Set(['crop','a','b']));
});

test('a search stopping within the relative gap keeps its certified upper bound', () => {
    const problem={production_only:true,variables:1,variable_keys:['rate:crop#0'],
        primary_objective:[[0,1]],lp:'Maximize\n obj: x0\nEnd',
        recipe_options:[[0,'crop','Farmland',true,false,1]]};
    const native={getDimensions:()=>({numCols:1}),getColName:()=>'x0',options:{set(){}},run(){},
        getModelStatus:()=>7,getObjectiveValue:()=>10,getSolution:()=>({colValue:[10]}),dispose(){},
        info:{get:name=>({mip_dual_bound:10.01,primal_solution_status:2,mip_gap:.001})[name]}};
    const runtime={constants:{modelStatus:{optimal:7},solutionStatus:{feasible:2}},createModel:()=>native};
    const result=solveEconomicBound(runtime,problem,{exact:true,relativeGap:.002});
    assert.equal(result.objective,10);
    assert.equal(result.upper,10.01);
    assert.equal(result.proven,false);
});

test('measured income uses the dual bound of the relaxation to certify a physical shift', () => {
    const problem={production_only:true,variables:1,variable_keys:['rate:crop#0'],
        primary_objective:[[0,1]],lp:'Maximize\n obj: x0\nEnd',
        recipe_options:[[0,'crop','Farmland',true,false,1]]};
    const native={getDimensions:()=>({numCols:1}),getColName:()=>'x0',
        options:{set(options){assert.equal(options.mip_rel_gap,.002);}},
        run(callbacks) {
            callbacks.improving({data:{mip_primal_bound:99,mip_solution:[1]}});
            callbacks.improving({data:{mip_primal_bound:101,mip_solution:[1]}});
            // Small relative gap above the target, target certified, and a
            // relaxed incumbent which itself exceeds the physical target.
            for(const [lower,upper,expected] of [[100.01,100.21,false],[100,100.19,true],[101,101.18,true],[101,102,false],[101,100,false]]) {
                let stopped=false;
                callbacks.interrupt({data:{mip_primal_bound:lower,mip_dual_bound:upper},interrupt(){stopped=true;}});
                assert.equal(stopped,expected);
            }
        },
        getModelStatus:()=>17,getObjectiveValue:()=>100,getSolution:()=>({colValue:[100]}),dispose(){},
        info:{get:name=>({mip_dual_bound:100.19,primal_solution_status:2})[name]}};
    const runtime={constants:{modelStatus:{optimal:7,interrupted:17},solutionStatus:{feasible:2},
        callbackType:{mipInterrupt:'interrupt',mipImprovingSolution:'improving'}},createModel:()=>native};
    const proposals=[];
    const result=solveEconomicBound(runtime,problem,{exact:true,relativeGap:.002,incomeTarget:100.2,onRecipes:names=>proposals.push(names)});
    assert.deepEqual(proposals,[['crop']]);
    assert.equal(result.upper,100.19);
    assert.equal(result.objective,100);
    assert.equal(result.proven,false);
});

test('an unresolved physical target resumes beyond the native gap', () => {
    const problem={production_only:true,variables:1,variable_keys:['rate:crop#0'],
        primary_objective:[[0,1]],lp:'Maximize\n obj: x0\nEnd',recipe_options:[]};
    const gaps=[];
    const native={getDimensions:()=>({numCols:1}),getColName:()=>'x0',
        options:{set(options){gaps.push(options.mip_rel_gap);}},run(){},
        getModelStatus:()=>7,getObjectiveValue:()=>100,getSolution:()=>({colValue:[100]}),dispose(){},
        info:{get:name=>({mip_gap:gaps.at(-1),mip_dual_bound:gaps.at(-1)?100.2:100,primal_solution_status:2})[name]}};
    const runtime={constants:{modelStatus:{optimal:7},solutionStatus:{feasible:2},
        callbackType:{mipInterrupt:'interrupt'}},createModel:()=>native};
    const result=solveEconomicBound(runtime,problem,{exact:true,relativeGap:.002,incomeTarget:100.1});
    assert.deepEqual(gaps,[.002,0]);
    assert.equal(result.upper,100);
    assert.equal(result.proven,true);

    // With deferExactGap, an improving relaxed incumbent returns needsExactGap
    // so the caller can try restoring and closing before paying for a full restart.
    const deferredGaps=[];
    const deferredNative={...native,options:{set(options){deferredGaps.push(options.mip_rel_gap);}},
        info:{get:name=>({mip_gap:deferredGaps.at(-1),mip_dual_bound:100.2,primal_solution_status:2})[name]}};
    const deferredRuntime={...runtime,createModel:()=>deferredNative};
    const deferred=solveEconomicBound(deferredRuntime,problem,{exact:true,relativeGap:.002,deferExactGap:true,incomeTarget:100.1});
    assert.deepEqual(deferredGaps,[.002]);
    assert.equal(deferred.needsExactGap,true);
    assert.equal(deferred.upper,100.2);
});

test('relax_min_reasons drops selector binaries while keeping a valid upper bound', async () => {
    const pkg = await import('../web/pkg/aniimax.js');
    pkg.initSync({module: fs.readFileSync(new URL('../web/pkg/aniimax_bg.wasm', import.meta.url))});
    const base = {
        currency: 'coins',
        aniimo: 'best',
        always_running: true,
        always_running_recipes: ['candied_strawberries', 'strawberry_candy'],
        facilities: {
            Farmland: [{count: 10, level: 5}],
            'Pickling Jar': [{count: 2, level: 5}],
            'Blazing Stove': [{count: 2, level: 5}],
            'Simmering Pot': [{count: 2, level: 5}],
        },
        modules: {ecological_module: 3, kitchen_module: 3, resource_detector: 3, crafting_module: 3},
        priorities: ['coins'],
    };
    const exactProb = JSON.parse(pkg.exact_priority_problem(JSON.stringify(base), JSON.stringify({floors: []}), 'coins'));
    const relaxedProb = JSON.parse(pkg.exact_priority_problem(JSON.stringify({...base, relax_min_reasons: true}), JSON.stringify({floors: []}), 'coins'));
    assert.ok(relaxedProb.variables < exactProb.variables, 'relax_min_reasons should emit fewer auxiliary variables');
    const exactSol = highs.solve(exactProb.lp, {mip_rel_gap: 0, mip_abs_gap: 0, mip_feasibility_tolerance: 1e-9});
    const relaxedSol = highs.solve(relaxedProb.lp, {mip_rel_gap: 0, mip_abs_gap: 0, mip_feasibility_tolerance: 1e-9});
    assert.equal(exactSol.Status, 'Optimal');
    assert.equal(relaxedSol.Status, 'Optimal');
    assert.ok(relaxedSol.ObjectiveValue >= exactSol.ObjectiveValue - 1e-7,
        `relaxed bound ${relaxedSol.ObjectiveValue} must be >= exact ${exactSol.ObjectiveValue}`);
});

test('solveEconomicBound retries 1e-7 with presolve enabled before falling back to presolve off', () => {
    const problem = {
        production_only: true,
        variables: 2,
        variable_keys: ['rate:a#0', 'units:a#0'],
        primary_objective: [[0, 1]],
        lp: 'Maximize\n obj: x0\nEnd',
        recipe_options: [[0, 'a', 'Workshop', false, false, 2]],
    };
    const runtime = {
        constants: { modelStatus: { optimal: 7, infeasible: 8, interrupted: 17 }, solutionStatus: { feasible: 2 },
            callbackType: { mipInterrupt: 'interrupt', mipImprovingSolution: 'improving' } },
    };
    const optionLog = [];
    let runs = 0;
    const retryNative = {
        getDimensions: () => ({ numCols: 2 }),
        getColName: i => `x${i}`,
        clearSolver() {},
        options: { set(o) { optionLog.push(o); } },
        run() { runs++; },
        getModelStatus: () => runs === 1 ? 8 : 7,
        getObjectiveValue: () => 10,
        getSolution: () => ({ colValue: [0.5, 1] }),
        dispose() {},
        info: { get: name => ({ mip_dual_bound: 10, primal_solution_status: 2, mip_gap: 0 })[name] },
    };
    const retryRes = solveEconomicBound({ ...runtime, createModel: () => retryNative }, problem, { exact: true });
    assert.equal(runs, 2);
    assert.equal(retryRes.upper, 10);
    assert.equal(optionLog.some(o => o.primal_feasibility_tolerance === 1e-7 && !('presolve' in o)), true);
    assert.equal(optionLog.some(o => o.presolve === 'off'), false);
});

test('certify_floor with presolve on strips tiebreaks and certifies infeasible income targets', () => {
    const problem = {
        production_only: true,
        variables: 2,
        variable_keys: ['rate:a#0', 'units:a#0'],
        primary_objective: [[0, 4]],
        lp: 'Maximize\n obj: 4 x0 + 1e-9 x1\nSubject To\n cap: 2 x0 - x1 <= 0\n lim: x1 <= 5\nBounds\n 0 <= x0 <= 10\n 0 <= x1 <= 5\nGeneral\n x1\nEnd',
        recipe_options: [[0, 'a', 'Workshop', false, false, 2]],
    };
    const pruned = solveEconomicBound(highs, problem, { exact: true, relativeGap: 0.001, incomeTarget: 10.5 });
    assert.deepEqual(pruned, { upper: 10.5, proven: true, scope: [] });
    const feasible = solveEconomicBound(highs, problem, { exact: true, relativeGap: 0.001, incomeTarget: 9.5 });
    assert.equal(feasible.objective, 10);
});
