import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import highsModule from '../web/vendor/highs/highs.mjs';
import {excludesIncomeFloor,tightenIntegerBounds,tightenReducedCostUnits} from '../web/bound-tightening.js';
import {withProductionBounds} from '../web/priority-search.js';

const highs=await highsModule({wasmBinary:await readFile(new URL('../web/vendor/highs/highs.wasm',import.meta.url)),print(){},printErr(){}});
const problem={variables:2,variable_keys:['fast','slow'],production_only:true,primary_objective:[[0,5],[1,4]],
    integer_groups:[['whole buildings',[[0,1],[1,1]],3]],
    lp:'Maximize\n obj: 5 x0 + 4 x1\nSubject To\n space: x0 + x1 <= 2.5\nBounds\n 0 <= x0 <= 2\n 0 <= x1 <= 2\nGeneral\n x0\n x1\nEnd'};

test('LP bounds round integer sums and preserve every feasible plan above the incumbent floor',()=>{
    const cuts=tightenIntegerBounds(highs,problem,{values:[2,0],objective:10});
    assert.ok(cuts.some(c=>c.upper===2));
    assert.ok(cuts.some(c=>c.lower===2));
    for(let a=0;a<=2;a++)for(let b=0;b<=2;b++){
        if(a+b>2.5 || 5*a+4*b<10*(1-1e-4))continue;
        for(const cut of cuts){
            const value=cut.terms.reduce((s,[key,c])=>s+c*(key==='fast'?a:b),0);
            assert.ok(cut.lower==null?value<=cut.upper:value>=cut.lower);
        }
    }
    const guarded=withProductionBounds(problem,cuts);
    const result=highs.solve(guarded.lp);
    assert.equal(result.Status,'Optimal');
    assert.equal(result.ObjectiveValue,10);
});

test('integer cuts transfer with semantic columns and keep the lower-bound direction',()=>{
    const later={...problem,variable_keys:['slow','fast']};
    const lp=withProductionBounds(later,[{terms:[['fast',1]],lower:1},{terms:[['slow',1]],upper:0}]).lp;
    assert.match(lp,/priority_upper_0: \+ 1 x1 >= 1/);
    assert.match(lp,/priority_upper_1: \+ 1 x0 <= 0/);
});

test('a numerical bound just below an integer cannot remove that integer solution',()=>{
    const p={...problem,variables:1,variable_keys:['unit'],primary_objective:[[0,1]],integer_groups:[['unit',[[0,1]],2]],
        lp:'Maximize\n obj: x0\nSubject To\n edge: x0 <= 0.99999999\nBounds\n 0 <= x0 <= 2\nGeneral\n x0\nEnd'};
    const cuts=tightenIntegerBounds(highs,p,{values:[1],objective:.99999999});
    assert.ok(cuts.every(c=>c.upper==null||c.upper>=1));
});

test('no bound is fabricated without a usable incumbent, metadata, or probing budget',()=>{
    assert.deepEqual(tightenIntegerBounds(highs,{...problem,production_only:false},{values:[2,0],objective:10}),[]);
    assert.deepEqual(tightenIntegerBounds(highs,problem,{values:[2],objective:10}),[]);
    assert.deepEqual(tightenIntegerBounds(highs,problem,{values:[2,0],objective:10},{maxProbes:0}),[]);
});

test('tightenReducedCostUnits fixes provably suboptimal units: without cutting optimal integer plans',()=>{
    const p={variables:2,variable_keys:['units:good','units:bad'],production_only:true,primary_objective:[[0,10],[1,1]],
        lp:'Maximize\n obj: 10 x0 + 1 x1\nSubject To\n cap: x0 + x1 <= 2\nBounds\n 0 <= x0 <= 3\n 0 <= x1 <= 2\nGeneral\n x0\n x1\nEnd'};
    const res=tightenReducedCostUnits(highs,p,19);
    assert.equal(res.infeasible,false);
    assert.equal(res.fixed,1);
    const sol=highs.solve(res.problem.lp);
    assert.equal(sol.Status,'Optimal');
    assert.equal(sol.ObjectiveValue,20);
    assert.equal(sol.Columns.x1.Primal,0);
});

test('a feasible zero/capacity witness skips only probes that cannot tighten a bound',()=>{
    let runs=0;
    const measured={constants:highs.constants,createModel:source=>{
        const model=highs.createModel(source),run=model.run.bind(model);
        model.run=()=>{runs++;return run();};return model;
    }};
    const p={...problem,integer_groups:[['unused',[[1,1]],2],['at capacity',[[0,1]],2]]};
    const cuts=tightenIntegerBounds(measured,p,{values:[2,0],objective:10});
    assert.equal(runs,2,'the known zero minimum and already reached maximum require no LP search');
    assert.ok(cuts.some(c=>c.lower===1));
    for(let a=0;a<=2;a++)for(let b=0;b<=2;b++){
        if(a+b>2.5||5*a+4*b<10*(1-1e-4))continue;
        for(const cut of cuts){
            const value=cut.terms.reduce((s,[key,c])=>s+c*(key==='fast'?a:b),0);
            assert.ok(cut.lower==null?value<=cut.upper:value>=cut.lower);
        }
    }
});


test('a fractional staffing choice cannot earn income unavailable at either whole site',()=>{
    const model={variables:2,lp:[
        'Maximize',' obj: x1','Subject To',' left: x1 - x0 <= 1',' right: x1 + x0 <= 2',
        'Bounds',' 0 <= x0 <= 1',' 0 <= x1 <= 2','General',' x0','End',
    ].join('\n')};
    assert.equal(excludesIncomeFloor(highs,model,1.25),true);
    assert.equal(excludesIncomeFloor(highs,model,1),false);
    assert.equal(excludesIncomeFloor(highs,model,1+1e-9),false);
    const continuous={...model,lp:model.lp.replace('\nGeneral\n x0','')};
    assert.equal(excludesIncomeFloor(highs,continuous,1.25),false);
    // Ignores auxiliary extra# binaries and honors maxProbes.
    assert.equal(excludesIncomeFloor(highs,{...model,variable_keys:['extra#0','sold']},1.25),false);
    assert.equal(excludesIncomeFloor(highs,model,1.25,{maxProbes:0}),false);
});

test('tightenReducedCostUnits adds explicit upper bound when variable had implicit >= 0 bound',()=>{
    const model={variables:2,variable_keys:['units:good#0','units:bad#0'],production_only:true,lp:[
        'Maximize',' obj: + 10 x0 + 1 x1','Subject To',' cap: + 1 x0 + 1 x1 <= 2',
        'Bounds',' 0 <= x0 <= 3','General',' x0',' x1','End',
    ].join('\n')};
    const res=tightenReducedCostUnits(highs,model,19);
    assert.equal(res.infeasible,false);
    assert.equal(res.fixed,1);
    assert.match(res.problem.lp,/\n 0 <= x1 <= 0\b/);
});
