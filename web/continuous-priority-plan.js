// Fast path for the explicit priority list. Global ceilings use all unlocked
// recipes. Candidate models check work conservation on every occupied site.
import {excludesIncomeFloor,tightenReducedCostUnits} from './bound-tightening.js';
import {cachedEconomicBound} from './economic-bound-cache.js';
import {priorityCeiling,requiredSiteCapacity,requiredSiteRows,applyRequiredSites} from './priority-ceilings.js';
import {productionObjective, CURRENCY_RELATIVE_GAP, CURRENCY_GAP_FACTOR} from './priority-search.js';
import {obbtSiteLimits,solveEconomicBound,suggestEconomicScope} from './economic-bound.js';
import {planSearchOptions,polishSolution,runPlanModel,solveWithIncumbent} from './highs-solve.js';
import {refineStaffing, refineClimate} from './staffing-search.js';
import {keepsProduction} from './electric-staffing.js';
import {continuousNeighborhood} from './continuous-neighborhood.js';
import {economicRecipeCounts,economicCountNeighborhood,priceIdleWorkshop} from './economic-recipe-counts.js';
import {switchingWorkshops} from './material-flow-schedule.js';
import {searchProductionSites,fitWorkshopIncome,recipesWithoutInputs} from './production-site-search.js';
import {hasSeasonCropMinimums,reservedSeasonScore} from './season-planning.js';
import {measuredProductionShift} from './measured-production.js';
import {collapseRosterInput,expandRosterPlan} from './roster-collapse.js';

const options = seconds => ({time_limit:seconds,mip_rel_gap:0,mip_abs_gap:0,mip_feasibility_tolerance:1e-9});
const close = (a,b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b)<=1e-8*Math.max(1,Math.abs(a));
const stageKey = (key,stage) => JSON.stringify([key,stage],(_,v)=>typeof v==='number'?Number(v.toPrecision(12)):v);
const sum = (terms,values) => terms.reduce((total,[v,c])=>total+c*values[v],0);
const expression = terms => terms.map(([v,c])=>(c<0?'- ':'+ ')+Math.abs(c)+' x'+v).join(' ');

function align(problem,seed) {
    if (!seed?.keys || seed.keys.length!==seed.values?.length) return;
    if (seed.keys===problem.variable_keys || (seed.keys.length===problem.variable_keys.length
        && seed.keys.every((key,i)=>key===problem.variable_keys[i]))) return seed.values.slice();
    const previous = new Map(seed.keys.map((key,i)=>[key,seed.values[i]]));
    return problem.variable_keys.map(key=>key.startsWith('extra#')?0:previous.get(key)??0);
}

function restrict(problem,names) {
    const off = new Set(problem.recipe_variables.filter(([,name])=>!names.has(name)).map(([v])=>v));
    if(!off.size)return {...problem,continuousRestricted:true};
    const lp = problem.lp.replace(/^ (?:0 <= x(\d+) <= [^\n]+|x(\d+) >= 0)$/gm,
        (line,a,b)=>off.has(Number(a??b))?` 0 <= x${a??b} <= 0`:line);
    return {...problem,lp,continuousRestricted:true};
}

function addRows(problem,rows) {
    return rows.length?{...problem,lp:problem.lp.replace('\nBounds\n','\n'+rows.join('\n')+'\nBounds\n')}:problem;
}

function keepRawIncome(problem,income,minimum) {
    if (!(minimum>0)) return problem;
    const index = new Map(problem.variable_keys.map((key,i)=>[key,i]));
    const terms = income.primary_objective.map(([v,c])=>[index.get(income.variable_keys[v]),c]);
    if (terms.some(([v])=>v===undefined)) return null;
    return addRows(problem,[' retain_currency: '+expression(terms)+' >= '+(minimum-1e-8)]);
}

function siteCounts(problem,values) {
    const groups = new Map();
    for (const [name,terms] of problem.integer_groups??[]) {
        groups.set(name,[...(groups.get(name)??[]),...terms]);
    }
    for (const [v,name] of problem.recipe_variables) if (problem.variable_keys[v].startsWith('continuous_site:')) {
        groups.set(name,[...(groups.get(name)??[]),[v,1]]);
    }
    return Object.fromEntries([...groups].map(([name,terms])=>[name,Math.round(sum(terms,values))]));
}

// A compact catalogue can change material aliases or climate coverage choices.
// Lift the production shift. Recompute sales from its material balances:
// a prior stage can reserve a rounded amount of an output, while the full
// model accounts for every remaining unit. Its priority floors still apply.
const restoreLpCache = new WeakMap();

export async function restoreCatalogue(highs,solveModel,problem,seed,{allowPairRelax=true,fixRates=true}={}) {
    const previous=new Map(seed.keys.map((key,v)=>[key,seed.values[v]]));
    const fixedEntries=[];
    const fixedKeyPattern=fixRates?/^(rate:|units:|continuous_site:|pace#|material_pace#)/:/^(units:|continuous_site:)/;
    for(let v=0;v<problem.variables;v++){
        const key=problem.variable_keys[v];
        if(!fixedKeyPattern.test(key))continue;
        const value=previous.get(key)??0;
        if(!Number.isFinite(value))return null;
        fixedEntries.push([v,Math.max(0,value)]);
    }
    const warm=align(problem,seed);
    if(highs?.createModel && problem.lp && problem.variables>=64){
        const fixedMap=new Map(fixedEntries);
        let cached=restoreLpCache.get(problem);
        if(cached && cached.lp!==problem.lp)cached=null;
        const cm=cached ? highs.createModel(cached.lpData) : highs.createModel({format:'lp',data:problem.lp});
        const statuses=highs.constants.modelStatus;
        try{
            const lpData=cached ? cached.lpData : cm.getLp();
            const numCols=lpData.numCols;
            const idx=cached ? cached.idx : Array.from({length:numCols},(_,i)=>Number(cm.getColName(i).slice(1)));
            if(idx.some(v=>!Number.isInteger(v)||v<0||v>=problem.variables))return null;
            if(!cached)restoreLpCache.set(problem,{lp:problem.lp,lpData,idx});
            const origIntegrality=lpData.integrality;
            const origLower=lpData.colLower;
            const origUpper=lpData.colUpper;
            const coverCols=[], relaxPairCols=[], freeIntCols=[], allIntCols=[];
            const boundCols=[], boundLo=[], boundHi=[];
            for(let i=0;i<numCols;i++){
                const v=idx[i], key=problem.variable_keys[v];
                if(origIntegrality[i]===1)allIntCols.push(i);
                if(fixedMap.has(v)){
                    let target=fixedMap.get(v);
                    if(origIntegrality[i]===1){
                        const rounded=Math.round(target);
                        if(Math.abs(target-rounded)>1e-4)return null;
                        target=rounded;
                    }
                    if(target<origLower[i]-1e-7 || target>origUpper[i]+1e-7)return null;
                    const clamped=Math.min(origUpper[i],Math.max(origLower[i],target));
                    boundCols.push(i); boundLo.push(clamped); boundHi.push(clamped);
                    continue;
                }
                if(origIntegrality[i]===1)freeIntCols.push(i);
                if(/^(environment|pair):/.test(key) && previous.has(key)){
                    const target=Math.round(warm[v]??0);
                    if(target>=origLower[i]-1e-7 && target<=origUpper[i]+1e-7){
                        coverCols.push([i,Math.min(origUpper[i],Math.max(origLower[i],target))]);
                    }
                }else if(key.startsWith('pair_relax:')){
                    relaxPairCols.push(i);
                    if(!allowPairRelax){ boundCols.push(i); boundLo.push(0); boundHi.push(0); }
                }
            }
            if(boundCols.length){
                cm.changeColsBounds({kind:'set',indices:boundCols},boundLo,boundHi);
            }
            // Cheap LP feasibility pre-check on the most relaxed attempt: if the
            // continuous relaxation is already infeasible, no MIP attempt can succeed.
            if(allIntCols.length){
                cm.changeColsIntegrality({kind:'set',indices:allIntCols},allIntCols.map(()=>0));
            }
            cm.options.set({primal_feasibility_tolerance:1e-7,dual_feasibility_tolerance:1e-7,presolve:'on'});
            cm.run();
            if(cm.getModelStatus()===statuses.infeasible){
                cm.clearSolver();
                cm.options.set({presolve:'off'});
                cm.run();
                if(cm.getModelStatus()===statuses.infeasible)return null;
            }
            // If the relaxed LP solution is already integral and uses no pair_relax,
            // polish at 1e-9 in place and return immediately without running a MIP.
            if(cm.getModelStatus()===statuses.optimal){
                const lpSol=cm.getSolution()?.colValue;
                const relaxedObj=cm.getObjectiveValue();
                if(lpSol && allIntCols.every(i=>Number.isFinite(lpSol[i]) && Math.abs(lpSol[i]-Math.round(lpSol[i]))<=1e-7)
                    && relaxPairCols.every(i=>Math.abs(lpSol[i]??0)<=1e-7)){
                    const savedLo=allIntCols.map(i=>origLower[i]), savedHi=allIntCols.map(i=>origUpper[i]);
                    for(const i of allIntCols){
                        const r=Math.round(lpSol[i]);
                        cm.changeColBounds(i,r,r);
                    }
                    cm.clearSolver();
                    cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'on'});
                    cm.run();
                    if(cm.getModelStatus()!==statuses.optimal){
                        cm.clearSolver();
                        cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'off'});
                        cm.run();
                    }
                    if(cm.getModelStatus()===statuses.optimal){
                        const refit=cm.getSolution().colValue;
                        const values=Array(problem.variables).fill(0);
                        for(let i=0;i<numCols;i++)values[idx[i]]=refit[i];
                        const objective=problem.primary_objective?.length
                            ? sum(problem.primary_objective,values)
                            : cm.getObjectiveValue();
                        return {values,objective,proven:true,upper:objective,polished:true};
                    }
                    for(let k=0;k<allIntCols.length;k++){
                        const i=allIntCols[k];
                        if(fixedMap.has(idx[i]))continue;
                        cm.changeColBounds(i,savedLo[k],savedHi[k]);
                    }
                }
                if(lpSol && fixRates && warm && freeIntCols.length){
                    let relaxedPrimary=relaxedObj;
                    if(problem.primary_objective?.length){
                        const lpVals=Array(problem.variables).fill(0);
                        for(let i=0;i<numCols;i++)lpVals[idx[i]]=lpSol[i];
                        relaxedPrimary=sum(problem.primary_objective,lpVals);
                    }
                    const warmTargets=[];
                    let validWarm=true;
                    for(const i of freeIntCols){
                        const v=idx[i];
                        let r;
                        if(problem.variable_keys[v].startsWith('pair_relax:')){
                            r=0;
                        }else{
                            const val=warm[v]??0;
                            if(!Number.isFinite(val) || Math.abs(val-Math.round(val))>1e-6){validWarm=false;break;}
                            r=Math.round(val);
                        }
                        if(r<origLower[i]-1e-7 || r>origUpper[i]+1e-7){validWarm=false;break;}
                        warmTargets.push(Math.min(origUpper[i],Math.max(origLower[i],r)));
                    }
                    if(validWarm){
                        const prevLo=freeIntCols.map(i=>!allowPairRelax && problem.variable_keys[idx[i]].startsWith('pair_relax:') ? 0 : origLower[i]);
                        const prevHi=freeIntCols.map(i=>!allowPairRelax && problem.variable_keys[idx[i]].startsWith('pair_relax:') ? 0 : origUpper[i]);
                        cm.changeColsBounds({kind:'set',indices:freeIntCols},warmTargets,warmTargets);
                        cm.clearSolver();
                        cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'on'});
                        cm.run();
                        if(cm.getModelStatus()!==statuses.optimal){
                            cm.clearSolver();
                            cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'off'});
                            cm.run();
                        }
                        if(cm.getModelStatus()===statuses.optimal){
                            const refit=cm.getSolution().colValue;
                            const values=Array(problem.variables).fill(0);
                            for(let i=0;i<numCols;i++)values[idx[i]]=refit[i];
                            const objective=problem.primary_objective?.length
                                ? sum(problem.primary_objective,values)
                                : cm.getObjectiveValue();
                            if(Number.isFinite(objective) && objective>=relaxedPrimary-1e-7*Math.max(1,Math.abs(relaxedPrimary))){
                                return {values,objective,proven:true,upper:Math.max(objective,relaxedPrimary),polished:true};
                            }
                        }
                        cm.changeColsBounds({kind:'set',indices:freeIntCols},prevLo,prevHi);
                    }
                }
            }
            if(allIntCols.length){
                cm.changeColsIntegrality({kind:'set',indices:allIntCols},allIntCols.map(()=>1));
            }
            const opts=planSearchOptions(options(1));
            const attempts=[];
            if(coverCols.length || relaxPairCols.length)attempts.push({useCover:true,useNoRelax:true});
            if(coverCols.length)attempts.push({useCover:false,useNoRelax:true});
            if(allowPairRelax && relaxPairCols.length)attempts.push({useCover:false,useNoRelax:false});
            if(!attempts.length)attempts.push({useCover:false,useNoRelax:!allowPairRelax});
            const setWarmStart=(useNoRelax)=>{
                if(!warm)return;
                let hasExtra=false, allExtraZero=true;
                for(let v=0;v<problem.variables;v++){
                    if(!problem.variable_keys[v]?.startsWith('extra#'))continue;
                    hasExtra=true;
                    if(Math.abs(warm[v]??0)>1e-12){allExtraZero=false;break;}
                }
                try{
                    if(hasExtra && allExtraZero){
                        const warmSparse={indices:[],values:[]};
                        for(const i of freeIntCols){
                            const v=idx[i], key=problem.variable_keys[v], val=warm[v];
                            if(key.startsWith('extra#') || (useNoRelax && key.startsWith('pair_relax:')))continue;
                            if(Number.isFinite(val) && Math.abs(val-Math.round(val))<1e-6){
                                const r=Math.round(val);
                                if(r>=origLower[i]-1e-7 && r<=origUpper[i]+1e-7){
                                    warmSparse.indices.push(i);warmSparse.values.push(r);
                                }
                            }
                        }
                        if(warmSparse.indices.length)cm.setSolution(warmSparse);
                    }else{
                        const colValue=idx.map((v,i)=>useNoRelax && problem.variable_keys[v]?.startsWith('pair_relax:') ? 0 : (warm[v]??0));
                        if(colValue.every(Number.isFinite))cm.setSolution({colValue});
                    }
                }catch{}
            };
            const tryAttempt=({useCover,useNoRelax},presolveOff=false)=>{
                for(const [i,val] of coverCols){
                    cm.changeColBounds(i,useCover?val:origLower[i],useCover?val:origUpper[i]);
                }
                for(const i of relaxPairCols){
                    cm.changeColBounds(i,useNoRelax?0:origLower[i],useNoRelax?0:origUpper[i]);
                }
                cm.clearSolver();
                cm.zeroAllClocks();
                cm.options.set({
                    mip_max_nodes:opts.mip_max_nodes,mip_rel_gap:0,mip_abs_gap:0,
                    mip_feasibility_tolerance:1e-9,primal_feasibility_tolerance:1e-9,
                    presolve:presolveOff?'off':'on',
                });
                setWarmStart(useNoRelax);
                const iters=presolveOff ? (opts.incumbentIterations ?? 6000) : opts.incumbentIterations;
                runPlanModel(cm,highs,presolveOff?iters:undefined,undefined,presolveOff?undefined:iters);
                const st=cm.getModelStatus();
                const feasible=cm.info.get('primal_solution_status')===highs.constants.solutionStatus.feasible;
                if(!feasible || (st!==statuses.optimal && st!==statuses.timeLimit && st!==statuses.iterationLimit
                    && st!==statuses.solutionLimit && st!==statuses.interrupted))return null;
                const native=cm.getSolution().colValue.slice();
                const proven=st===statuses.optimal;
                const dual=proven ? cm.getObjectiveValue() : cm.info.get('mip_dual_bound');
                // In-place LP polish with all original integer columns fixed to their
                // rounded MIP values: avoids re-parsing the full LP string.
                let polished=false;
                if(allIntCols.every(i=>Number.isFinite(native[i]) && Math.abs(native[i]-Math.round(native[i]))<=1e-7)){
                    const savedLo=allIntCols.map(i=>origLower[i]), savedHi=allIntCols.map(i=>origUpper[i]);
                    for(const i of allIntCols){
                        const r=Math.round(native[i]);
                        cm.changeColBounds(i,r,r);
                    }
                    if(allIntCols.length)cm.changeColsIntegrality({kind:'set',indices:allIntCols},allIntCols.map(()=>0));
                    cm.clearSolver();
                    cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:presolveOff?'off':'on'});
                    cm.run();
                    if(cm.getModelStatus()!==statuses.optimal && !presolveOff){
                        cm.clearSolver();
                        cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'off'});
                        cm.run();
                    }
                    if(cm.getModelStatus()===statuses.optimal){
                        const refit=cm.getSolution().colValue;
                        for(let i=0;i<numCols;i++)native[i]=refit[i];
                        polished=true;
                    }
                    if(allIntCols.length)cm.changeColsIntegrality({kind:'set',indices:allIntCols},allIntCols.map(()=>1));
                    for(let k=0;k<allIntCols.length;k++){
                        const i=allIntCols[k];
                        if(fixedMap.has(idx[i]))continue;
                        cm.changeColBounds(i,savedLo[k],savedHi[k]);
                    }
                }
                const values=Array(problem.variables).fill(0);
                for(let i=0;i<numCols;i++)values[idx[i]]=native[i];
                const objective=problem.primary_objective?.length
                    ? sum(problem.primary_objective,values)
                    : cm.getObjectiveValue();
                return {values,objective,proven,upper:dual,polished};
            };
            for(const attempt of attempts){
                const res=tryAttempt(attempt,false);
                if(res)return res;
            }
            const lastAttempt=attempts[attempts.length-1];
            return tryAttempt(lastAttempt,true);
        }finally{
            cm.dispose();
        }
    }
    const rows=[];
    for(const [v,rawVal] of fixedEntries){
        let val=rawVal;
        if(/^(units:|continuous_site:)/.test(problem.variable_keys[v])){
            const rounded=Math.round(val);
            if(Math.abs(val-rounded)>1e-4)return null;
            val=rounded;
        }
        rows.push(` actual_shift_${v}: x${v} = ${val}`);
    }
    const fixed=addRows(problem,rows);
    // Try the physical coverage from this candidate first. A different
    // catalogue or dispatch may require other coverage, so retry freely.
    const cover=problem.variable_keys.flatMap((key,v)=>
        /^(environment|pair):/.test(key) && previous.has(key)
            ? [` shift_cover_${v}: x${v} = ${Math.round(warm[v])}`] : []);
    const noRelaxPair=problem.variable_keys.flatMap((key,v)=>
        key.startsWith('pair_relax:') ? [` no_relax_pair_${v}: x${v} = 0`] : []);
    let result, extra=[];
    if(cover.length || noRelaxPair.length){
        extra=[...cover,...noRelaxPair];
        result=await solveModel(addRows(fixed,extra),options(1),undefined,warm);
    }
    if(!result?.values && cover.length && noRelaxPair.length){
        extra=noRelaxPair;
        result=await solveModel(addRows(fixed,extra),options(1),undefined,warm);
    }
    if(!result?.values && allowPairRelax){
        extra=[];
        result=await solveModel(fixed,options(1),undefined,warm);
    }
    if(!result?.values)return null;
    return polishSolution(highs,fixed,result,extra);
}

function fixPhysical(problem,warm,recipeSitesOnly=false) {
    if (!warm) return problem;
    const general=problem.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/);
    const rows=[];
    for (const match of (general?.[1]??'').matchAll(/\bx(\d+)\b/g)) {
        const v=Number(match[1]);
        const key=problem.variable_keys[v];
        if (recipeSitesOnly?!/^(?:units|continuous_site):/.test(key):key.startsWith('extra#'))continue;
        rows.push(` site_fix_${v}: x${v} = ${Math.round(warm[v])}`);
    }
    return addRows(problem,rows);
}

async function tryPriorityPlanOnce(pkg,input,options={},meta,prefixCache) {
    const paceProof=prefixCache?.attainable!=null
        ? {attainable:prefixCache.attainable}
        : (prefixCache?.refined ? {...prefixCache.refined} : {});
    const plan=await searchPriorityPlan(pkg,input,options,paceProof,meta);
    if(plan)return plan;
    const refined=paceProof.refinePrefix?.();
    if(refined){
        if(prefixCache)prefixCache.refined=refined;
        return searchPriorityPlan(pkg,input,options,refined,meta);
    }
    const attainable=paceProof.attainable??paceProof.refine?.();
    if(attainable!=null && prefixCache)prefixCache.attainable=attainable;
    return attainable==null ? null : searchPriorityPlan(pkg,input,options,{attainable},meta);
}

export async function tryPriorityPlan(pkg,input,options={}) {
    const {input:collapsedInput,initialWitness:collapsedWitness,map:rosterMap}=collapseRosterInput(input,options.initialWitness);
    const expand=p=>p && rosterMap ? expandRosterPlan(p,rosterMap) : p;
    const baseOpts=rosterMap ? {...options,initialWitness:collapsedWitness} : options;
    const compactInput=collapsedInput.compact_dispatch ? collapsedInput : {...collapsedInput,compact_dispatch:true};
    let fastIncumbent=null;
    const prefixCache={};
    const hasSeasonCrops=Object.values(compactInput.season_crop_minimums||{}).some(c=>c>0);
    const allowRelaxEnv=!compactInput.roster && !hasSeasonCrops && compactInput.relax_env_coverage!==false;
    if(!compactInput.relax_pair_coverage && (compactInput.roster || compactInput.level_up || compactInput.level_up_preview || !hasSeasonCrops)) {
        const meta={usedPairRelax:false,pairRelaxFailed:false};
        const fast=await tryPriorityPlanOnce(pkg,{...compactInput,relax_pair_coverage:true,
            ...(allowRelaxEnv ? {relax_env_coverage:true} : {})},
            {...baseOpts,onIncumbent:options.onIncumbent ? p=>{fastIncumbent=p;} : undefined},meta,prefixCache);
        if(fast)return expand(fast);
        // Relaxed pair coverage is a strict relaxation of exact pair coverage.
        // If no solve ever used a relaxed pair variable (pair_relax = 0),
        // retrying with 400+ exact pair variables cannot succeed or tighten bounds.
        if(!meta.usedPairRelax){
            if(fastIncumbent)options.onIncumbent?.(expand(fastIncumbent));
            return null;
        }
    }
    let exactIncumbent=null;
    const exactPairInput=allowRelaxEnv ? {...compactInput,relax_env_coverage:true} : compactInput;
    const exact=await tryPriorityPlanOnce(pkg,exactPairInput,
        {...baseOpts,onIncumbent:options.onIncumbent ? p=>{exactIncumbent=p;options.onIncumbent(expand(p));} : undefined},undefined,prefixCache);
    if(!exact && !exactIncumbent && fastIncumbent)options.onIncumbent?.(expand(fastIncumbent));
    return expand(exact);
}

async function searchPriorityPlan(pkg,input,{highs,solveModel,step=()=>{},first=()=>{},initialWitness,
    evaluateBound,evaluateCounts,evaluateSolve,parallelWorkers=0,onIncumbent,onPrefixReady=null,workshopProof,skipStaffingRefine=false,skipCoinProof=false},paceProof,meta) {
    const currency=input.currency||'coins', priorities=[...(input.priorities??[])];
    if(!priorities.includes(currency))priorities.push(currency);
    const pos=priorities.indexOf(currency);
    // A generated team's currency-only switch trial uses the same income
    // bound and full-catalogue audit as ordinary production. The caller then
    // verifies the daily schedule before comparing it with the fixed plan.
    const compactSwitch=!input.roster && priorities.length===1 && priorities[0]===currency;
    // A measured roster can also price the material-first switch proposal.
    // The caller compares the checked plan only after constructing its actual
    // schedule. A missing certificate falls back to the ordinary search.
    const measuredSwitch=input.roster && priorities[0]==='level_up' && Object.keys(input.roster.dispatch??{}).length>0;
    if (!input.always_running || input.level_up_strategy || input.prioritize_byproducts
        || (input.recipe_switching_relaxation && !compactSwitch && !measuredSwitch) || input.level_up || !highs || !solveModel) return null;
    const witnessSeed=initialWitness?.seed??initialWitness?.comparison_seed;
    const oldGoals=initialWitness?.goals??initialWitness?.comparison_goals;
    const oldScores=initialWitness?.scores??initialWitness?.comparison_scores;
    const witnessNames=initialWitness?.recipes??initialWitness?.continuous_checked_recipes??[];
    let activeInput=input;
    let payloadFor=(scope,restricted=false,counts)=>JSON.stringify({...activeInput,always_running_recipes:[...scope],
        recipe_site_limits:counts && Object.fromEntries(counts),
        restrict_to_checked_recipes:restricted});
    let relaxed=payloadFor([]);
    const notePairRelax=(keys,values)=>{
        if(!meta || !input.relax_pair_coverage || meta.usedPairRelax || !keys || !values)return;
        for(let i=0;i<keys.length;i++){
            if(keys[i].startsWith('pair_relax:') && values[i]>1e-6){meta.usedPairRelax=true;return;}
        }
    };
    const checkModelPairRelax=problem=>input.relax_pair_coverage && meta ? (model,isCsr=false)=>{
        if(!model || meta.usedPairRelax)return;
        const sol=model.getSolution()?.colValue;
        if(!sol)return;
        for(let i=0;i<sol.length;i++){
            if(sol[i]<=1e-6)continue;
            let v=i;
            if(!isCsr){
                const name=model.getColName(i);
                v=name.charCodeAt(0)===120?Number(name.slice(1)):i;
            }
            if(problem.variable_keys[v]?.startsWith('pair_relax:')){meta.usedPairRelax=true;return;}
        }
    } : undefined;
    const priority=(payload,stage,key)=>key==='crop_variety'?JSON.parse(pkg.exact_crop_variety_problem(payload))
        :productionObjective(JSON.parse(pkg.exact_priority_problem(payload,JSON.stringify(stage),key)));
    const exact=(payload,stage)=>JSON.parse(pkg.exact_problem(payload,JSON.stringify(stage)));
    const stage={floors:[]}, bounds=[], early=[];
    const dispatched=Object.keys(input.roster?.dispatch??{}).length>0;
    let integerPace=false;
    const prefix=[...(input.crop_variety||input.season?['crop_variety']:[]),...priorities.slice(0,pos)];
    const solveExactPrefixMip=(measured,warm,useCuts=false)=>{
        const cuts=useCuts ? requiredSiteRows(measured,null,true) : [];
        const baseProb=cuts.length ? addRows(measured,cuts) : measured;
        const lp=baseProb.lp;
        const relGap=input.roster?1e-4:0;
        const mipTol=input.roster?1e-7:1e-9;
        const maxNodes=input.roster?256:2048;
        const maxIters=input.roster?120000:480000;
        let status, value, colValues=null;
        if(warm && highs?.createModel){
            const cm=highs.createModel({format:'lp',data:lp});
            const statuses=highs.constants.modelStatus;
            try{
                const lpData=cm.getLp();
                const numCols=lpData.numCols;
                const idx=Array.from({length:numCols},(_,i)=>Number(cm.getColName(i).slice(1)));
                const sparse={indices:[],values:[]};
                for(let i=0;i<numCols;i++){
                    const v=idx[i], val=warm[v];
                    if(lpData.integrality[i]===1 && !measured.variable_keys[v]?.startsWith('extra#')
                        && Number.isFinite(val) && Math.abs(val-Math.round(val))<1e-6){
                        const r=Math.round(val);
                        if(r>=lpData.colLower[i]-1e-7 && r<=lpData.colUpper[i]+1e-7){
                            sparse.indices.push(i);sparse.values.push(r);
                        }
                    }
                }
                const warmOpts={mip_rel_gap:relGap,mip_abs_gap:0,mip_feasibility_tolerance:mipTol,mip_max_nodes:maxNodes,mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25};
                cm.options.set(warmOpts);
                if(sparse.indices.length)try{cm.setSolution(sparse);}catch{}
                runPlanModel(cm,highs,maxIters);
                if(cm.getModelStatus()===statuses.infeasible){
                    cm.clearSolver();
                    cm.options.set({presolve:'off',...warmOpts});
                    runPlanModel(cm,highs,maxIters);
                }
                if(cm.getModelStatus()===statuses.optimal){
                    status='Optimal';
                    value=cm.getObjectiveValue();
                    if(input.relax_pair_coverage && meta && !meta.usedPairRelax){
                        const sol=cm.getSolution().colValue;
                        colValues=idx.map((v,i)=>[v,sol[i]]);
                    }
                }
            }finally{cm.dispose();}
        }else{
            const prefixOpts={mip_rel_gap:relGap,mip_abs_gap:0,mip_feasibility_tolerance:mipTol,mip_max_nodes:maxNodes,mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25};
            let solveLp=lp;
            let warmCols=null;
            if(input.roster && highs?.createModel && baseProb.production_only && baseProb.variables>=200){
                const erc=economicRecipeCounts(highs,baseProb,{input,maxNodes:64,mipRelGap:relGap});
                if(erc?.size){
                    const local=economicCountNeighborhood(highs,baseProb,erc,0,{upperOnly:true});
                    if(local){
                        const locOpts={mip_max_nodes:64,mip_rel_gap:relGap,mip_abs_gap:0,mip_feasibility_tolerance:mipTol,mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25};
                        let locSol=highs.solve(local.lp,locOpts);
                        if(locSol.Status==='Infeasible')locSol=highs.solve(local.lp,{presolve:'off',...locOpts});
                        if(locSol.Columns && Number.isFinite(locSol.ObjectiveValue)
                            && ['Optimal','Gap target reached','Search limit reached','Time limit reached'].includes(locSol.Status)){
                            const locVals=measured.variable_keys.map((_,v)=>locSol.Columns['x'+v]?.Primal??0);
                            if(Number.isFinite(erc.upper) && locSol.ObjectiveValue>=erc.upper/(1+relGap)-1e-7*Math.max(1,Math.abs(locSol.ObjectiveValue))){
                                if(input.relax_pair_coverage && meta && !meta.usedPairRelax
                                    && locVals.some((val,v)=>measured.variable_keys[v]?.startsWith('pair_relax:') && val>1e-6)){
                                    meta.usedPairRelax=true;
                                }
                                return {status:'Optimal',value:locSol.ObjectiveValue};
                            }
                            if(locSol.ObjectiveValue>0){
                                const rc=tightenReducedCostUnits(highs,baseProb,locSol.ObjectiveValue);
                                if(!rc.infeasible && rc.fixed>0)solveLp=rc.problem.lp;
                            }
                            warmCols=locVals;
                        }
                    }
                }
            }
            if(warmCols && highs?.createModel){
                const cm=highs.createModel({format:'lp',data:solveLp});
                const statuses=highs.constants.modelStatus;
                try{
                    const {numCols}=cm.getDimensions();
                    const aligned=Array.from({length:numCols},(_,i)=>warmCols[Number(cm.getColName(i).slice(1))]);
                    cm.options.set(prefixOpts);
                    if(aligned.every(Number.isFinite))try{cm.setSolution({colValue:aligned});}catch{}
                    runPlanModel(cm,highs,maxIters);
                    if(cm.getModelStatus()===statuses.infeasible){
                        cm.clearSolver();
                        cm.options.set({presolve:'off',...prefixOpts});
                        runPlanModel(cm,highs,maxIters);
                    }
                    if(cm.getModelStatus()===statuses.optimal){
                        status='Optimal';
                        value=cm.getObjectiveValue();
                        if(input.relax_pair_coverage && meta && !meta.usedPairRelax){
                            const sol=cm.getSolution().colValue;
                            colValues=Array.from({length:numCols},(_,i)=>[Number(cm.getColName(i).slice(1)),sol[i]]);
                        }
                    }
                }finally{cm.dispose();}
            }else{
                let solution=highs.solve(solveLp,prefixOpts);
                if(solution.Status==='Infeasible')
                    solution=highs.solve(solveLp,{presolve:'off',...prefixOpts});
                status=solution.Status;
                value=solution.ObjectiveValue;
                if(solution.Columns && input.relax_pair_coverage && meta && !meta.usedPairRelax){
                    colValues=measured.variable_keys.map((_,v)=>[v,solution.Columns['x'+v]?.Primal??0]);
                }
            }
        }
        if(colValues && input.relax_pair_coverage && meta && !meta.usedPairRelax){
            if(colValues.some(([v,val])=>measured.variable_keys[v]?.startsWith('pair_relax:') && val>1e-6))
                meta.usedPairRelax=true;
        }
        return {status,value};
    };
    const refinedByKey=paceProof.attainableByKey;
    const prefixLpCeilings=new Map();
    const useWitnessPrefix=Boolean(dispatched && witnessSeed && witnessNames.length);
    const oldFloorsMap=new Map(oldGoals?.floors??[]);
    for(const key of prefix){
        let p,upper=key==='crop_variety'?reservedSeasonScore(pkg,input):null;
        if(upper==null){
            p=priority(relaxed,stage,key);
            if(!p.lp && key==='level_up')continue;
            if(!p.lp)return null;
            if(refinedByKey?.has(key)){
                upper=refinedByKey.get(key);
            }else if(key==='level_up' && paceProof.attainable!=null){
                upper=paceProof.attainable;
            }else{
                upper=priorityCeiling(highs,p,key,checkModelPairRelax(p));
            }
            if(Number.isFinite(upper))prefixLpCeilings.set(key,upper);
        }
        if(!Number.isFinite(upper))return null;
        if(key==='level_up' && upper>0) {
            // Whole posts, workshops, generators, or walking can make the
            // fractional upgrade pace impossible with integer sites. Enforcing
            // a subset of operating rules still leaves every recipe available,
            // so its optimum bounds the fully checked plan.
            const before=structuredClone(stage), ceiling=upper;
            const useWitness=useWitnessPrefix;
            const refine=()=>{
                const measured=useWitness ? priority(payloadFor(witnessNames),before,key) : (p.lp ? p : priority(relaxed,before,key));
                if(!measured?.production_only)return null;
                let warm=null;
                if(useWitness){
                    warm=align(measured,witnessSeed);
                    const refit=warm && polishSolution(highs,measured,{values:warm});
                    if(refit?.polished && close(refit.objective,ceiling))return null;
                }
                const {status,value}=solveExactPrefixMip(measured,warm,true);
                return status==='Optimal' && value>0 && value<ceiling && !close(value,ceiling) ? value : null;
            };
            let attainable=refinedByKey?.has(key) ? refinedByKey.get(key) : paceProof.attainable;
            if(attainable==null){
                // A full income shift at the relaxation ceiling also proves its
                // upgrade pace. Defer the MIP pace solve when the ceiling may
                // already be attainable, and only run it if that search fails.
                if(!useWitness || (oldGoals?.pace>=ceiling-1e-9 && priorities[0]==='level_up')) paceProof.refine=refine;
                else attainable=refine();
            }
            if(attainable!=null){upper=attainable;integerPace=true;}
        } else if(key!=='crop_variety' && !refinedByKey?.has(key) && upper>0
            && useWitnessPrefix && oldFloorsMap.has(key)) {
            // When the provisional shift already achieved a strictly lower
            // integer priority rate than the LP relaxation (e.g. Aniipod Maker),
            // or measured walking reduces the prior integer shift below the LP
            // ceiling, prove the attainable integer ceiling up front instead of
            // failing Pass 1 and restarting.
            const pFull=p.lp ? p : priority(relaxed,stage,key);
            const warm=align(pFull,witnessSeed);
            const refit=oldFloorsMap.get(key)>=upper-1e-9 && warm ? polishSolution(highs,pFull,{values:warm}) : null;
            if(!(refit?.polished && close(refit.objective,upper))){
                const {status,value}=solveExactPrefixMip(pFull,warm,false);
                if(status==='Optimal' && value>=0 && value<upper && !close(value,upper))upper=value;
            }
        }
        const before=structuredClone(stage);
        early.push({key,before,upper,terms:(key==='crop_variety'?[]:p.primary_objective??[]).map(([v,c])=>[p.variable_keys[v],c])});
        bounds.push([stageKey(key,stage),upper]);
        if(key==='crop_variety')stage.crop_variety=upper;
        else if(key==='level_up'){if(upper>1e-9)stage.pace=upper;}
        else stage.floors.push([key,upper]);
    }
    // If Pass 1 fails because any non-crop prefix priority's LP relaxation
    // ceiling was integer-infeasible (e.g. aniipods or Wood Blocks before coins),
    // refine prefix ceilings lexicographically with exact MIP solves and retry.
    const nonCropPrefix=prefix.filter(k=>k!=='crop_variety');
    if(!refinedByKey && nonCropPrefix.some(k=>k!=='level_up')){
        paceProof.refinePrefix=()=>{
            const nextStage={floors:[]};
            if(stage.crop_variety!=null)nextStage.crop_variety=stage.crop_variety;
            const map=new Map();
            let tightened=false;
            for(const key of nonCropPrefix){
                const useWitness=useWitnessPrefix && key==='level_up';
                const measured=useWitness ? priority(payloadFor(witnessNames),nextStage,key) : priority(relaxed,nextStage,key);
                if(!measured?.lp && key==='level_up')continue;
                if(!measured?.production_only)return null;
                const lpCeil=(key===nonCropPrefix[0] && !useWitness && prefixLpCeilings.has(key))
                    ? prefixLpCeilings.get(key)
                    : priorityCeiling(highs,measured,key,checkModelPairRelax(measured));
                if(!Number.isFinite(lpCeil))return null;
                let bestVal=lpCeil;
                if(lpCeil>0){
                    const warm=useWitnessPrefix ? align(measured,witnessSeed) : null;
                    const refit=warm && polishSolution(highs,measured,{values:warm});
                    if(!(refit?.polished && close(refit.objective,lpCeil))){
                        const {status,value}=solveExactPrefixMip(measured,warm,key==='level_up');
                        if(status==='Optimal' && Number.isFinite(value) && value>=0 && value<lpCeil && !close(value,lpCeil)){
                            bestVal=value;
                            tightened=true;
                        }
                    }
                }
                const prev=prefixLpCeilings.get(key);
                if(prev!=null && bestVal<prev && !close(bestVal,prev))tightened=true;
                map.set(key,bestVal);
                if(key==='level_up'){if(bestVal>1e-9)nextStage.pace=bestVal;}
                else nextStage.floors.push([key,bestVal]);
            }
            if(!tightened)return null;
            return {attainableByKey:map,attainable:map.get('level_up')};
        };
    }
    // With no upgrade-material pace, many ore/wood and electric assignments
    // have the same provisional income. Explore more of those cheap branches
    // before the map fixes the dispatch shares for the second solve.
    if (input.roster && !stage.pace && !witnessSeed) {
        const solveIncomeShift = solveModel;
        solveModel = (model,settings,message,seed) => {
            const effort = settings?.time_limit ?? 2;
            return solveIncomeShift(model,{mip_max_nodes:Math.ceil(128*effort),mipIterations:4000*effort,...settings},message,seed);
        };
    }
    const currencyStage=structuredClone(stage), raw=priority(relaxed,stage,currency);
    if(!raw.production_only || !raw.recipe_variables?.length)return null;
    onPrefixReady?.(currencyStage.floors);
    // The first roster layout needs both the whole-site proposal and the
    // income ceiling. The proposal depends only on this same completed model.
    const generatedSitesEarly = !input.roster && !witnessSeed;
    const priceSitesFirst=input.roster && stage.pace && !witnessSeed && !dispatched;
    const countOptions=skipCoinProof ? {input,timeLimit:2,mipHeuristicRunFeasibilityJump:false,mipMaxStartNodes:25} : {input,timeLimit:2};
    const eagerCounts=priceSitesFirst || (generatedSitesEarly && !(workshopProof && compactSwitch && !input.season));
    let countJob=eagerCounts && evaluateCounts ? evaluateCounts(raw,countOptions) : null;
    // For generated teams (Best Aniimo), pre-launch searchProductionSites Round 0
    // on Worker 1 while priorityCeiling + economicRecipeCounts + neighborhood run.
    let siteRound0Job=null;
    if(generatedSitesEarly && evaluateBound && evaluateSolve && highs?.createModel
        && !(workshopProof && compactSwitch && !input.season)){
        const s0=recipesWithoutInputs(raw);
        if(s0?.length){
            const s0Model=priority(JSON.stringify({...input,always_running_recipes:s0,
                restrict_to_checked_recipes:false,relax_min_reasons:true}),currencyStage,currency);
            if(s0Model?.lp){
                const s0Ctrl=new AbortController();
                siteRound0Job={scope:s0,model:s0Model,ctrl:s0Ctrl,
                    promise:evaluateBound(s0Model,{scope:s0,timeLimit:30,signal:s0Ctrl.signal})};
            }
        }
    }
    const lpCeiling=skipCoinProof ? Infinity : priorityCeiling(highs,raw,currency,checkModelPairRelax(raw));
    const ceilings=Number.isFinite(lpCeiling)?[lpCeiling]:[];
    let upper=Number.isFinite(lpCeiling)?lpCeiling:Infinity;
    const priorSales=new Set(early.flatMap(({terms})=>terms.filter(([key,c])=>c>0&&key.startsWith('sold:'))
        .map(([key])=>key.slice(5).replace(/#\d+$/,''))));
    // Reserved crops and earlier sales already impose demand. Include their
    // continuous-operation rules in the first roster proposal so that the
    // planting pattern and processor counts reflect that demand together.
    // At a fixed upgrade pace both upgrade chains also reserve worker time.
    // Start with the joint relaxation to let their staffed and electric sites
    // trade places before measuring routes. On the measured map these prior
    // demands can immediately tighten the income bound.
    let scope=input.roster && (!stage.pace || witnessSeed)
        ? [...new Set([...Object.keys(input.season_crop_minimums??{}),...priorSales])] : [];
    let best;
    const contenders=[];
    const remember=(keys,values,objective)=>{
        if(!Number.isFinite(objective)||objective<0||(!early.length&&objective<=0))return;
        notePairRelax(keys,values);
        const candidate={keys,values,objective};
        contenders.push(candidate);
        if(!best||objective>best.objective+1e-9)best=candidate;
    };
    const names=new Set(witnessNames);
    const active=(p,values)=>p.recipe_variables.filter(([v])=>values[v]>1e-9).map(([,name])=>name);
    const addActive=(p,seed)=>{
        if(!seed)return;
        const values=align(p,seed);
        if(values)for(const n of active(p,values))names.add(n);
    };
    addActive(raw,witnessSeed);
    let checkedPayload, checkedModel;
    const checkedIncomeModel=()=>{
        const payload=payloadFor(names,true);
        if(payload!==checkedPayload){
            checkedModel=restrict(priority(payload,currencyStage,currency),names);
            checkedPayload=payload;
        }
        return checkedModel;
    };
    const checkedCandidate=async (seed,fixed=true,sourceModel)=>{
        if(!seed||!names.size)return;
        const p=checkedIncomeModel(), warm=align(p,seed);
        let model=fixed?fixPhysical(p,warm):continuousNeighborhood(p,[...names],seed);
        if(sourceModel) {
            // Excluding inactive crops can renumber climate choices. Retain
            // recipe and worker rates, and let the full model assign coverage.
            const from=new Map(seed.keys.map((k,i)=>[k,seed.values[i]]));
            const rows=p.recipe_variables.flatMap(([v])=>{
                const key=p.variable_keys[v],value=from.get(key);
                return Number.isFinite(value)?[` restore_${v}: x${v} = ${value}`]:[];
            });
            model=addRows(p,rows);
        }
        // Leave the incumbent feasible while looking for a better shift.
        // Requiring a strict improvement turns an already optimal neighborhood
        // into an infeasibility proof and triggers a second solve without presolve.
        if(!fixed&&best)model=keepRawIncome(model,p,best.objective);
        const lpWorthTrying=(m,minObj)=>{
            if(!highs?.solve || !m?.lp)return true;
            const lpSol=highs.solve(m.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
            if(lpSol.Status==='Infeasible')return false;
            if(minObj!=null && lpSol.Status==='Optimal' && lpSol.ObjectiveValue<=minObj+1e-7)return false;
            return true;
        };
        let candidate=lpWorthTrying(model,!fixed&&best?best.objective:null)
            ? await solveModel(model,options(fixed?1:2),undefined,warm) : null;
        if(!candidate?.values&&fixed&&!sourceModel) {
            model=fixPhysical(p,warm,true);
            if(lpWorthTrying(model,null))candidate=await solveModel(model,options(1),undefined,warm);
        }
        if(!candidate?.values)return;
        const polished=polishSolution(highs,p,candidate);
        const objective=sum(p.primary_objective,polished.values);
        remember(p.variable_keys,polished.values,objective);
    };
    const oldCurrency=oldGoals?.currency_value;
    let previousRepair;
    const prepareRepairModes=(countsHint)=>{
        if(!best)return null;
        const p=checkedIncomeModel();
        const counts=countsHint??siteCounts(p,align(p,best));
        const occupied=new Map(Object.entries(counts).filter(([,n])=>n>0));
        // Keep the whole number of sites per recipe but let electric and
        // worker-operated variants trade places across every facility.
        // Keep the incumbent feasible while maximizing income. Requiring a
        // strict gain can make an already optimal shift numerically infeasible.
        const local=economicCountNeighborhood(highs,p,occupied,Math.max(0,best.objective-1e-8));
        if(!local)return null;
        if(Number.isFinite(local.localIncomeUpper) && local.localIncomeUpper<=best.objective+1e-8)return null;
        // Only the draft uses this local tolerance. The measured map still
        // prices every competing recipe against its own global income bound.
        if(input.map_dispatch_pending && !dispatched && hasSeasonCropMinimums(input)
            && Number.isFinite(local.localIncomeUpper) && local.localIncomeUpper>=best.objective-1e-8
            && local.localIncomeUpper<=best.objective*CURRENCY_GAP_FACTOR)return null;
        // Rebuilding an identical neighborhood with the same solver options
        // repeats the same search. Any earlier gain is already in best.
        if(previousRepair?.lp===local.lp && previousRepair.model===p.lp)return null;
        return {p,local};
    };
    const applyRepairModes=(prepared,result)=>{
        if(!prepared)return;
        previousRepair={lp:prepared.local.lp,model:prepared.p.lp};
        if(!result?.values)return;
        const polished=polishSolution(highs,prepared.p,result);
        if(!polished.polished)return;
        const objective=sum(prepared.p.primary_objective,polished.values);
        if(objective>best.objective+1e-8)remember(prepared.p.variable_keys,polished.values,objective);
    };
    const repairModes=async (countsHint)=>{
        const prepared=prepareRepairModes(countsHint);
        if(!prepared)return;
        previousRepair={lp:prepared.local.lp,model:prepared.p.lp};
        const result=await solveModel(prepared.local,options(1.5));
        applyRepairModes(prepared,result);
    };
    const prepareIdleWorkshop=()=>{
        const p=checkedIncomeModel(),counts=siteCounts(p,align(p,best));
        const occupied=new Map(Object.entries(counts).filter(([,n])=>n>0));
        const proposal=priceIdleWorkshop(highs,p,occupied,Math.max(0,best.objective-1e-8));
        if(!proposal || proposal.estimatedIncome<=best.objective+1e-7)return null;
        // If both the incumbent and the relaxed shift use the same whole
        // post or pairing, keep it in the first fit of this workshop pattern.
        // Other assignments remain available if the fit cannot realize it.
        const local=proposal.model;
        const relaxed=highs.solve(local.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
        const incumbent=new Map(best.keys.map((key,i)=>[key,best.values[i]]));
        const fixed=[];
        if(relaxed.Status==='Optimal' && relaxed.Columns){
            const integers=local.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/)?.[1]??'';
            for(const [column] of integers.matchAll(/\bx\d+\b/g)){
                const v=Number(column.slice(1)),key=p.variable_keys[v];
                if(!key.startsWith('post:') && !key.startsWith('pair:'))continue;
                const value=relaxed.Columns[column]?.Primal;
                if(Number.isFinite(value) && Math.abs(value-Math.round(value))<1e-8
                    && Math.abs(value-(incumbent.get(key)??0))<1e-8)
                    fixed.push(' keep_post_'+v+': '+column+' = '+Math.round(value));
            }
        }
        // Keep each reserve pool within the number of copies already in the shift.
        for(const [id,pool] of (p.staffing_pools??[]).entries()){
            if(!pool.reserve || !pool.work.length)continue;
            const n=Math.ceil(pool.work.reduce((n,[v,c])=>n+c*(incumbent.get(p.variable_keys[v])??0),0)-1e-6);
            fixed.push(' within_reserve_'+id+': '+expression(pool.work)+' <= '+n);
        }
        let fixedLocal=null;
        if(fixed.length){
            const candidate=addRows(local,fixed);
            const fixedLp=highs.solve(candidate.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
            if(fixedLp.Status==='Optimal' && fixedLp.ObjectiveValue>best.objective+1e-7)fixedLocal=candidate;
        }
        return {p,proposal,local,fixedLocal};
    };
    const finishIdleWorkshop=async(prepared,firstResult)=>{
        if(!prepared)return false;
        let result=firstResult;
        if(!result?.values && prepared.fixedLocal)result=await solveModel(prepared.local,options(1.5));
        if(!result?.values)return false;
        const polished=polishSolution(highs,prepared.p,result);
        if(!polished.polished)return false;
        const objective=sum(prepared.p.primary_objective,polished.values);
        if(objective<=best.objective+1e-8 || prepared.proposal.estimatedIncome>objective*CURRENCY_GAP_FACTOR)return false;
        remember(prepared.p.variable_keys,polished.values,objective);
        return true;
    };
    const fitIdleWorkshop=async()=>{
        const prepared=prepareIdleWorkshop();
        if(!prepared)return false;
        const firstResult=await solveModel(prepared.fixedLocal??prepared.local,options(1.5));
        return finishIdleWorkshop(prepared,firstResult);
    };
    let fullPayload=JSON.stringify({...input,always_running_recipes:undefined,restrict_to_checked_recipes:false});
    const localBound = (p,o)=>solveEconomicBound(highs,p,o);
    const bound = (p,o)=>cachedEconomicBound(p,o,evaluateBound ?? localBound);
    let fullIncome;
    const siteCapacity=stage.pace>0 && dispatched && !input.recipe_switching_relaxation && requiredSiteCapacity(raw);
    const scopedModel = (recipes, extraLimits, relaxReasons = false) => {
        const mergedLimits = extraLimits
            ? {...(siteCapacity?.limits ?? {}), ...extraLimits}
            : siteCapacity?.limits;
        const pruneElec = !activeInput.roster;
        return applyRequiredSites(priority(mergedLimits || relaxReasons || pruneElec
            ? JSON.stringify({...input,always_running_recipes:[...recipes],restrict_to_checked_recipes:false,
                ...(mergedLimits ? {recipe_site_limits:mergedLimits} : {}),
                ...(relaxReasons ? {relax_min_reasons:true} : {}),
                ...(pruneElec ? {prune_slower_electric:true} : {})})
            : payloadFor(recipes),currencyStage,currency),siteCapacity);
    };
    let siteSearch, verifiedIncomeValues, specFinish=null;
    if(integerPace && dispatched && witnessSeed && witnessNames.length<=2) {
        // On tiny models, price income directly at the attainable pace. Larger
        // dispatched models use the iterative OBBT / floor-certify loop below.
        const model=scopedModel(witnessNames);
        const exactOptions={mip_rel_gap:0,mip_abs_gap:0,mip_feasibility_tolerance:1e-9};
        const solution=highs.solve(model.lp,exactOptions);
        if(solution.Status==='Optimal' && solution.Columns && Number.isFinite(solution.ObjectiveValue)){
            const values=model.variable_keys.map((_,v)=>solution.Columns['x'+v]?.Primal??0);
            notePairRelax(model.variable_keys,values);
            fullIncome=priority(fullPayload,currencyStage,currency);
            let actual=await restoreCatalogue(highs,solveModel,fullIncome,{keys:model.variable_keys,values});
            if(!actual?.values) {
                // Tied shifts can use different recipes. Enforce the operating
                // rules for this shift and try to realize the same income.
                const recipes=new Set([...witnessNames,...active(model,values)]);
                const compact=priority(payloadFor(recipes,true),currencyStage,currency);
                const refit=highs.solve(compact.lp,exactOptions);
                if(refit.Status==='Optimal' && refit.Columns && close(refit.ObjectiveValue,solution.ObjectiveValue)){
                    const rates=compact.variable_keys.map((_,v)=>refit.Columns['x'+v]?.Primal??0);
                    actual=await restoreCatalogue(highs,solveModel,fullIncome,{keys:compact.variable_keys,values:rates});
                }
            }
            if(actual?.values){
                const earned=sum(fullIncome.primary_objective,actual.values);
                if(close(earned,solution.ObjectiveValue)){
                    for(const name of active(fullIncome,actual.values))names.add(name);
                    remember(fullIncome.variable_keys,actual.values,earned);
                    verifiedIncomeValues=actual.values;
                    upper=Math.max(earned,solution.ObjectiveValue);
                    ceilings.push(upper);
                    siteSearch={best,upper};
                }
            }
        }
    }
    if (!siteSearch && dispatched && witnessSeed) {
        // A route measurement changes the feasible shifts. Keep every recipe
        // and worker in the catalogue, adding operating rules only as needed.
        // The relaxed optimum bounds every executable shift on this dispatch.
        fullIncome=priority(fullPayload,currencyStage,currency);
        const proofScope=new Set(scope);
        const exactBound=bound;
        const oldCounts=initialWitness.counts??initialWitness.continuous_site_counts;
        const matProcessorRecipes=new Set((raw.recipe_options??[])
            .filter(([,,facility])=>facility==='Woodworking Bench'||facility==='Chimney Kiln')
            .map(([,name])=>name));
        const triedFreeMaterialRefits=new Set();
        const activeSiteCounts=(m,b)=>{
            const counts=siteCounts(m,b.values);
            const activeSet=new Set(b.activeRecipes??[]);
            if(!activeSet.size)return counts;
            return Object.fromEntries(Object.entries(counts).filter(([name,n])=>n>0 && activeSet.has(name)));
        };
        let lastRefitPruned=false;
        const prepareRefitCounts=(counts,minObj=0,{freeMaterial=false}={})=>{
            if(!counts)return null;
            const freeSet=freeMaterial && matProcessorRecipes.size ? matProcessorRecipes : null;
            const occupied=new Map(Object.entries(counts).filter(([name,n])=>n>0 && !freeSet?.has(name)));
            if(!occupied.size)return null;
            const allowed=freeSet ? [...new Set([...occupied.keys(),...freeSet])] : [...occupied.keys()];
            const compact=priority(payloadFor(allowed,true,occupied),currencyStage,currency);
            if(freeSet)return {compact,local:compact};
            const local=economicCountNeighborhood(highs,compact,occupied);
            if(!local)return null;
            if(minObj>0 && Number.isFinite(local.localIncomeUpper) && local.localIncomeUpper<=minObj+1e-8){
                return {pruned:true};
            }
            return {compact,local};
        };
        const refitCounts=async(counts,minObj=0,{freeMaterial=false}={})=>{
            lastRefitPruned=false;
            const prepared=prepareRefitCounts(counts,minObj,{freeMaterial});
            if(!prepared)return null;
            if(prepared.pruned){lastRefitPruned=true;return null;}
            const {compact,local:rawLocal}=prepared;
            const rc=minObj>0?tightenReducedCostUnits(highs,rawLocal,minObj):null;
            if(rc?.infeasible){lastRefitPruned=true;return null;}
            const local=rc?.problem??rawLocal;
            const freeOpts=freeMaterial?{mip_rel_gap:5e-4,mip_max_nodes:1024,mipIterations:64000}:{};
            let result;
            if(minObj>0 && highs?.createModel){
                const opts=planSearchOptions({...options(freeMaterial?4:2),minDual:minObj+1e-8,...freeOpts});
                let rawRes=solveWithIncumbent(highs,local,opts,undefined,false);
                if(rawRes.Status==='Infeasible'){
                    rawRes=solveWithIncumbent(highs,local,{...opts,presolve:'off',mipIterations:opts.incumbentIterations??6000},undefined,false);
                }
                if(Number.isFinite(rawRes.ObjectiveValue) && rawRes.Columns){
                    const values=Array.from({length:local.variables},(_,i)=>rawRes.Columns['x'+i]?.Primal??0);
                    result={values,proven:rawRes.Status==='Optimal',objective:rawRes.ObjectiveValue,upper:rawRes.UpperBound};
                }else result=null;
            }else{
                result=await solveModel(local,{...options(freeMaterial?4:2),...freeOpts});
            }
            if(!result?.values){
                if(minObj>0)lastRefitPruned=true;
                return null;
            }
            const polished=polishSolution(highs,local,result);
            if(!polished.polished)return null;
            if(minObj>0 && Number.isFinite(result.upper) && result.upper<=minObj+1e-8)lastRefitPruned=true;
            return restoreCatalogue(highs,solveModel,fullIncome,{keys:compact.variable_keys,values:polished.values});
        };
        const refitFreeMaterial=async(counts,minObj=0)=>{
            if(!matProcessorRecipes.size || !counts)return null;
            const key=JSON.stringify(Object.entries(counts)
                .filter(([name,n])=>n>0 && !matProcessorRecipes.has(name))
                .sort(([a],[b])=>a.localeCompare(b)));
            if(key==='[]' || triedFreeMaterialRefits.has(key))return null;
            triedFreeMaterialRefits.add(key);
            return refitCounts(counts,minObj,{freeMaterial:true});
        };
        // Try the recipes from both shifts together. Reuse the fitted shift
        // across thresholds rather than re-solving the identical restricted model.
        let joint;
        const jointCache=new Map();
        const jointProvenBounds=[];
        const priceJoint=(parent,recipes,minimum=0,warmSeed=null,closeTarget=0)=>{
            const payload=payloadFor([...recipes].sort(),true);
            if(jointCache.has(payload)){joint=jointCache.get(payload);return;}
            const recipeSet=new Set(recipes);
            if(minimum>0 && jointProvenBounds.some(e=>e.upper<=minimum+1e-7 && [...recipeSet].every(r=>e.recipes.has(r)))){
                joint={payload};
                return;
            }
            const compact=priority(payload,currencyStage,currency);
            const result={payload};
            if(compact.variables<parent.variables){
                if(highs?.createModel){
                    const model=highs.createModel({format:'lp',data:compact.lp});
                    const statuses=highs.constants.modelStatus;
                    try{
                        const lpData=model.getLp();
                        const numCols=lpData.numCols;
                        const indices=Array.from({length:numCols},(_,i)=>Number(model.getColName(i).slice(1)));
                        const intCols=[];
                        for(let i=0;i<numCols;i++)if(lpData.integrality[i]===1)intCols.push(i);
                        // Fast LP upper-bound check: skip the MIP when the relaxed
                        // restricted shift cannot beat the current income floor.
                        let skipMip=false;
                        if(minimum>0 && intCols.length){
                            model.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>0));
                            model.options.set({primal_feasibility_tolerance:1e-7,dual_feasibility_tolerance:1e-7});
                            model.run();
                            const lpSt=model.getModelStatus();
                            if(lpSt===statuses.infeasible){
                                jointProvenBounds.push({recipes:recipeSet,upper:-Infinity});
                                skipMip=true;
                            }else if(lpSt===statuses.optimal){
                                const lpObj=model.getObjectiveValue();
                                if(Number.isFinite(lpObj) && lpObj<=minimum+1e-7){
                                    jointProvenBounds.push({recipes:recipeSet,upper:lpObj});
                                    skipMip=true;
                                }else if(Number.isFinite(lpObj)){
                                    const gap=lpObj-minimum,tol=1e-6*Math.max(1,Math.abs(minimum));
                                    const {colValue,colDual}=model.getSolution();
                                    const fixCols=[],fixLo=[],fixHi=[];
                                    for(const i of intCols){
                                        const v=indices[i];
                                        if(!compact.variable_keys?.[v]?.startsWith('units:') || lpData.colLower[i]!==0)continue;
                                        if(colValue[i]<1e-8 && colDual[i]<-1e-9){
                                            const maxInt=Math.max(0,Math.floor((gap+tol)/(-colDual[i])));
                                            if(maxInt<lpData.colUpper[i]){fixCols.push(i);fixLo.push(0);fixHi.push(maxInt);}
                                        }
                                    }
                                    if(fixCols.length)model.changeColsBounds({kind:'set',indices:fixCols},fixLo,fixHi);
                                }
                            }
                            model.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>1));
                            model.clearSolver();
                        }
                        if(!skipMip){
                            const {incumbentIterations,mipIterations,...nativeOpts}=planSearchOptions({
                                time_limit:4,mip_max_nodes:1,mip_rel_gap:CURRENCY_RELATIVE_GAP,mip_abs_gap:0,mip_feasibility_tolerance:1e-9,
                                mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25,
                                mip_heuristic_run_rens:false,mip_heuristic_run_rins:false,mip_heuristic_run_feasibility_jump:false});
                            model.options.set(nativeOpts);
                            if(warmSeed?.keys?.length===warmSeed?.values?.length){
                                const previous=new Map(warmSeed.keys.map((k,i)=>[k,warmSeed.values[i]]));
                                const intSet=new Set(intCols.map(i=>indices[i]));
                                const warm={indices:[],values:[]};
                                indices.forEach((v,i)=>{
                                    const key=compact.variable_keys[v],val=previous.get(key);
                                    if(intSet.has(v) && !key.startsWith('extra#') && Number.isFinite(val) && Math.abs(val-Math.round(val))<1e-6){
                                        warm.indices.push(i);warm.values.push(Math.round(val));
                                    }
                                });
                                if(warm.indices.length)model.setSolution(warm);
                            }
                            model.run({[highs.constants.callbackType.mipInterrupt]:event=>{
                                const {mip_primal_bound:lower,mip_dual_bound:dual,mip_total_lp_iterations:iters}=event.data;
                                if((incumbentIterations && iters>=incumbentIterations && Number.isFinite(lower))
                                    || (closeTarget>0 && Number.isFinite(lower) && lower>=closeTarget)
                                    || (minimum>0 && Number.isFinite(dual) && dual<=minimum+1e-7)){
                                    event.interrupt();
                                }
                            }});
                            const st=model.getModelStatus();
                            const dual=st===statuses.optimal ? model.getObjectiveValue() : model.info.get('mip_dual_bound');
                            if(Number.isFinite(dual))jointProvenBounds.push({recipes:recipeSet,upper:dual});
                            if(model.info.get('primal_solution_status')===highs.constants.solutionStatus.feasible){
                                const obj=model.getObjectiveValue();
                                if(Number.isFinite(obj)){
                                    const native=model.getSolution().colValue;
                                    const values=Array(compact.variables).fill(0);
                                    for(let i=0;i<numCols;i++)values[indices[i]]=native[i];
                                    result.value=obj;
                                    result.seed={keys:compact.variable_keys,values};
                                }
                            }
                        }
                    }finally{
                        model.dispose();
                    }
                }else{
                    const fit=highs.solve(compact.lp,{mip_rel_gap:0,mip_abs_gap:0,mip_feasibility_tolerance:1e-9});
                    if(fit.Status==='Optimal' && fit.Columns){
                        result.value=fit.ObjectiveValue;
                        result.seed={keys:compact.variable_keys,values:compact.variable_keys.map((_,v)=>fit.Columns['x'+v]?.Primal??0)};
                    }
                }
            }
            if(result.seed || !minimum)jointCache.set(payload,result);
            joint=result;
        };
        const fitJoint=async(parent,proposal,priorValues,minimum,closeTarget=0,acceptAny=false,warmOverride=null)=>{
            const warmSeed=warmOverride ?? (priorValues?{keys:fullIncome.variable_keys,values:priorValues}:witnessSeed);
            // When acceptAny is true (Round-0 retention), do not prune shifts below
            // bestBoundUpper / CURRENCY_GAP_FACTOR: any shift beating `earned`
            // tightens the physical floor and lets Round 0 close on the small scope.
            const priceMin=acceptAny ? Math.max(0,earned) : minimum;
            priceJoint(parent,new Set([...proposal.activeRecipes,...active(fullIncome,priorValues)]),priceMin,warmSeed,closeTarget);
            if(!joint.seed || (!acceptAny && !(joint.value>minimum)))return null;
            joint.checked??=restoreCatalogue(highs,solveModel,fullIncome,joint.seed);
            return joint.checked;
        };
        let relaxedBound=Boolean(highs?.createModel);
        const refitPrior=async()=>await refitCounts(oldCounts) ?? await restoreCatalogue(highs,solveModel,fullIncome,witnessSeed);
        const jointFirst=hasSeasonCropMinimums(input) && oldCurrency>0 && !input.recipe_switching_relaxation;
        let witness=jointFirst?null:await refitPrior();
        let earned=witness ? sum(fullIncome.primary_objective,witness.values) : -Infinity;
        let proofSeed=witness?{keys:fullIncome.variable_keys,values:witness.values}:witnessSeed;
        let initialScope=true;
        let round=0;
        let firstProposal;
        let bestBoundUpper=Infinity;
        // HiGHS presolve at 1e-9 can occasionally return a falsely low dual bound
        // strictly below a physically verified witness (e.g. tight walking-adjusted
        // priority floors). Never let a disproved ceiling (< earned) poison
        // bestBoundUpper and prevent later valid bounds from closing the loop.
        const recordBoundUpper=val=>{
            if(!Number.isFinite(val))return;
            ceilings.push(val);
            if(!(earned>0) || val>=earned-1e-7)bestBoundUpper=Math.min(bestBoundUpper,val);
        };
        const syncBestBoundUpper=()=>{
            if(!(earned>0) || bestBoundUpper>=earned-1e-7)return;
            bestBoundUpper=ceilings.reduce((m,c)=>c>=earned-1e-7 && c<m ? c : m, Infinity);
        };
        let prevBoundObj=null, flatRelaxedRounds=0;
        let obbtLimits={...(siteCapacity?.limits??{})}, obbtFloor=0;
        const obbtProbed=new Set();
        let forceExactGap=false;
        const canParallelRefining=Boolean(evaluateBound && evaluateSolve);
        const liveControllers=new Set();
        const makeCtrl=()=>{
            const ctrl=new AbortController();
            liveControllers.add(ctrl);
            return ctrl;
        };
        const abortCtrl=ctrl=>{
            if(!ctrl)return;
            liveControllers.delete(ctrl);
            if(!ctrl.signal.aborted)ctrl.abort();
        };
        const raceBounds=(...promises)=>new Promise(resolve=>{
            let settled=false, remaining=promises.length, lastVal=null, lastIdx=1;
            const finish=(winner,value)=>{
                if(settled)return;
                settled=true;
                resolve({winner,value});
            };
            promises.forEach((p,idx)=>{
                Promise.resolve(p).then(v=>{
                    remaining--;
                    lastVal=v; lastIdx=idx+1;
                    if(Number.isFinite(v?.upper))finish(idx+1,v);
                    else if(remaining===0)finish(lastIdx,lastVal);
                },()=>{
                    remaining--;
                    if(remaining===0)finish(lastIdx,lastVal);
                });
            });
        });
        const runObbtFor=(scopeSet,floorVal,targetVal)=>{
            if(!(floorVal>0) || !(targetVal>0) || !scopeSet.size)return {infeasible:false,changed:false,extraLimits:Object.keys(obbtLimits).length?obbtLimits:null};
            const needReprobe=floorVal>obbtFloor+1e-7;
            const toProbe=needReprobe ? [...scopeSet] : [...scopeSet].filter(n=>!obbtProbed.has(n));
            let changed=false;
            if(toProbe.length){
                const tightened=obbtSiteLimits(highs,raw,toProbe,targetVal,obbtLimits);
                if(tightened?.infeasible)return {infeasible:true,changed:false,extraLimits:null};
                if(tightened?.limits){
                    changed=Object.keys(tightened.limits).some(k=>tightened.limits[k]!==obbtLimits[k]);
                    obbtLimits=tightened.limits;
                }
                if(needReprobe){obbtFloor=floorVal;obbtProbed.clear();}
                for(const n of toProbe)obbtProbed.add(n);
            }
            return {infeasible:false,changed,extraLimits:Object.keys(obbtLimits).length?obbtLimits:null};
        };
        const computeTransition=(curModel,curBound,curInitial,curRound,curRelaxed,curPrevObj,curFlat,curScope,curEarned,curTarget,curUpper)=>{
            const activeSet=new Set(curBound.activeRecipes??[]);
            const allThrottled=(curBound.throttledRecipes??[]).filter(n=>!curScope.has(n));
            const activeThrottled=activeSet.size ? allThrottled.filter(n=>activeSet.has(n)) : allThrottled;
            let next=activeThrottled.length ? activeThrottled : allThrottled;
            let usedCompactSuggestion=false;
            if(curInitial && curScope.size<=4 && next.length){
                const suggested=suggestEconomicScope(curModel,curBound.values,curScope).filter(n=>!curScope.has(n));
                if(suggested.length && suggested.length<next.length){
                    next=suggested;
                    usedCompactSuggestion=true;
                }
            }
            let nextFlat=curFlat;
            if(curRelaxed && Number.isFinite(curBound.objective) && curPrevObj!=null
                && curBound.objective>=curPrevObj-5e-4*Math.max(1,Math.abs(curPrevObj))){
                nextFlat++;
            }else{
                nextFlat=0;
            }
            let nextRelaxed=curRelaxed;
            let flatSwitch=false;
            if(nextRelaxed && (nextFlat>=1
                || (curEarned>0 && curTarget>0 && curUpper<=curTarget*1.003))){
                nextRelaxed=false;
                nextFlat=0;
                flatSwitch=true;
            }else if(!next.length && nextRelaxed){
                nextRelaxed=false;
                flatSwitch=true;
            }
            if(curRound>=2 || flatSwitch){
                const extra=suggestEconomicScope(curModel,curBound.values,curScope).filter(n=>!curScope.has(n));
                if(extra.length)next=[...new Set([...next,...extra])];
                if(flatSwitch && matProcessorRecipes.size){
                    for(const name of matProcessorRecipes)if(!curScope.has(name))next.push(name);
                    next=[...new Set(next)];
                }
            }
            if(!next.length && curInitial)next=suggestEconomicScope(curModel,curBound.values,curScope).filter(n=>!curScope.has(n));
            if(!next.length)next=[...new Set([...curBound.occupiedRecipes,...curBound.activeRecipes])].filter(n=>!curScope.has(n));
            const nextScope=new Set(curScope);
            for(const name of next)nextScope.add(name);
            if(!next.length && !flatSwitch && !curRelaxed)return {shouldStop:true};
            if(nextRelaxed && usedCompactSuggestion && nextScope.size<=12){
                nextRelaxed=false;
            }
            return {shouldStop:false,next,nextScope,nextRelaxed,nextFlat,nextPrevObj:curBound.objective,flatSwitch};
        };
        const closeWithWitness=(boundUpper)=>{
            for(const name of active(fullIncome,witness.values))names.add(name);
            remember(fullIncome.variable_keys,witness.values,earned);
            verifiedIncomeValues=witness.values;
            upper=Math.max(earned,boundUpper);
            ceilings.push(upper);
            siteSearch={best,upper};
        };
        const startWorkerRefit=(counts,minObj=0)=>{
            const prepared=prepareRefitCounts(counts,minObj);
            if(!prepared)return null;
            if(prepared.pruned)return {pruned:true};
            const ctrl=makeCtrl();
            const opts={...options(2),...(minObj>0?{minDual:minObj+1e-8}:{}),polish:true,signal:ctrl.signal};
            const job={...prepared,ctrl,minObj,done:false,result:null,promise:null};
            job.promise=evaluateSolve(prepared.local,opts).then(res=>{job.done=true;job.result=res;return res;},()=>{job.done=true;return null;});
            return job;
        };
        const finishWorkerRefit=async(job)=>{
            if(!job)return null;
            if(job.pruned){lastRefitPruned=true;return null;}
            const res=job.done ? job.result : await job.promise;
            liveControllers.delete(job.ctrl);
            if(!res?.values || !res.polished){
                if(job.minObj>0 && !job.ctrl?.signal?.aborted)lastRefitPruned=true;
                return null;
            }
            if(job.minObj>0 && !job.ctrl?.signal?.aborted && Number.isFinite(res.upper) && res.upper<=job.minObj+1e-8)lastRefitPruned=true;
            return restoreCatalogue(highs,solveModel,fullIncome,{keys:job.compact.variable_keys,values:res.values});
        };
        const launchRaceCompanion=(curModel,curProofOptions,curRelaxed,curExactGap)=>{
            if(!canParallelRefining || initialScope || proofScope.size<4 || curExactGap || curRelaxed || (earned>0 && bestBoundUpper>earned*1.005))return null;
            const raceCtrl=makeCtrl();
            const raceOpts={...curProofOptions,floorCertify:null,deferExactGap:false,exactGap:true,relaxedTolerance:true,randomSeed:1};
            return {kind:'exactGap',model:curModel,proofOptions:raceOpts,ctrl:raceCtrl,
                promise:evaluateBound(curModel,{...raceOpts,signal:raceCtrl.signal})};
        };
        const launchPortfolio=(curModel,curProofOptions,curRelaxed,curExactGap,minWorkers=3,seed=2,extraOpts={})=>{
            if(!canParallelRefining || parallelWorkers<minWorkers || curRelaxed || (curProofOptions.scope?.length ?? 0)<4)return null;
            const portCtrl=makeCtrl();
            const portOpts={...curProofOptions,floorCertify:false,relaxedTolerance:true,randomSeed:seed,pscostMinReliable:2,...extraOpts};
            return {kind:'portfolio',model:curModel,proofOptions:portOpts,ctrl:portCtrl,
                promise:evaluateBound(curModel,{...portOpts,signal:portCtrl.signal})};
        };
        const launchPortfolio2=(curModel,curProofOptions,curRelaxed,curExactGap)=>
            launchPortfolio(curModel,curProofOptions,curRelaxed,curExactGap,4,7,{mipAllowCutSeparationAtNodes:false});
        const launchPortfolio3=(curModel,curProofOptions,curRelaxed,curExactGap,curRaceJob)=>
            curRaceJob ? null : launchPortfolio(curModel,curProofOptions,curRelaxed,curExactGap,4,null,{mipAllowCutSeparationAtNodes:false,pscostMinReliable:1});
        let pendingBound=null, skipOldTarget=false;
        const startSpecFinish=(snapWitness,snapEarned,snapNames,snapUpper)=>{
            const initNames=new Set(snapNames);
            const sNames=new Set(snapNames);
            const promise=(async()=>{
                try{
                    await new Promise(r=>setTimeout(r,0));
                    const sStage=structuredClone(stage);
                    const sBounds=[];
                    sStage.floors.push([currency,snapEarned]);
                    for(const [,name,facility] of raw.recipe_options){
                        if(facility==='Woodworking Bench'||facility==='Chimney Kiln')sNames.add(name);
                    }
                    let sPayload=payloadFor(sNames,true);
                    let sLocalIncome=priority(sPayload,currencyStage,currency);
                    let sSeed={keys:fullIncome.variable_keys,values:snapWitness.values,objective:snapEarned};
                    let sMatPace=null, sMatWork=null, sLast=null, sMatNote=null;
                    for(const key of priorities.slice(pos+1)){
                        const all=priority(relaxed,sStage,key);
                        if(!all.lp&&key==='level_up')continue;
                        if(!all.lp)return null;
                        const added=[];
                        const ceiling=priorityCeiling(highs,all,key,model=>{
                            const sol=model.getSolution()?.colValue;
                            if(!sol)return;
                            const rateByCol=new Map(all.recipe_options.map(([v,name])=>[v,name]));
                            for(let i=0;i<sol.length;i++){
                                if(sol[i]<=1e-9)continue;
                                const v=Number(model.getColName(i).slice(1));
                                const name=rateByCol.get(v);
                                if(name && !sNames.has(name)){sNames.add(name);added.push(name);}
                            }
                        });
                        for(const [,name,facility] of raw.recipe_options){
                            if((key==='aniimo_exp' && facility==='Dance Pad Polisher')
                                || (key==='aniipods' && facility==='Aniipod Maker')
                                || ((key==='Wood Blocks' || key==='level_up') && facility==='Woodland')
                                || ((key==='Mineral Sand' || key==='level_up') && facility==='Mine')){
                                if(!sNames.has(name)){sNames.add(name);added.push(name);}
                            }
                        }
                        if(added.length){
                            sPayload=payloadFor(sNames,true);
                            sLocalIncome=priority(sPayload,currencyStage,currency);
                        }
                        const checked=priority(sPayload,sStage,key),local=keepRawIncome(restrict(checked,sNames),sLocalIncome,snapEarned);
                        if(!local)return null;
                        const warm=align(local,sSeed);
                        let fit=await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
                        if(!fit?.values||!close(sum(checked.primary_objective,fit.values),ceiling)){
                            let skipAlt=false;
                            if(fit?.values && highs?.solve && local.lp){
                                const fitObj=sum(checked.primary_objective,fit.values);
                                const lpSol=highs.solve(local.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
                                if(lpSol.Status==='Optimal' && lpSol.ObjectiveValue<=fitObj+1e-8)skipAlt=true;
                            }
                            if(!skipAlt){
                                const alternative=await solveModel(local,{...options(2),mip_heuristic_run_rens:false,mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25,mip_heuristic_run_rins:false,mip_heuristic_run_feasibility_jump:false,mip_pscost_minreliable:2},undefined,fit?.values??warm);
                                if(alternative?.values&&(!fit?.values||sum(checked.primary_objective,alternative.values)>sum(checked.primary_objective,fit.values)))fit=alternative;
                            }
                        }
                        if(!fit?.values)return null;
                        const objective=sum(checked.primary_objective,fit.values);
                        const prior=initialWitness?.success?new Map(oldGoals?.floors??[]).get(key):null;
                        if(Number.isFinite(prior)&&objective+1e-8<prior&&Number.isFinite(oldCurrency)&&snapEarned<=oldCurrency+1e-7)return null;
                        if(Number.isFinite(ceiling))sBounds.push([stageKey(key,sStage),ceiling]);
                        if(key==='level_up'){if(objective>1e-9)sStage.pace=objective;}
                        else sStage.floors.push([key,objective]);
                        sSeed={keys:checked.variable_keys,values:fit.values};
                        await new Promise(r=>setTimeout(r,0));
                    }
                    const sCanWork=raw.recipe_options.some(([, ,facility])=>facility==='Woodworking Bench'||facility==='Chimney Kiln');
                    const sNeedsStock=sCanWork&&!sStage.pace&&input.level_up_preview?.cost?.some(([key,amount])=>key!==currency&&amount>
                        (input.level_up_preview.stock??[]).filter(([name])=>name===key).reduce((total,[,n])=>total+n,0));
                    const sWork=sCanWork&&(input.maximize_material_work??!input.fixed_homeland);
                    const sMinRate=Math.max(snapEarned,Number.isFinite(initialWitness?.rate_per_second)?initialWitness.rate_per_second:0);
                    const sRouteDraft=input.map_dispatch_pending && input.roster && !dispatched && !initialWitness;
                    const sFinalStage=async(req)=>{
                        const sp=exact(sPayload,req);
                        if(!sp.lp)return null;
                        let local=keepRawIncome(restrict(sp,sNames),sLocalIncome,sMinRate);
                        if(!local)return null;
                        const paceColumn=sp.variable_keys.indexOf('material_pace#0');
                        const target=req.maximize_upgrade_materials&&paceColumn>=0?[[paceColumn,1]]:sp.primary_objective;
                        const retained=!initialWitness?.success?null:req.maximize_material_work?oldScores?.material_work:req.maximize_upgrade_materials?oldScores?.material_pace:null;
                        if(retained>0&&snapEarned<=oldCurrency+1e-7&&target?.length)local=addRows(local,[' retain_material: '+expression(target)+' >= '+(retained-1e-7)]);
                        const warm=align(sp,sSeed);
                        const freeMaterial=Boolean(req.maximize_material_work || req.maximize_upgrade_materials);
                        const commitments=freeMaterial ? (local.material_fixed?.map(v=>` material_commit_${v}: x${v} = ${Math.round(warm[v])}`)??[]) : [];
                        const committed=commitments.length?addRows(local,commitments):fixPhysical(local,warm);
                        let fixedSeed=null, r=null, ceiling=null, polished=null;
                        const draftMaterial=sRouteDraft && req.maximize_material_work && commitments.length && target?.length;
                        const finishAtCeiling=draftMaterial && !hasSeasonCropMinimums(input);
                        if(draftMaterial){
                            fixedSeed=await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
                            if(fixedSeed?.values){
                                ceiling=priorityCeiling(highs,productionObjective(committed),'material_work');
                                if(Number.isFinite(ceiling) && Math.abs(sum(target,fixedSeed.values)-ceiling)<=1e-9)r=fixedSeed;
                            }
                        }
                        const settings=options(commitments.length?2:1);
                        if(!r && finishAtCeiling){
                            ceiling??=priorityCeiling(highs,productionObjective(committed),'material_work');
                            if(Number.isFinite(ceiling)){
                                r=await solveModel(committed,{...settings,primaryCeiling:ceiling},undefined,warm);
                                if(r?.atPrimaryCeiling){
                                    const checked=polishSolution(highs,local,r);
                                    if(checked.polished && Math.abs(sum(target,checked.values)-ceiling)<=1e-9)polished=checked;
                                    else r=null;
                                }
                            }
                        }
                        if(!r)r=await solveModel(committed,settings,undefined,warm);
                        if(!r?.values && commitments.length)r=fixedSeed??await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
                        if(!r?.values)r=await solveModel(local,options(2),undefined,warm);
                        if(!r?.values)return null;
                        r=polished??polishSolution(highs,local,r);
                        sSeed={keys:sp.variable_keys,values:r.values};
                        sLast={request:req,local,p:sp,r};
                        return target?.length?sum(target,r.values):r.objective;
                    };
                    if(sNeedsStock){
                        sMatPace=await sFinalStage({...sStage,maximize_upgrade_materials:true});
                        if(sMatPace==null)return null;
                        sStage.material_pace=sMatPace;
                    }
                    if(sWork){
                        sMatWork=await sFinalStage({...sStage,maximize_material_work:true});
                        if(sMatWork==null){
                            if(!sLast&&await sFinalStage(sStage)==null)return null;
                            sMatNote='unavailable';
                        } else sMatNote='unproven';
                    }else if(!sLast&&await sFinalStage(sStage)==null)return null;
                    await new Promise(r=>setTimeout(r,0));
                    let sRefined=null;
                    if(sLast?.p && sLast?.r?.values && !(skipStaffingRefine && skipCoinProof && input.roster && !sLast.request.maximize_material_work)){
                        const allRecipes=new Set(raw.recipe_options.map(([,name])=>name));
                        const sFinalPayload=sNames.size<allRecipes.size ? JSON.stringify({...JSON.parse(fullPayload),always_running_recipes:[...sNames]}) : fullPayload;
                        const spFull=exact(sFinalPayload,sLast.request);
                        const sScopedP=input.roster && sLast.p && sLast.p.variables<spFull.variables ? sLast.p : null;
                        const sScopedLocal=sScopedP ? sLast.local : null;
                        if(sScopedLocal){
                            const scopedAudit=(values,summaryOnly=false)=>JSON.parse(pkg.exact_plan(sPayload,JSON.stringify(sLast.request),
                                JSON.stringify({values,proven:false,bound:snapUpper,verify_only:true,summary_only:summaryOnly})));
                            const sr=sLast.r;
                            let sRef=(skipStaffingRefine || (input.map_dispatch_pending && !dispatched)) ? sr : await refineStaffing(sScopedLocal,sr,solveModel,
                                {pkg,input,highs,evaluateSolve:null,report:values=>scopedAudit(values,true)});
                            if(sRef!==sr && sRef?.values)sRef=polishSolution(highs,sScopedLocal,sRef);
                            sRefined=sRef;
                        }
                    }
                    return {snapWitness,snapEarned,initNames,sNames,sPayload,sLocalIncome,sStage,sBounds,sMatPace,sMatWork,sMatNote,sLast,sRefined};
                }catch{return null;}
            })();
            return {snapWitness,promise};
        };
        try{
        for (;;) {
            const targetIncome=witness ? earned : (!skipOldTarget && initialScope && jointFirst) ? oldCurrency : 0;
            // On Round 0 before the new map's witness is refitted, aim a hair below
            // oldCurrency * CURRENCY_GAP_FACTOR so a tiny travel dip (e.g. 0.0001%)
            // still closes immediately once priorRefit finishes without a second bound.
            const incomeTarget=targetIncome>0
                ? targetIncome*(witness ? CURRENCY_GAP_FACTOR : 1 + CURRENCY_RELATIVE_GAP * 0.99)
                : undefined;
            let useExactGap=forceExactGap;
            forceExactGap=false;
            let model, proofOptions, primaryCtrl=null, primaryPromise, raceJob=null, portfolioJob=null, portfolio2Job=null, portfolio3Job=null, deferredPrimary=null;
            let priorRefitJob=null, extraLimits=Object.keys(obbtLimits).length ? obbtLimits : null;
            if(pendingBound){
                ({model,proofOptions,ctrl:primaryCtrl,promise:primaryPromise,extraLimits,companion:raceJob,portfolio:portfolioJob,portfolio2:portfolio2Job,portfolio3:portfolio3Job}=pendingBound);
                pendingBound=null;
                raceJob??=launchRaceCompanion(model,proofOptions,relaxedBound,useExactGap);
                portfolioJob??=launchPortfolio(model,proofOptions,relaxedBound,useExactGap);
                portfolio2Job??=launchPortfolio2(model,proofOptions,relaxedBound,useExactGap);
                portfolio3Job??=launchPortfolio3(model,proofOptions,relaxedBound,useExactGap,raceJob);
            }else{
                if(witness && earned>0 && incomeTarget>0 && proofScope.size){
                    const obbt=runObbtFor(proofScope,earned,incomeTarget);
                    if(obbt.infeasible){
                        closeWithWitness(incomeTarget);
                        break;
                    }
                    extraLimits=obbt.extraLimits;
                }
                model=scopedModel([...proofScope],extraLimits,relaxedBound);
                // HiGHS presolve can incorrectly declare a smaller optimum when a
                // redundant currency floor duplicates the objective on a dispatch model.
                // Previous-map income only steers the bound search. Closing this
                // map always requires a physically checked shift at its own prices.
                proofOptions={scope:[...proofScope],exact:true,seed:proofSeed,
                    relativeGap:CURRENCY_RELATIVE_GAP, exactGap:useExactGap, deferExactGap:!useExactGap, incomeTarget};
                if(initialScope && jointFirst && evaluateBound){
                    const prior=align(fullIncome,witnessSeed);
                    const retained=prior && active(fullIncome,prior);
                    let previous;
                    if(retained)proofOptions.onRecipes=items=>{
                        if(joint)return;
                        const recipes=new Set([...items,...retained]);
                        // An improving incumbent that needs fewer recipes can be
                        // fitted while the other worker finishes its income proof.
                        // fitJoint reuses it only for the identical final model.
                        if(previous && recipes.size<previous.size && [...recipes].every(k=>previous.has(k))){
                            try {
                                const minHint=earned>0 ? earned : (oldCurrency>0 ? oldCurrency/CURRENCY_GAP_FACTOR-1e-8 : 0);
                                priceJoint(model,recipes,minHint,witnessSeed);
                                if(!joint?.seed)joint=null;
                            } catch {
                                joint=null;
                            }
                        }
                        previous=recipes;
                    };
                }
                if(canParallelRefining){
                    primaryCtrl=makeCtrl();
                    const willRace=!initialScope && proofScope.size>=4 && !useExactGap && !relaxedBound;
                    primaryPromise=exactBound(model,{...proofOptions,...(willRace ? {floorCertify:false} : {}),signal:primaryCtrl.signal});
                    if(initialScope && jointFirst && !witness){
                        priorRefitJob=startWorkerRefit(oldCounts,0);
                    }
                    raceJob=launchRaceCompanion(model,proofOptions,relaxedBound,useExactGap);
                    portfolioJob=launchPortfolio(model,proofOptions,relaxedBound,useExactGap);
                    portfolio2Job=launchPortfolio2(model,proofOptions,relaxedBound,useExactGap);
                    portfolio3Job=launchPortfolio3(model,proofOptions,relaxedBound,useExactGap,raceJob);
                }else{
                    primaryPromise=exactBound(model,proofOptions);
                }
            }
            if(canParallelRefining && !relaxedBound && witness && earned>0 && bestBoundUpper<=earned*1.02 && specFinish?.snapWitness!==witness){
                specFinish=startSpecFinish(witness,earned,new Set([...names,...active(fullIncome,witness.values)]),bestBoundUpper);
            }
            let bound;
            if(raceJob || portfolioJob || portfolio2Job || portfolio3Job){
                const contenders=[{kind:'primary',ctrl:primaryCtrl,promise:primaryPromise}];
                if(raceJob)contenders.push(raceJob);
                if(portfolioJob)contenders.push(portfolioJob);
                if(portfolio2Job)contenders.push(portfolio2Job);
                if(portfolio3Job)contenders.push(portfolio3Job);
                const {winner,value}=await raceBounds(...contenders.map(c=>c.promise));
                const winItem=contenders[winner-1];
                bound=value;
                if(winItem===raceJob){
                    abortCtrl(primaryCtrl);
                    if(portfolioJob)abortCtrl(portfolioJob.ctrl);
                    if(portfolio2Job)abortCtrl(portfolio2Job.ctrl);
                    if(portfolio3Job)abortCtrl(portfolio3Job.ctrl);
                    liveControllers.delete(raceJob.ctrl);
                    if(raceJob.kind==='exactGap'){
                        useExactGap=true;
                        proofOptions=raceJob.proofOptions;
                    }
                    raceJob=null;
                    portfolioJob=null;
                    portfolio2Job=null;
                    portfolio3Job=null;
                }else{
                    if(winItem===portfolioJob || winItem===portfolio2Job || winItem===portfolio3Job){
                        const convergedPortfolio=Boolean(bound?.values && Number.isFinite(bound.objective)
                            && Number.isFinite(bound.upper) && bound.upper<=bound.objective*(1+2*CURRENCY_RELATIVE_GAP));
                        if(convergedPortfolio){
                            abortCtrl(primaryCtrl);
                        }else{
                            deferredPrimary={ctrl:primaryCtrl,promise:primaryPromise};
                        }
                        liveControllers.delete(winItem.ctrl);
                        if(portfolioJob && winItem!==portfolioJob)abortCtrl(portfolioJob.ctrl);
                        if(portfolio2Job && winItem!==portfolio2Job)abortCtrl(portfolio2Job.ctrl);
                        if(portfolio3Job && winItem!==portfolio3Job)abortCtrl(portfolio3Job.ctrl);
                    }else{
                        liveControllers.delete(primaryCtrl);
                        if(portfolioJob)abortCtrl(portfolioJob.ctrl);
                        if(portfolio2Job)abortCtrl(portfolio2Job.ctrl);
                        if(portfolio3Job)abortCtrl(portfolio3Job.ctrl);
                    }
                    portfolioJob=null;
                    portfolio2Job=null;
                    portfolio3Job=null;
                    const keepRace=Boolean(bound?.values && Number.isFinite(bound?.upper)
                        && raceJob?.kind==='exactGap' && bound.needsExactGap);
                    if(!keepRace && raceJob){
                        abortCtrl(raceJob.ctrl);
                        raceJob=null;
                    }
                }
            }else{
                bound=await primaryPromise;
                liveControllers.delete(primaryCtrl);
            }
            if(bound?.values)notePairRelax(bound.keys,bound.values);
            if(!Number.isFinite(bound?.upper))break;
            recordBoundUpper(bound.upper);
            syncBestBoundUpper();
            if(witness && earned > 0 && !bound.values && bestBoundUpper >= earned - 1e-7 && bestBoundUpper <= earned*CURRENCY_GAP_FACTOR){
                closeWithWitness(bestBoundUpper);
                break;
            }
            if(!bound.values && !witness && proofOptions.incomeTarget){
                if(raceJob){abortCtrl(raceJob.ctrl);raceJob=null;}
                witness=priorRefitJob ? await finishWorkerRefit(priorRefitJob) : await refitPrior();
                priorRefitJob=null;
                if(witness){
                    earned=sum(fullIncome.primary_objective,witness.values);
                    syncBestBoundUpper();
                    proofSeed={keys:fullIncome.variable_keys,values:witness.values};
                    if(earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR){
                        closeWithWitness(bestBoundUpper);
                        break;
                    }
                    continue;
                }
                if(!skipOldTarget){
                    skipOldTarget=true;
                    continue;
                }
            }
            if(!bound.values)break;
            if(initialScope)firstProposal=bound;
            proofSeed={keys:bound.keys,values:bound.values};
            let jointCloses=false;
            let specJob=null;
            if(canParallelRefining){
                // Pick up an already-finished Round 0 prior refit before fitJoint so
                // both fitJoint and speculative OBBT start with a verified income floor.
                let priorHandled=false;
                if(priorRefitJob?.done){
                    priorHandled=true;
                    const prior=await finishWorkerRefit(priorRefitJob);
                    const priorVal=prior ? sum(fullIncome.primary_objective,prior.values) : -Infinity;
                    if(prior && priorVal>earned){witness=prior;earned=priorVal;syncBestBoundUpper();}
                }
                const isFlatRelaxed=relaxedBound && Number.isFinite(bound.objective) && prevBoundObj!=null
                    && bound.objective>=prevBoundObj-5e-4*Math.max(1,Math.abs(prevBoundObj))
                    && witness && earned>0;
                let restoredFit=null, restoredObj=0, restoredClosed=false;
                if(!isFlatRelaxed && (!witness || !close(earned,bound.upper))){
                    restoredFit=await restoreCatalogue(highs,solveModel,fullIncome,bound);
                    if(restoredFit?.polished){
                        restoredObj=sum(fullIncome.primary_objective,restoredFit.values);
                        if(restoredObj>earned){witness=restoredFit;earned=restoredObj;syncBestBoundUpper();}
                        if(close(restoredObj,bound.upper))restoredClosed=true;
                    }
                }
                if(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR){
                    closeWithWitness(bestBoundUpper);
                    break;
                }
                const willRunJoint=!isFlatRelaxed && (initialScope && jointFirst
                    ? Boolean(align(fullIncome,witnessSeed))
                    : Boolean(witness && earned>0 && bound.upper>earned*CURRENCY_GAP_FACTOR && !bound.needsExactGap));
                const willRunBoundRefit=!isFlatRelaxed && !restoredClosed && (!witness || !close(earned,bound.upper));
                // Launch speculative next-round bound (Worker 1) and its exactGap
                // companion (Worker 2) BEFORE running refitCounts + fitJoint on Main
                // worker: worker.postMessage fires synchronously, so both workers
                // overlap with refitCounts AND fitJoint, while refitCounts can still
                // close early and skip fitJoint (and abort specJob in 0 ms).
                if(!deferredPrimary && !raceJob && !bound.needsExactGap && (willRunJoint || willRunBoundRefit) && witness && earned>0){
                    const specEarned=earned;
                    const curTarget=specEarned*CURRENCY_GAP_FACTOR;
                    const transition=computeTransition(model,bound,initialScope,round,relaxedBound,prevBoundObj,
                        flatRelaxedRounds,proofScope,specEarned,curTarget,bestBoundUpper);
                    if(!transition.shouldStop){
                        const specObbt=runObbtFor(transition.nextScope,specEarned,curTarget);
                        if(specObbt.infeasible){
                            closeWithWitness(curTarget);
                            break;
                        }
                        const specModel=scopedModel([...transition.nextScope],specObbt.extraLimits,transition.nextRelaxed);
                        const specOpts={scope:[...transition.nextScope],exact:true,seed:proofSeed,
                            relativeGap:CURRENCY_RELATIVE_GAP,exactGap:false,deferExactGap:true,incomeTarget:curTarget};
                        const specCtrl=makeCtrl();
                        const hasSpecPort=!transition.nextRelaxed && transition.nextScope.size>=4 && parallelWorkers>=2;
                        const hasSpecExactGap=hasSpecPort && !(specEarned>0 && bestBoundUpper>specEarned*1.005);
                        const specPromise=evaluateBound(specModel,{...specOpts,...(hasSpecPort ? {floorCertify:false} : {}),signal:specCtrl.signal});
                        let specCompanion=null, specPortfolio=null, specPortfolio2=null, specPortfolio3=null;
                        if(hasSpecPort){
                            if(hasSpecExactGap){
                                const compCtrl=makeCtrl();
                                const compOpts={...specOpts,floorCertify:null,deferExactGap:false,exactGap:true,relaxedTolerance:true,randomSeed:1};
                                specCompanion={kind:'exactGap',model:specModel,proofOptions:compOpts,ctrl:compCtrl,
                                    promise:evaluateBound(specModel,{...compOpts,signal:compCtrl.signal})};
                            }
                            specPortfolio=launchPortfolio(specModel,specOpts,transition.nextRelaxed,false);
                            specPortfolio2=launchPortfolio2(specModel,specOpts,transition.nextRelaxed,false);
                            specPortfolio3=launchPortfolio3(specModel,specOpts,transition.nextRelaxed,false,specCompanion);
                        }
                        specJob={earned:specEarned,transition,model:specModel,proofOptions:specOpts,
                            extraLimits:specObbt.extraLimits,ctrl:specCtrl,promise:specPromise,companion:specCompanion,portfolio:specPortfolio,portfolio2:specPortfolio2,portfolio3:specPortfolio3};
                    }
                }
                if(initialScope && jointFirst){
                    const priorValues=align(fullIncome,witnessSeed);
                    if(priorValues){
                        const fit=await fitJoint(model,bound,priorValues,bestBoundUpper/CURRENCY_GAP_FACTOR-1e-8,bestBoundUpper/CURRENCY_GAP_FACTOR+1e-7,true,witnessSeed);
                        const value=fit?.polished && sum(fullIncome.primary_objective,fit.values);
                        if(value>0){
                            if(value>earned){witness=fit;earned=value;syncBestBoundUpper();}
                            if(earned<=bestBoundUpper+1e-7 && earned*CURRENCY_GAP_FACTOR>=bestBoundUpper)jointCloses=true;
                        }
                    }
                    if(!jointCloses){
                        let prior=null;
                        if(!priorHandled && priorRefitJob){
                            prior=await finishWorkerRefit(priorRefitJob);
                        }else if(!priorHandled){
                            prior=await refitCounts(oldCounts,Math.max(0,earned));
                        }
                        if(!prior && !witness)prior=await restoreCatalogue(highs,solveModel,fullIncome,witnessSeed);
                        const priorVal=prior ? sum(fullIncome.primary_objective,prior.values) : -Infinity;
                        if(prior && priorVal>earned){witness=prior;earned=priorVal;syncBestBoundUpper();}
                    }else if(priorRefitJob){
                        abortCtrl(priorRefitJob.ctrl);
                    }
                    if(!jointCloses && willRunBoundRefit && (!witness || !close(earned,bound.upper))){
                        const bCounts=activeSiteCounts(model,bound);
                        let alt=await refitCounts(bCounts,Math.max(earned>0?earned:0,restoredObj));
                        let altVal=alt && sum(fullIncome.primary_objective,alt.values);
                        if(alt && altVal>earned){witness=alt;earned=altVal;syncBestBoundUpper();}
                        if(!(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)){
                            const matFit=await refitFreeMaterial(bCounts,Math.max(earned>0?earned:0,restoredObj));
                            const matVal=matFit && sum(fullIncome.primary_objective,matFit.values);
                            if(matFit && matVal>earned){witness=matFit;earned=matVal;syncBestBoundUpper();}
                        }
                    }
                }else{
                    if(willRunBoundRefit){
                        let fit=restoredFit;
                        const bCounts=activeSiteCounts(model,bound);
                        const alt=await refitCounts(bCounts,Math.max(earned>0?earned:0,restoredObj));
                        if(alt && (!fit?.polished || sum(fullIncome.primary_objective,alt.values)>restoredObj))fit=alt;
                        const curObj=fit?.polished ? sum(fullIncome.primary_objective,fit.values) : 0;
                        if(!fit || !(Math.max(earned>0?earned:0,curObj)*CURRENCY_GAP_FACTOR>=bestBoundUpper)){
                            const matFit=await refitFreeMaterial(bCounts,Math.max(earned>0?earned:0,curObj));
                            if(matFit && (!fit?.polished || sum(fullIncome.primary_objective,matFit.values)>curObj))fit=matFit;
                        }
                        if(!fit && !initialScope && bound.upper>0 && !lastRefitPruned){
                            const counts=new Map(Object.entries(bCounts).filter(([,n])=>n>0));
                            const fixed=economicCountNeighborhood(highs,fullIncome,counts,bound.upper-1e-8);
                            if(fixed){
                                const shifted=await solveModel(fixed,options(2),undefined,align(fullIncome,bound));
                                if(shifted?.values){
                                    const polished=polishSolution(highs,fullIncome,shifted);
                                    if(polished.polished)fit=polished;
                                }
                            }
                        }
                        if(!fit && !initialScope && !witness && firstProposal){
                            for(const name of firstProposal.activeRecipes)names.add(name);
                            await checkedCandidate(firstProposal);
                            if(best && bound.upper>best.objective*CURRENCY_GAP_FACTOR){
                                await repairModes(initialWitness.counts??initialWitness.continuous_site_counts);
                            }
                            firstProposal=null;
                            const repaired=best && await restoreCatalogue(highs,solveModel,fullIncome,best);
                            if(repaired)fit=repaired;
                        }
                        const value=fit && sum(fullIncome.primary_objective,fit.values);
                        if(fit && value>earned){witness=fit;earned=value;syncBestBoundUpper();}
                    }
                    if(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR){
                        closeWithWitness(bestBoundUpper);
                        break;
                    }
                    if(witness && earned>0 && bound.upper>earned*CURRENCY_GAP_FACTOR && !bound.needsExactGap){
                        const checked=await fitJoint(model,bound,witness.values,earned+1e-8,bestBoundUpper/CURRENCY_GAP_FACTOR+1e-7);
                        if(checked?.polished){
                            const income=sum(fullIncome.primary_objective,checked.values);
                            if(income>earned){witness=checked;earned=income;syncBestBoundUpper();}
                        }
                    }
                }
                if(priorRefitJob?.ctrl)abortCtrl(priorRefitJob.ctrl);
                if(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR){
                    closeWithWitness(bestBoundUpper);
                    break;
                }
                // If fitJoint or refitCounts raised earned, re-check OBBT at the new
                // floor: discard the speculative bound only when OBBT actually tightened
                // a site limit (otherwise specJob's LP model is byte-for-byte identical).
                if(specJob && earned>specJob.earned+1e-7){
                    const checkObbt=runObbtFor(specJob.transition.nextScope,earned,earned*CURRENCY_GAP_FACTOR);
                    if(checkObbt.infeasible){
                        closeWithWitness(earned*CURRENCY_GAP_FACTOR);
                        break;
                    }
                    if(parallelWorkers>=2 && !specJob.transition.nextRelaxed && specJob.transition.nextScope.size>=4 && !(earned>0 && bestBoundUpper>earned*1.005)){
                        if(specJob.companion)abortCtrl(specJob.companion.ctrl);
                        const compCtrl=makeCtrl();
                        const newTarget=earned*CURRENCY_GAP_FACTOR;
                        const compOpts={...specJob.proofOptions,floorCertify:null,deferExactGap:false,exactGap:true,incomeTarget:newTarget,relaxedTolerance:true,randomSeed:1};
                        specJob.companion={kind:'exactGap',model:specJob.model,proofOptions:compOpts,ctrl:compCtrl,
                            promise:evaluateBound(specJob.model,{...compOpts,signal:compCtrl.signal})};
                        specJob.earned=earned;
                    }
                }
            }else{
            if(initialScope && jointFirst){
                const priorValues=align(fullIncome,witnessSeed);
                if(priorValues){
                    const fit=await fitJoint(model,bound,priorValues,bestBoundUpper/CURRENCY_GAP_FACTOR-1e-8,bestBoundUpper/CURRENCY_GAP_FACTOR+1e-7,true,witnessSeed);
                    const value=fit?.polished && sum(fullIncome.primary_objective,fit.values);
                    if(value>0){
                        witness=fit;earned=value;syncBestBoundUpper();
                        if(value<=bestBoundUpper+1e-7 && value*CURRENCY_GAP_FACTOR>=bestBoundUpper)jointCloses=true;
                    }
                }
                if(!jointCloses){
                    const prior=await refitCounts(oldCounts,Math.max(0,earned))
                        ?? (!witness ? await restoreCatalogue(highs,solveModel,fullIncome,witnessSeed) : null);
                    const priorVal=prior ? sum(fullIncome.primary_objective,prior.values) : -Infinity;
                    if(prior && priorVal>earned){witness=prior;earned=priorVal;syncBestBoundUpper();}
                }
            }
            if(!jointCloses && (!witness || !close(earned,bound.upper))){
                let fit=await restoreCatalogue(highs,solveModel,fullIncome,bound);
                const bCounts=activeSiteCounts(model,bound);
                if(!fit?.polished || !close(sum(fullIncome.primary_objective,fit.values),bound.upper)){
                    const fitObj=fit?.polished ? sum(fullIncome.primary_objective,fit.values) : 0;
                    const alt=await refitCounts(bCounts,Math.max(earned>0?earned:0,fitObj));
                    if(alt && (!fit?.polished || sum(fullIncome.primary_objective,alt.values)>fitObj))fit=alt;
                    const curObj=fit?.polished ? sum(fullIncome.primary_objective,fit.values) : 0;
                    if(!fit || !(Math.max(earned>0?earned:0,curObj)*CURRENCY_GAP_FACTOR>=bestBoundUpper)){
                        const matFit=await refitFreeMaterial(bCounts,Math.max(earned>0?earned:0,curObj));
                        if(matFit && (!fit?.polished || sum(fullIncome.primary_objective,matFit.values)>curObj))fit=matFit;
                    }
                }
                if(!fit?.polished && !highs?.createModel){
                    const warm=align(fullIncome,bound);
                    const pattern=fixPhysical(fullIncome,warm,true);
                    const shifted=await solveModel(pattern,options(1),undefined,warm);
                    if(shifted?.values)fit=polishSolution(highs,pattern,shifted);
                }
                if(!fit&&!initialScope&&bound.upper>0&&!lastRefitPruned){
                    // Try to attain the relaxed ceiling with those building
                    // counts while refitting all crew shares and power modes.
                    const counts=new Map(Object.entries(bCounts).filter(([,n])=>n>0));
                    const fixed=economicCountNeighborhood(highs,fullIncome,counts,bound.upper-1e-8);
                    if(fixed){
                        const shifted=await solveModel(fixed,options(2),undefined,align(fullIncome,bound));
                        if(shifted?.values){
                            const polished=polishSolution(highs,fullIncome,shifted);
                            if(polished.polished)fit=polished;
                        }
                    }
                }
                // If successive relaxations cannot staff their proposed sites,
                // repair the first pattern on the measured map. A nearby feasible
                // shift lets the full model price all competing recipes at once.
                if(!fit && !initialScope && !witness && firstProposal){
                    for(const name of firstProposal.activeRecipes)names.add(name);
                    await checkedCandidate(firstProposal);
                    if(best && bound.upper>best.objective*CURRENCY_GAP_FACTOR){
                        await repairModes(initialWitness.counts??initialWitness.continuous_site_counts);
                    }
                    firstProposal=null;
                    const repaired=best && await restoreCatalogue(highs,solveModel,fullIncome,best);
                    if(repaired){
                        fit=repaired;
                    }
                }
                const value=fit && sum(fullIncome.primary_objective,fit.values);
                if(fit && value>earned){witness=fit;earned=value;syncBestBoundUpper();}
            }
            if(witness && earned>0 && bound.upper>earned*CURRENCY_GAP_FACTOR && !(initialScope && jointFirst) && !bound.needsExactGap){
                // A relaxation can pick the right recipes but assign too many
                // sites to the wrong ones. Reallocate sites across the two
                // working shifts before widening the catalogue.
                const checked=await fitJoint(model,bound,witness.values,earned+1e-8,bestBoundUpper/CURRENCY_GAP_FACTOR+1e-7);
                if(checked?.polished){
                    const income=sum(fullIncome.primary_objective,checked.values);
                    if(income>earned){witness=checked;earned=income;syncBestBoundUpper();}
                }
            }
            }
            syncBestBoundUpper();
            const retryTarget=earned*CURRENCY_GAP_FACTOR;
            const willRetrySameScope=Boolean(
                (witness && earned>0 && bound.objective<=retryTarget && retryTarget<bestBoundUpper
                    && bound.upper>=earned-1e-7
                    && (proofOptions.incomeTarget==null || retryTarget>proofOptions.incomeTarget+1e-7))
                || (bound.needsExactGap && !useExactGap)
            );
            if(deferredPrimary && (willRetrySameScope || (witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR))){
                abortCtrl(deferredPrimary.ctrl);
                deferredPrimary=null;
            }
            if(deferredPrimary && !(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)){
                const prim=await deferredPrimary.promise;
                liveControllers.delete(deferredPrimary.ctrl);
                deferredPrimary=null;
                if(prim?.values)notePairRelax(prim.keys,prim.values);
                if(Number.isFinite(prim?.upper)){
                    recordBoundUpper(prim.upper);
                    syncBestBoundUpper();
                    bound=prim;
                    if(!(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)
                        && prim.values && canParallelRefining){
                        const primFit=await restoreCatalogue(highs,solveModel,fullIncome,prim);
                        const primObj=primFit?.polished ? sum(fullIncome.primary_objective,primFit.values) : -Infinity;
                        if(primFit && primObj>earned){witness=primFit;earned=primObj;syncBestBoundUpper();}
                        if(!(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)
                            && (!witness || !close(earned,prim.upper))){
                            const pCounts=activeSiteCounts(model,prim);
                            const alt=await refitCounts(pCounts,Math.max(earned>0?earned:0,primObj));
                            const altVal=alt && sum(fullIncome.primary_objective,alt.values);
                            if(alt && altVal>earned){witness=alt;earned=altVal;syncBestBoundUpper();}
                            if(!(witness && earned>0 && bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)){
                                const matFit=await refitFreeMaterial(pCounts,Math.max(earned>0?earned:0,primObj));
                                const matVal=matFit && sum(fullIncome.primary_objective,matFit.values);
                                if(matFit && matVal>earned){witness=matFit;earned=matVal;syncBestBoundUpper();}
                            }
                        }
                        if(witness && earned>0 && prim.upper>earned*CURRENCY_GAP_FACTOR && !prim.needsExactGap
                            && !(bestBoundUpper>=earned-1e-7 && bestBoundUpper<=earned*CURRENCY_GAP_FACTOR)){
                            const checked=await fitJoint(model,prim,witness.values,earned+1e-8,bestBoundUpper/CURRENCY_GAP_FACTOR+1e-7);
                            if(checked?.polished){
                                const income=sum(fullIncome.primary_objective,checked.values);
                                if(income>earned){witness=checked;earned=income;syncBestBoundUpper();}
                            }
                        }
                    }
                }
            }
            // Refitting the physical shift can raise the income we need to
            // certify. If that target now lies inside this model's open gap,
            // retry this same smaller scope at the higher target before adding
            // more recipe constraints.
            const abortSpec=()=>{
                if(!specJob)return;
                abortCtrl(specJob.ctrl);
                if(specJob.companion)abortCtrl(specJob.companion.ctrl);
                if(specJob.portfolio)abortCtrl(specJob.portfolio.ctrl);
                if(specJob.portfolio2)abortCtrl(specJob.portfolio2.ctrl);
                if(specJob.portfolio3)abortCtrl(specJob.portfolio3.ctrl);
                specJob=null;
            };
            const target=earned*CURRENCY_GAP_FACTOR;
            if(witness && earned>0 && bound.objective<=target && target<bestBoundUpper
                && bound.upper>=earned-1e-7
                && (proofOptions.incomeTarget==null || target>proofOptions.incomeTarget+1e-7)){
                if(initialScope){
                    abortSpec();
                    if(raceJob){abortCtrl(raceJob.ctrl);raceJob=null;}
                    const precise=await exactBound(model,{scope:[...proofScope],exact:true,relativeGap:CURRENCY_RELATIVE_GAP,exactGap:true,incomeTarget:target});
                    if(Number.isFinite(precise?.upper) && precise.upper>=Math.max(earned,bound.objective)-1e-7
                        && (precise.upper<bound.upper || bound.upper<earned-1e-7)){
                        bound={...bound,upper:precise.upper};
                        recordBoundUpper(precise.upper);
                    }
                }else{
                    abortSpec();
                    forceExactGap=true;
                    if(raceJob?.kind==='exactGap' && (raceJob.proofOptions.incomeTarget==null || target<=raceJob.proofOptions.incomeTarget+1e-7)){
                        pendingBound={model:raceJob.model,proofOptions:raceJob.proofOptions,extraLimits,
                            ctrl:raceJob.ctrl,promise:raceJob.promise};
                        raceJob=null;
                    }else if(raceJob){
                        abortCtrl(raceJob.ctrl);raceJob=null;
                    }
                    continue;
                }
            }
            if(witness && earned > 0 && bestBoundUpper >= earned - 1e-7 && bestBoundUpper <= earned*CURRENCY_GAP_FACTOR){
                closeWithWitness(bestBoundUpper);
                break;
            }
            if(bound.needsExactGap && !useExactGap){
                abortSpec();
                forceExactGap=true;
                if(raceJob?.kind==='exactGap'){
                    pendingBound={model:raceJob.model,proofOptions:raceJob.proofOptions,extraLimits,
                        ctrl:raceJob.ctrl,promise:raceJob.promise};
                    raceJob=null;
                }else if(raceJob){
                    abortCtrl(raceJob.ctrl);raceJob=null;
                }
                continue;
            }
            if(raceJob){abortCtrl(raceJob.ctrl);raceJob=null;}
            if(specJob){
                const tr=specJob.transition;
                proofScope.clear();
                for(const name of tr.nextScope)proofScope.add(name);
                relaxedBound=tr.nextRelaxed;
                flatRelaxedRounds=tr.nextFlat;
                prevBoundObj=tr.nextPrevObj;
                initialScope=false;
                round++;
                pendingBound={model:specJob.model,proofOptions:specJob.proofOptions,extraLimits:specJob.extraLimits,
                    ctrl:specJob.ctrl,promise:specJob.promise,companion:specJob.companion,portfolio:specJob.portfolio,portfolio2:specJob.portfolio2,portfolio3:specJob.portfolio3};
                continue;
            }
            const transition=computeTransition(model,bound,initialScope,round,relaxedBound,prevBoundObj,
                flatRelaxedRounds,proofScope,earned,incomeTarget,bestBoundUpper);
            if(transition.shouldStop)break;
            proofScope.clear();
            for(const name of transition.nextScope)proofScope.add(name);
            relaxedBound=transition.nextRelaxed;
            flatRelaxedRounds=transition.nextFlat;
            prevBoundObj=transition.nextPrevObj;
            initialScope=false;
            round++;
        }
        }finally{
            for(const ctrl of [...liveControllers])abortCtrl(ctrl);
        }
    }
    const generatedSites = !input.roster && !witnessSeed;
    let sitesAttempted=false;
    const priceSitePatterns=async()=>{
        sitesAttempted=true;
        fullIncome??=priority(fullPayload,currencyStage,currency);
        const solve=(model,settings)=>cachedEconomicBound(model,settings,localBound);
        let shared;
        if (workshopProof && compactSwitch && !input.season && !input.crop_variety
            && (!input.recipe_switching_relaxation || workshopProof.assignment !== undefined)) {
            const facilities=switchingWorkshops(input);
            if (facilities.length) {
                const broad={...input,recipe_switching_relaxation:true,
                    recipe_switching_facilities:facilities,recipe_switching_normal_only:false};
                const modelFor=(recipes,extraLimits,relaxReasons=false)=>priority(JSON.stringify({...broad,
                    always_running_recipes:recipes,
                    restrict_to_checked_recipes:false,
                    ...(!input.roster && recipes?.length ? {prune_slower_electric:true} : {}),
                    ...(extraLimits ? {recipe_site_limits:extraLimits} : {}),
                    ...(relaxReasons ? {relax_min_reasons:true} : {}),
                }),currencyStage,currency);
                shared=await fitWorkshopIncome(highs,workshopProof,fullIncome,modelFor,solve);
            }
        }
        const r0=siteRound0Job;
        siteRound0Job=null;
        const isStepB = Boolean((skipStaffingRefine || activeInput.roster) && (activeInput.level_up || activeInput.level_up_preview));
        const relaxFast = Boolean(activeInput.relax_pair_coverage && (skipStaffingRefine || activeInput.roster));
        const knownUpper = Number.isFinite(workshopProof?.upper) ? Math.min(upper, workshopProof.upper) : upper;
        siteSearch=shared ?? await searchProductionSites(highs,raw,fullIncome,scopedModel,solve,
            {relativeGap: isStepB ? 0.005 : CURRENCY_RELATIVE_GAP, initialFloor:best?.objective??0, initialUpper:knownUpper,
                initialRound0:r0, maxNodesCap: relaxFast ? 256 : null,
                stopOnDualStall:Boolean(isStepB || relaxFast)});
        if(r0 && !r0.ctrl.signal.aborted)r0.ctrl.abort();
        if (siteSearch) {
            if (siteSearch.best) {
                const candidate=siteSearch.best;
                remember(candidate.keys,candidate.values,candidate.objective);
                for (const name of candidate.activeRecipes) names.add(name);
            }
            ceilings.push(siteSearch.upper);
            upper=Math.min(upper,siteSearch.upper);
        }
    };
    const isStepBRoster = Boolean(!dispatched && activeInput.roster && (activeInput.level_up || activeInput.level_up_preview));
    const isMultiStageRoster = Boolean(skipStaffingRefine && !dispatched && activeInput.roster);
    const stepBGapFactor = isStepBRoster ? 1.01 : (isMultiStageRoster ? 1.003 : CURRENCY_GAP_FACTOR);
    if (generatedSites && !input.season && workshopProof && compactSwitch) await priceSitePatterns();
    const siteSearchClosed = siteSearch && best && siteSearch.upper <= best.objective * stepBGapFactor + 1e-7;
    if (!siteSearchClosed) {
        const initialModel=scope.length ? priority(payloadFor(scope),currencyStage,currency) : raw;
        const discovery=scope.length>0 && !witnessSeed;
        const masterOptions={seed:witnessSeed,scope,timeLimit:discovery?3:2,discovery};
        let pendingCtrl = !skipCoinProof && !priceSitesFirst && !generatedSites && evaluateBound ? new AbortController() : null;
        let pending = pendingCtrl ? {model:initialModel,result:bound(initialModel,{...masterOptions,signal:pendingCtrl.signal})} : null;
        const startCounts=()=>{countJob??=evaluateCounts(raw,countOptions);};
        // With measured shares the strict master can settle the income stage on
        // its first solve. Try its actual staffing before searching alternative
        // building counts or fixing plots from the provisional map.
        let measuredClosed=false, nextBound=null;
        if(witnessSeed && dispatched && scope.length){
            const measuredBound=pending?await pending.result:await bound(initialModel,masterOptions);
            pending={model:initialModel,result:measuredBound};
            if(measuredBound?.values && Number.isFinite(measuredBound.upper)){
                notePairRelax(initialModel.variable_keys,measuredBound.values);
                for(const name of measuredBound.activeRecipes)names.add(name);
                await checkedCandidate(measuredBound);
                measuredClosed=best && close(best.objective,measuredBound.upper);
                if(measuredClosed){
                    ceilings.push(measuredBound.upper);
                    upper=Math.min(upper,measuredBound.upper);
                }else if(evaluateBound){
                    const next=suggestEconomicScope(initialModel,measuredBound.values,scope);
                    if(next.length>scope.length){
                        const model=scopedModel(next);
                        nextBound={model,scope:next,result:bound(model,{seed:best??witnessSeed,scope:next,timeLimit:5})};
                    }
                }
            }
        }
        if(!measuredClosed && evaluateCounts)startCounts();
        if(witnessSeed && !measuredClosed){
            await checkedCandidate(witnessSeed);
            if(!best)await checkedCandidate(witnessSeed,true,raw);
            await repairModes(initialWitness.counts??initialWitness.continuous_site_counts);
            if(dispatched&&(!best||oldCurrency>best.objective*CURRENCY_GAP_FACTOR)){
                const measured=await measuredProductionShift({modelFor:scope=>priority(payloadFor(scope),currencyStage,currency),
                    counts:initialWitness.counts??initialWitness.continuous_site_counts,checked:witnessNames,seed:witnessSeed,solveModel,highs});
                if(measured){
                    for(const name of measured.checked)names.add(name);
                    // This search already used the complete catalogue; retain its
                    // alternative even if a compact candidate provisionally wins.
                    remember(measured.keys,measured.values,measured.objective);
                }
            }
        }
        if(!measuredClosed){
            const counts=countJob?await countJob:economicRecipeCounts(highs,raw,countOptions);
            // economicRecipeCounts is a valid relaxation of the whole-site model.
            // If it proves infeasible while an unrefined LP pace ceiling is active,
            // bail immediately so tryPriorityPlanOnce refines the integer pace.
            if(counts?.infeasible && (paceProof.refine || paceProof.refinePrefix)){
                if(siteRound0Job && !siteRound0Job.ctrl.signal.aborted)siteRound0Job.ctrl.abort();
                return null;
            }
            if(counts?.size&&economicCountNeighborhood){
                const allowed=new Set(counts.keys());
                for(const name of allowed)names.add(name);
                const compact=priority(payloadFor(allowed,true,counts),currencyStage,currency);
                // This dual bound prices all building patterns. When this
                // particular pattern falls short, still test its feasible income.
                const target=(counts.upper??0)/(isStepBRoster && input.map_dispatch_pending && !dispatched ? stepBGapFactor : CURRENCY_GAP_FACTOR);
                const nGap=skipCoinProof ? 0.01 : 0;
                const makeLocal=(upperOnly,floor)=>{
                    const local=economicCountNeighborhood(highs,compact,counts,floor,{upperOnly});
                    if(!local || (floor>0 && excludesIncomeFloor(highs,local,floor)))return null;
                    if(best && Number.isFinite(local.localIncomeUpper) && local.localIncomeUpper<=best.objective+1e-8)return null;
                    return local;
                };
                const nbOpts=skipCoinProof ? {time_limit:2,mip_rel_gap:nGap,mip_heuristic_run_feasibility_jump:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25,mip_detect_symmetry:false} : {time_limit:2,mip_rel_gap:nGap};
                let hit=null, hitObj=-Infinity, upperFallback=null;
                const considerHit=(found,foundLocal)=>{
                    if(!found?.values)return;
                    const obj=sum(compact.primary_objective,found.values);
                    if(!hit || obj>hitObj+1e-7){hit={found,foundLocal};hitObj=obj;}
                };
                const upperZero=makeLocal(true,0);
                const exactZero=makeLocal(false,0);
                let upperRes=null, exactRes=null;
                if(upperZero && exactZero && evaluateSolve && !skipCoinProof){
                    const exactCtrl=new AbortController();
                    const exactJob=evaluateSolve(exactZero,{time_limit:2,mip_rel_gap:nGap,signal:exactCtrl.signal});
                    upperRes=await solveModel(upperZero,nbOpts);
                    const upperObj=upperRes?.values ? sum(compact.primary_objective,upperRes.values) : -Infinity;
                    if(target>0 && upperObj>=target-1e-7){
                        exactCtrl.abort();
                        considerHit(upperRes,upperZero);
                    }else{
                        exactRes=await exactJob;
                        if(exactRes?.values){
                            considerHit(exactRes,exactZero);
                            if(upperRes?.values && upperObj>hitObj+1e-7)upperFallback={found:upperRes,foundLocal:upperZero,obj:upperObj};
                        }else{
                            considerHit(upperRes,upperZero);
                        }
                    }
                }else{
                    if(upperZero){
                        upperRes=await solveModel(upperZero,nbOpts);
                        const upperObj=upperRes?.values ? sum(compact.primary_objective,upperRes.values) : -Infinity;
                        if(skipCoinProof || !exactZero || (target>0 && upperObj>=target-1e-7)){
                            considerHit(upperRes,upperZero);
                        }else{
                            exactRes=await solveModel(exactZero,nbOpts);
                            if(exactRes?.values){
                                considerHit(exactRes,exactZero);
                                if(upperRes?.values && upperObj>hitObj+1e-7)upperFallback={found:upperRes,foundLocal:upperZero,obj:upperObj};
                            }else{
                                considerHit(upperRes,upperZero);
                            }
                        }
                    }else if(exactZero){
                        exactRes=await solveModel(exactZero,nbOpts);
                        considerHit(exactRes,exactZero);
                    }
                }
                if(!skipCoinProof && target>0 && (!hit || hitObj<target-1e-7) && !(upperFallback && upperFallback.obj>=target-1e-7)){
                    if(upperRes && !upperRes.proven){
                        const upperTarget=makeLocal(true,target);
                        if(upperTarget)considerHit(await solveModel(upperTarget,nbOpts),upperTarget);
                    }
                    if(hitObj<target-1e-7 && exactRes && !exactRes.proven){
                        const exactTarget=makeLocal(false,target);
                        if(exactTarget)considerHit(await solveModel(exactTarget,nbOpts),exactTarget);
                    }
                }
                if(hit){
                    const fit=polishSolution(highs,hit.foundLocal,hit.found);
                    const fitObj=fit?.polished ? sum(compact.primary_objective,fit.values) : NaN;
                    if(fit?.polished && Number.isFinite(fitObj)){
                        remember(compact.variable_keys,fit.values,fitObj);
                    }else{
                        await checkedCandidate({keys:compact.variable_keys,values:fit.values},true,compact);
                    }
                }
                if(upperFallback && (!best || upperFallback.obj>best.objective+1e-7)){
                    const fit=polishSolution(highs,upperFallback.foundLocal,upperFallback.found);
                    const fitObj=fit?.polished ? sum(compact.primary_objective,fit.values) : NaN;
                    if(fit?.polished && Number.isFinite(fitObj)){
                        remember(compact.variable_keys,fit.values,fitObj);
                    }
                }
                if(Number.isFinite(counts.upper)){ceilings.push(counts.upper);upper=Math.min(upper,counts.upper);}
            }
        }
        // An independently priced building pattern may already meet the
        // preliminary income tolerance. The full catalogue and measured map
        // are still checked below and in the dispatch pass.
        // If crop reservations leave the proposed building counts infeasible,
        // search alternative site patterns before repairing the relaxed rates.
        if (generatedSites && !skipCoinProof && best && Number.isFinite(upper) && upper > best.objective * CURRENCY_GAP_FACTOR) {
            await repairModes();
            if (upper > best.objective * CURRENCY_GAP_FACTOR) await checkedCandidate(best, false);
        }
        if(generatedSites && (!best || upper>best.objective*CURRENCY_GAP_FACTOR) && !sitesAttempted) await priceSitePatterns();
        if(siteRound0Job){
            if(!siteRound0Job.ctrl.signal.aborted)siteRound0Job.ctrl.abort();
            siteRound0Job=null;
        }
        const preparingMap=priceSitesFirst && input.map_dispatch_pending && best;
        // Seasonal plots reserve crew time across workshops. Try moving the
        // existing crew between recipes before changing their building counts.
        const crewSeed=preparingMap && hasSeasonCropMinimums(input) && upper>best.objective*CURRENCY_GAP_FACTOR ? best : null;
        let shortFit=false;
        let repairedPreparing=false;
        if(crewSeed && evaluateSolve){
            const idlePrep=prepareIdleWorkshop();
            const repairPrep=prepareRepairModes();
            const idleCtrl=idlePrep ? new AbortController() : null;
            const repairCtrl=repairPrep ? new AbortController() : null;
            const idleJob=idlePrep ? evaluateSolve(idlePrep.fixedLocal??idlePrep.local,{...options(1.5),signal:idleCtrl.signal}) : null;
            const repairJob=repairPrep && (!idlePrep || parallelWorkers>=2)
                ? evaluateSolve(repairPrep.local,{...options(1.5),signal:repairCtrl.signal}) : null;
            try{
                await checkedCandidate(crewSeed,false);
                if(best!==crewSeed){
                    idleCtrl?.abort();
                    repairCtrl?.abort();
                    shortFit=preparingMap && upper>best.objective*CURRENCY_GAP_FACTOR && await fitIdleWorkshop();
                }else if(upper<=best.objective*CURRENCY_GAP_FACTOR){
                    idleCtrl?.abort();
                    repairCtrl?.abort();
                }else{
                    if(idleJob){
                        const idleFirst=await idleJob;
                        shortFit=await finishIdleWorkshop(idlePrep,idleFirst);
                    }
                    if(shortFit){
                        repairCtrl?.abort();
                    }else if(upper>best.objective*CURRENCY_GAP_FACTOR){
                        if(repairJob){
                            applyRepairModes(repairPrep,await repairJob);
                        }else if(repairPrep){
                            await repairModes();
                        }
                        repairedPreparing=true;
                        if(best!==crewSeed)await checkedCandidate(best,false);
                    }else{
                        repairCtrl?.abort();
                    }
                }
            }finally{
                if(idleCtrl && !idleCtrl.signal.aborted)idleCtrl.abort();
                if(repairCtrl && !repairCtrl.signal.aborted)repairCtrl.abort();
            }
        }else{
            if(crewSeed)await checkedCandidate(crewSeed,false);
            shortFit=preparingMap && upper>best.objective*CURRENCY_GAP_FACTOR && await fitIdleWorkshop();
            if(!shortFit && preparingMap && (!crewSeed || best===crewSeed) && upper>best.objective*CURRENCY_GAP_FACTOR){
                await repairModes();
                repairedPreparing=true;
                if(best!==crewSeed)await checkedCandidate(best,false);
            }
        }
        let pricedWithinGap = (skipCoinProof && Boolean(best))
            || ((!dispatched || priceSitesFirst || generatedSites) && best && upper >= best.objective-1e-7
                && upper <= best.objective*stepBGapFactor);
        // When economicRecipeCounts already proved a tight upper bound (within 1.5% of best)
        // on an initial roster solve, try cheap local repair/check BEFORE paying for a 3s
        // full-model discovery bound.
        let preRepaired = false, preCheckedBest = null;
        if (!measuredClosed && !preparingMap && !pricedWithinGap && !dispatched && !witnessSeed
            && activeInput.roster && best && Number.isFinite(upper) && upper <= best.objective * 1.05) {
            await repairModes();
            preRepaired = true;
            if (best && upper > best.objective * stepBGapFactor) {
                preCheckedBest = best;
                await checkedCandidate(best, false);
            }
            pricedWithinGap = Boolean(best && upper >= best.objective - 1e-7 && upper <= best.objective * stepBGapFactor);
        }
        if ((measuredClosed || preparingMap || pricedWithinGap) && pendingCtrl && !pendingCtrl.signal.aborted) {
            pendingCtrl.abort();
            pending = null;
        }
        if (!skipCoinProof && !shortFit && !repairedPreparing && !preRepaired && ((preparingMap && !pricedWithinGap) || (!preparingMap && priceSitesFirst && pricedWithinGap)) && !close(upper,best.objective)) await repairModes();
        if (!skipCoinProof && generatedSites && pricedWithinGap && best && !close(upper,best.objective)) {
            await checkedCandidate(best,false);
            if (!close(upper,best.objective)) await repairModes();
        }
        let prevRoundUpper = upper;
        let prevRoundBest = best?.objective ?? -Infinity;
        for(let round=0;!measuredClosed && !preparingMap && !pricedWithinGap && round<3;round++){
            const model=pending?.model??(round?scopedModel(scope):initialModel);
            const roundOpts = round
                ? {seed:best??witnessSeed,scope,timeLimit:5,
                    ...(!dispatched && activeInput.roster && best && upper > best.objective * stepBGapFactor
                        ? {incomeTarget: best.objective * stepBGapFactor, relativeGap: stepBGapFactor - 1,
                            ...(round === 2 && upper <= best.objective * 1.02 ? {maxNodes: 32} : {})}
                        : {})}
                : masterOptions;
            const result=pending?await pending.result:await bound(model,roundOpts);
            pending=null;
            if(Number.isFinite(result?.upper)){ceilings.push(result.upper);upper=Math.min(upper,result.upper);}
            if(result?.values){
                notePairRelax(result.keys,result.values);
                for(const n of result.activeRecipes)names.add(n);
            }
            const nearFloorOnly=best&&upper-best.objective<=1e-6*Math.max(1,best.objective);
            const required=new Set(scope);
            if(!nearFloorOnly)for(const name of Object.keys(input.season_crop_minimums??{}))required.add(name);
            for(const name of result?.activeRecipes??[])if(priorSales.has(name))required.add(name);
            const next=result?.values?suggestEconomicScope(model,result.values,required,{nearFloorOnly}):scope;
            if(evaluateBound&&dispatched&&round<2&&(!best||!close(upper,best.objective))
                &&next.length>scope.length){
                if(nextBound && next.length===nextBound.scope.length && next.every((name,i)=>name===nextBound.scope[i])){
                    pending=nextBound;
                }else{
                    const narrowed=scopedModel(next);
                    pending={model:narrowed,result:bound(narrowed,{seed:best??witnessSeed,scope:next,timeLimit:5})};
                }
                nextBound=null;
            }
            if(result?.values)await checkedCandidate(result);
            if(!witnessSeed&&!round&&best&&!close(best.objective,upper)&&(!preRepaired||best!==preCheckedBest))await repairModes();
            if((!best || upper-best.objective>(dispatched?1e-7:CURRENCY_RELATIVE_GAP*best.objective))&&round===0&&(best!==preCheckedBest))await checkedCandidate(best??result??witnessSeed,false);
            if(best&&close(upper,best.objective))break;
            if(skipCoinProof && best)break;
            if(nearFloorOnly&&next.length===scope.length)break;
            if(!dispatched&&best&&upper<=best.objective*stepBGapFactor)break;
            if(isStepBRoster && best && upper<=best.objective*1.02)break;
            if(isStepBRoster && round>=1 && best && Number.isFinite(prevRoundUpper) && upper >= prevRoundUpper*0.999)break;
            if(!dispatched && activeInput.roster && round>=1 && best && Number.isFinite(prevRoundUpper)
                && upper >= prevRoundUpper*0.9995 && best.objective <= prevRoundBest+1e-7 && upper <= best.objective*1.005)break;
            prevRoundUpper = upper;
            prevRoundBest = best?.objective ?? -Infinity;
            // Crop reservations often close on the first pricing round. If they
            // leave a material gap, price complete site patterns before widening.
            if(!round && generatedSites && !sitesAttempted){
                await priceSitePatterns();
                if(best && upper<=best.objective*stepBGapFactor)break;
            }
            if(!result?.values || (round&&next.length===scope.length))break;
            scope=next;
        }
    }
    if(!best || !Number.isFinite(upper))return null;
    const usesPairRelax=(keys,values)=>Boolean(activeInput.relax_pair_coverage && keys?.some((key,i)=>key.startsWith('pair_relax:') && values[i]>0.5));
    let restored=null;
    if(skipCoinProof && best && !usesPairRelax(best.keys,best.values) && best.keys?.length){
        const bestInNames=best.keys.every((k,i)=>{
            if(!(best.values[i]>1e-10) || !k.startsWith('rate:'))return true;
            return names.has(k.slice(5).replace(/#\d+$/,'').split('__')[0]);
        });
        if(bestInNames){
            const compatible=ceilings.filter(ceiling=>ceiling>=best.objective-1e-7);
            if(compatible.length || !ceilings.length){
                if(compatible.length)upper=Math.max(best.objective,Math.min(...compatible));
                restored={keys:best.keys,values:best.values,objective:best.objective};
            }
        }
    }
    if(!restored){
        fullIncome ??= priority(fullPayload,currencyStage,currency);
        for(const candidate of contenders.sort((a,b)=>b.objective-a.objective)){
            const actual=verifiedIncomeValues && candidate.values===verifiedIncomeValues && !usesPairRelax(fullIncome.variable_keys,candidate.values)
                ? candidate : await restoreCatalogue(highs,solveModel,fullIncome,candidate);
            if(!actual?.values)continue;
            const objective=sum(fullIncome.primary_objective,actual.values);
            const compatible=ceilings.filter(ceiling=>ceiling>=objective-1e-7);
            if(!compatible.length)continue;
            upper=Math.max(objective,Math.min(...compatible));
            restored={keys:fullIncome.variable_keys,values:actual.values,objective};
            break;
        }
    }
    if(!restored)return null;
    notePairRelax(restored.keys,restored.values);
    if(usesPairRelax(restored.keys,restored.values)){
        // Pass 1's dual bound from relax_pair_coverage=true is a valid global
        // upper bound for exact pair coverage. Lift the primal shift directly
        // onto the exact pair model to avoid repeating the bound loop.
        const exactInput={...activeInput,relax_pair_coverage:false};
        const exactFullPayload=JSON.stringify({...exactInput,always_running_recipes:undefined,restrict_to_checked_recipes:false});
        const exactFullIncome=priority(exactFullPayload,currencyStage,currency);
        const acceptExact=(actual)=>{
            if(!actual?.values)return null;
            const exactObj=sum(exactFullIncome.primary_objective,actual.values);
            const compatible=ceilings.filter(ceiling=>ceiling>=exactObj-1e-7);
            if(!compatible.length)return null;
            const exactUpper=Math.max(exactObj,Math.min(...compatible));
            if(!skipCoinProof && exactUpper>exactObj*stepBGapFactor)return null;
            return {actual,exactObj,exactUpper};
        };
        let accepted=exactFullIncome?.lp?acceptExact(await restoreCatalogue(highs,solveModel,exactFullIncome,restored)):null;
        if(!accepted && exactFullIncome?.lp){
            accepted=acceptExact(await restoreCatalogue(highs,solveModel,exactFullIncome,restored,{fixRates:false}));
        }
        if(!accepted)return null;
        const {actual:exactActual,exactObj,exactUpper}=accepted;
        activeInput=exactInput;
        payloadFor=(scope,restricted=false,counts)=>JSON.stringify({...activeInput,always_running_recipes:[...scope],
            recipe_site_limits:counts && Object.fromEntries(counts),restrict_to_checked_recipes:restricted});
        relaxed=payloadFor([]);
        fullPayload=exactFullPayload;
        fullIncome=exactFullIncome;
        upper=exactUpper;
        restored={keys:exactFullIncome.variable_keys,values:exactActual.values,objective:exactObj};
    }
    best=restored;
    // The provisional map will be measured and solved again. On the final
    // map, compare the restored shift against this map's own income ceiling.
    const routeDraft=input.map_dispatch_pending && input.roster && !dispatched && !initialWitness;
    let needsWiderSearch=!routeDraft && !skipCoinProof && upper>best.objective*stepBGapFactor;
    // The wider search can start with this shift once all remaining
    // priorities and the full catalogue have been checked below.
    if(needsWiderSearch && !onIncumbent)return null;
    const income=best.objective;
    bounds.push([stageKey(currency,currencyStage),upper]);
    stage.floors.push([currency,income]);
    let payload,localIncome,seed=best,materialPace=null,materialWork=null,last,materialNote=null,specRefined=null;
    const minRate=Math.max(income,Number.isFinite(initialWitness?.rate_per_second)?initialWitness.rate_per_second:0);
    const sf=specFinish ? await specFinish.promise : null;
    const specMatched=Boolean(sf && verifiedIncomeValues && sf.snapWitness.values===verifiedIncomeValues
        && Math.abs(income-sf.snapEarned)<=1e-9
        && names.size===sf.initNames.size && [...names].every(n=>sf.initNames.has(n)));
    if(specMatched){
        for(const n of sf.sNames)names.add(n);
        for(const b of sf.sBounds)bounds.push(b);
        stage.floors.splice(0,stage.floors.length,...sf.sStage.floors);
        if(sf.sStage.pace!=null)stage.pace=sf.sStage.pace;
        if(sf.sStage.material_pace!=null)stage.material_pace=sf.sStage.material_pace;
        payload=sf.sPayload;
        localIncome=sf.sLocalIncome;
        materialPace=sf.sMatPace;
        materialWork=sf.sMatWork;
        materialNote=sf.sMatNote;
        last=sf.sLast;
        specRefined=sf.sRefined;
    }else{
    // Each lower material goal may need another level of the upgrade chain,
    // including a formula that did not earn currency in the income plan.
    for(const [,name,facility] of raw.recipe_options){
        if(facility==='Woodworking Bench'||facility==='Chimney Kiln')names.add(name);
    }
    payload=payloadFor(names,true);
    localIncome=priority(payload,currencyStage,currency);
    // Each lower priority is optimized with the previous objective floors.
    // Restricted search can provide a feasible value but never a global bound.
    if(!(skipCoinProof && skipStaffingRefine)){
    for(const key of priorities.slice(pos+1)){
        const all=priority(relaxed,stage,key);
        if(!all.lp&&key==='level_up')continue;
        if(!all.lp)return null;
        // Include recipes active in the relaxed priority optimum (as well as
        // dedicated producer facilities for this target) so priorities after
        // currency are not forced to zero when their recipes were unused in coins.
        const added=[];
        const ceiling=priorityCeiling(highs,all,key,model=>{
            const sol=model.getSolution()?.colValue;
            if(!sol)return;
            const rateByCol=new Map(all.recipe_options.map(([v,name])=>[v,name]));
            for(let i=0;i<sol.length;i++){
                if(sol[i]<=1e-9)continue;
                const v=Number(model.getColName(i).slice(1));
                const name=rateByCol.get(v);
                if(name && !names.has(name)){names.add(name);added.push(name);}
            }
        });
        for(const [,name,facility] of raw.recipe_options){
            if((key==='aniimo_exp' && facility==='Dance Pad Polisher')
                || (key==='aniipods' && facility==='Aniipod Maker')
                || ((key==='Wood Blocks' || key==='level_up') && facility==='Woodland')
                || ((key==='Mineral Sand' || key==='level_up') && facility==='Mine')){
                if(!names.has(name)){names.add(name);added.push(name);}
            }
        }
        if(added.length){
            payload=payloadFor(names,true);
            localIncome=priority(payload,currencyStage,currency);
        }
        const checked=priority(payload,stage,key),local=keepRawIncome(restrict(checked,names),localIncome,income);
        if(!local)return null;
        const warm=align(local,seed);
        let fit=await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
        if(!fit?.values||!close(sum(checked.primary_objective,fit.values),ceiling)){
            let skipAlt=false;
            if(fit?.values && highs?.solve && local.lp){
                const fitObj=sum(checked.primary_objective,fit.values);
                const lpSol=highs.solve(local.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
                if(lpSol.Status==='Optimal' && lpSol.ObjectiveValue<=fitObj+1e-8)skipAlt=true;
            }
            if(!skipAlt){
                const alternative=await solveModel(local,{...options(2),mip_heuristic_run_rens:false,mip_allow_restart:false,mip_heuristic_run_root_reduced_cost:false,mip_max_start_nodes:25,mip_heuristic_run_rins:false,mip_heuristic_run_feasibility_jump:false,mip_pscost_minreliable:2},undefined,fit?.values??warm);
                if(alternative?.values&&(!fit?.values||sum(checked.primary_objective,alternative.values)>sum(checked.primary_objective,fit.values)))fit=alternative;
            }
        }
        if(!fit?.values)return null;
        const objective=sum(checked.primary_objective,fit.values);
        const prior=initialWitness?.success?new Map(oldGoals?.floors??[]).get(key):null;
        if(Number.isFinite(prior)&&objective+1e-8<prior&&Number.isFinite(oldCurrency)&&income<=oldCurrency+1e-7)return null;
        if(Number.isFinite(ceiling))bounds.push([stageKey(key,stage),ceiling]);
        if(key==='level_up'){if(objective>1e-9)stage.pace=objective;}
        else stage.floors.push([key,objective]);
        seed={keys:checked.variable_keys,values:fit.values};
    }
    }
    const canWork=raw.recipe_options.some(([, ,facility])=>facility==='Woodworking Bench'||facility==='Chimney Kiln');
    const needsStock=canWork&&!stage.pace&&input.level_up_preview?.cost?.some(([key,amount])=>key!==currency&&amount>
        (input.level_up_preview.stock??[]).filter(([name])=>name===key).reduce((total,[,n])=>total+n,0));
    const work=canWork&&(input.maximize_material_work??!input.fixed_homeland);
    const finalStage=async (request)=>{
        const p=exact(payload,request);
        if(!p.lp)return null;
        let local=keepRawIncome(restrict(p,names),localIncome,minRate);
        if(!local)return null;
        const paceColumn=p.variable_keys.indexOf('material_pace#0');
        const target=request.maximize_upgrade_materials&&paceColumn>=0?[[paceColumn,1]]:p.primary_objective;
        // The map's measured travel can change which material scores are
        // attainable. Only a completed plan supplies a comparable minimum.
        const retained=!initialWitness?.success?null:request.maximize_material_work?oldScores?.material_work:request.maximize_upgrade_materials?oldScores?.material_pace:null;
        if(retained>0&&income<=oldCurrency+1e-7&&target?.length) {
            local=addRows(local,[' retain_material: '+expression(target)+' >= '+(retained-1e-7)]);
        }
        const warm=align(p,seed);
        const freeMaterial=Boolean(request.maximize_material_work || request.maximize_upgrade_materials);
        const commitments=freeMaterial ? (local.material_fixed?.map(v=>` material_commit_${v}: x${v} = ${Math.round(warm[v])}`)??[]) : [];
        const committed=commitments.length?addRows(local,commitments):fixPhysical(local,warm);
        let fixedSeed=null,r=null,ceiling=null,polished=null;
        const draftMaterial=routeDraft && request.maximize_material_work && commitments.length && target?.length;
        // Seasonal reservations can distinguish shifts with the same output
        // through their climate crew. Retain that staffing tie-break.
        const finishAtCeiling=draftMaterial && !hasSeasonCropMinimums(input);
        if(draftMaterial && seed===best) {
            fixedSeed=await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
            if(fixedSeed?.values){
                ceiling=priorityCeiling(highs,productionObjective(committed),'material_work');
                if(Number.isFinite(ceiling) && Math.abs(sum(target,fixedSeed.values)-ceiling)<=1e-9)r=fixedSeed;
            }
        }
        const settings=options(commitments.length?2:1);
        if(!r && finishAtCeiling){
            ceiling??=priorityCeiling(highs,productionObjective(committed),'material_work');
            if(Number.isFinite(ceiling)){
                r=await solveModel(committed,{...settings,primaryCeiling:ceiling},undefined,warm);
                if(r?.atPrimaryCeiling){
                    const checked=polishSolution(highs,local,r);
                    if(checked.polished && Math.abs(sum(target,checked.values)-ceiling)<=1e-9)polished=checked;
                    else r=null;
                }
            }
        }
        if(!r)r=await solveModel(committed,settings,undefined,warm);
        if(r?.values && request.maximize_upgrade_materials && target?.length && sum(target,r.values)<=1e-9){
            if(!r.proven){
                const mpCeiling=priorityCeiling(highs,productionObjective(committed),'material_pace');
                if(Number.isFinite(mpCeiling) && mpCeiling>1e-8){
                    const positiveCommitted=addRows(committed,[' positive_material_pace: '+expression(target)+' >= '+Math.min(1e-5,mpCeiling*0.01)]);
                    const deeper=await solveModel(positiveCommitted,options(6));
                    if(deeper?.values && sum(target,deeper.values)>sum(target,r.values))r=deeper;
                }
            }
            if(sum(target,r.values)<=1e-9 && commitments.length){
                const localCeiling=priorityCeiling(highs,productionObjective(local),'material_pace');
                if(Number.isFinite(localCeiling) && localCeiling>1e-8){
                    const positive=addRows(local,[' positive_material_pace: '+expression(target)+' >= '+Math.min(1e-5,localCeiling*0.01)]);
                    const alt=await solveModel(positive,options(8));
                    if(alt?.values && sum(target,alt.values)>sum(target,r.values))r=alt;
                }
            }
        }
        if(!r?.values && commitments.length)r=fixedSeed??await solveModel(fixPhysical(local,warm),options(1),undefined,warm);
        if(!r?.values)r=await solveModel(local,options(2),undefined,warm);
        if(!r?.values)return null;
        r=polished??polishSolution(highs,local,r);
        seed={keys:p.variable_keys,values:r.values};
        last={request,local,p,r};
        return target?.length?sum(target,r.values):r.objective;
    };
    if(!(skipCoinProof && skipStaffingRefine) && needsStock){
        materialPace=await finalStage({...stage,maximize_upgrade_materials:true});
        if(materialPace==null)return null;
        stage.material_pace=materialPace;
    }
    if(!(skipCoinProof && skipStaffingRefine) && work){
        materialWork=await finalStage({...stage,maximize_material_work:true});
        if(materialWork==null){
            // A feasible earlier material-pace or income shift survives a
            // timeout while filling the remaining bench and kiln hours.
            if(!last&&await finalStage(stage)==null)return null;
            materialNote='unavailable';
        } else materialNote='unproven';
    }else if(!last&&await finalStage(stage)==null)return null;
    }
    if(initialWitness?.success&&oldScores?.material_pace!=null&&materialPace+1e-8<oldScores.material_pace&&income<=oldCurrency+1e-7)return null;
    if(initialWitness?.success&&oldScores?.material_work!=null&&materialWork+1e-8<oldScores.material_work&&income<=oldCurrency+1e-7)return null;
    const {request}=last;
    let p=null, finalPayload=null, final=null, plan=null, fastVerified=false;
    if(skipStaffingRefine && skipCoinProof && input.roster && last.p && last.r?.values && !request.maximize_material_work){
        const sPlan=JSON.parse(pkg.exact_plan(payload,JSON.stringify(request),
            JSON.stringify({values:last.r.values,proven:false,bound:upper,verify_only:true})));
        if(sPlan.success && Number.isFinite(sPlan.rate_per_second)
            && sPlan.rate_per_second+1e-7>=minRate && sPlan.rate_per_second<=upper+1e-7
            && !active(last.p,last.r.values).some(name=>!names.has(name))){
            let needsExactClimate=false;
            if(activeInput.relax_pair_coverage){
                const tempModes=new Set((sPlan.environment_assignments??[])
                    .map(a=>a.mode).filter(m=>m==='Warm'||m==='Scorching'||m==='Cool'||m==='Freeze'));
                const pools=last.p.staffing_pools??[];
                const reserveHF=pools.some(pool=>pool.reserve && pool.anchors.some(v=>
                    last.p.variable_keys[v]?.startsWith('staff:Heat Furnace:') && last.r.values[v]>0.5));
                const reserveCU=pools.some(pool=>pool.reserve && pool.anchors.some(v=>
                    last.p.variable_keys[v]?.startsWith('staff:Cooling Unit:') && last.r.values[v]>0.5));
                const hasOwnedCU=pools.some(pool=>!pool.reserve && pool.anchors.some(v=>
                    last.p.variable_keys[v]?.startsWith('staff:Cooling Unit:')));
                const hasOwnedHF=pools.some(pool=>!pool.reserve && pool.anchors.some(v=>
                    last.p.variable_keys[v]?.startsWith('staff:Heat Furnace:')));
                needsExactClimate=tempModes.size>=3 || (reserveHF && hasOwnedCU) || (reserveCU && hasOwnedHF);
            }
            if(!needsExactClimate){
                p=last.p;
                finalPayload=payload;
                final=last.r;
                plan=sPlan;
                fastVerified=true;
            }else{
                const allowExactEnv=!activeInput.roster && activeInput.relax_env_coverage!==false && !Object.values(activeInput.season_crop_minimums||{}).some(c=>c>0);
                const exactScopedPayload=JSON.stringify({...JSON.parse(payload),relax_pair_coverage:false,...(allowExactEnv ? {relax_env_coverage:true} : {})});
                const exactScopedP=exact(exactScopedPayload,request);
                if(exactScopedP?.lp && exactScopedP.variable_keys?.some(k=>k.startsWith('pair:'))){
                    const byKey=new Map(last.p.variable_keys.map((k,i)=>[k,last.r.values[i]]));
                    const oldExtras=last.p.variable_keys.flatMap((k,i)=>k.startsWith('extra#')?[i]:[]);
                    const newExtras=exactScopedP.variable_keys.flatMap((k,i)=>k.startsWith('extra#')?[i]:[]);
                    const extraShift=oldExtras.length-newExtras.length;
                    const aligned=exactScopedP.variable_keys.map(k=>byKey.get(k)??0);
                    if(extraShift>=0){
                        for(let i=0;i<newExtras.length;i++){
                            aligned[newExtras[i]]=last.r.values[oldExtras[i+extraShift]];
                        }
                    }
                    const exactAudit=(values,summaryOnly=false)=>JSON.parse(pkg.exact_plan(exactScopedPayload,JSON.stringify(request),
                        JSON.stringify({values,proven:false,bound:upper,verify_only:true,summary_only:summaryOnly})));
                    const baseExact=exactAudit(aligned,true);
                    if(baseExact.success){
                        const baseSol={...last.r,values:aligned};
                        const checked=exactAudit(aligned);
                        if(checked.success && keepsProduction(sPlan,checked)
                            && Number.isFinite(checked.rate_per_second)
                            && checked.rate_per_second+1e-7>=minRate && checked.rate_per_second<=upper+1e-7
                            && !active(exactScopedP,aligned).some(name=>!names.has(name))){
                            p=exactScopedP;
                            finalPayload=exactScopedPayload;
                            payload=exactScopedPayload;
                            final=baseSol;
                            plan=checked;
                            fastVerified=true;
                        }
                    }
                }
            }
        }
    }
    const audit=(values,summaryOnly=false)=>JSON.parse(pkg.exact_plan(finalPayload,JSON.stringify(request),
        JSON.stringify({values,proven:false,bound:upper,verify_only:true,summary_only:summaryOnly})));
    if(!plan){
    fullIncome ??= priority(fullPayload,currencyStage,currency);
    const allRecipes=new Set(raw.recipe_options.map(([,name])=>name));
    finalPayload=names.size<allRecipes.size
        ? JSON.stringify({...JSON.parse(fullPayload),always_running_recipes:[...names]})
        : fullPayload;
    p=exact(finalPayload,request);
    const local=keepRawIncome(restrict(p,names),fullIncome,minRate);
    if(!local)return null;
    const compactSeed={keys:last.p.variable_keys,values:last.r.values};
    const scopedPayload=payload;
    const scopedP=input.roster && last.p && last.p.variables < p.variables ? last.p : null;
    const scopedLocal=scopedP ? last.local : null;
    const liftToFull=async(source)=>{
        let lifted=await restoreCatalogue(highs,solveModel,local,source,{allowPairRelax:false});
        if(!lifted?.values){
            const warm=align(local,source);
            lifted=await solveModel(fixPhysical(local,warm,true),options(2),undefined,warm);
            if(!lifted?.values)return null;
            lifted=polishSolution(highs,local,lifted);
        }
        return lifted;
    };
    let r, refined, fallbackSource = null;
    if(scopedLocal){
        const scopedAudit=(values,summaryOnly=false)=>JSON.parse(pkg.exact_plan(scopedPayload,JSON.stringify(request),
            JSON.stringify({values,proven:false,bound:upper,verify_only:true,summary_only:summaryOnly})));
        const sr=last.r;
        if(sr?.values){
            let sRefined=specRefined?.values ? specRefined
                : (skipStaffingRefine || (input.map_dispatch_pending && !dispatched)) ? sr : await refineStaffing(scopedLocal,sr,solveModel,
                {pkg,input,highs,evaluateSolve,report:values=>scopedAudit(values,true)});
            if(!specRefined?.values && sRefined!==sr && sRefined?.values)sRefined=polishSolution(highs,scopedLocal,sRefined);
            // Preserve the refined staffing and E-mode choices (posts, climate staff,
            // generators, powered building counts) when lifting to fullPayload.
            const source={keys:scopedP.variable_keys,values:sRefined.values};
            const prev=new Map(source.keys.map((key,v)=>[key,source.values[v]]));
            const staffRows=[];
            for(let v=0;v<local.variables;v++){
                const key=local.variable_keys[v];
                if(!/^(staff:|post:|generators#|active:|units:.*__electric)/.test(key) || !prev.has(key))continue;
                const val=prev.get(key);
                if(Number.isFinite(val) && Math.abs(val-Math.round(val))<1e-6)
                    staffRows.push(` keep_staff_${v}: x${v} = ${Math.round(val)}`);
            }
            const liftedRefined=staffRows.length
                ? await restoreCatalogue(highs,solveModel,addRows(local,staffRows),source,{allowPairRelax:false}) : null;
            refined=liftedRefined?.values ? liftedRefined : await liftToFull(source);
            if(refined?.values){
                const climateCount=(keys,vals)=>{
                    let b=0,p=0;
                    for(let v=0;v<keys.length;v++){
                        const val=Math.round(vals[v]??0);
                        if(val<=0)continue;
                        if(keys[v].startsWith('environment:'))b+=val;
                        else if(keys[v].startsWith('pair:')){b+=2*val;p+=val;}
                    }
                    return {b,p};
                };
                const beforeLift=climateCount(scopedP.variable_keys,sRefined.values);
                const afterLift=climateCount(local.variable_keys,refined.values);
                if(afterLift.b>beforeLift.b || afterLift.p>0){
                    const cleaned=await refineClimate(local,refined,solveModel);
                    if(cleaned!==refined && keepsProduction(audit(refined.values,true),audit(cleaned.values,true)))
                        refined=cleaned;
                }
            }
            r=refined;
            if(sRefined!==sr)fallbackSource={keys:scopedP.variable_keys,values:sr.values};
        }
    }
    if(!r?.values){
        r=await liftToFull(compactSeed);
        if(!r?.values)return null;
        refined=skipStaffingRefine ? r : await refineStaffing(local,r,solveModel,{pkg,input,highs,evaluateSolve,report:values=>audit(values,true)});
    }
    if(request.maximize_material_work && !routeDraft){
        materialWork=sum(p.primary_objective,r.values);
        if(materialNote==='unproven' && Number.isFinite(materialWork)){
            // Verify against the catalogue-wide LP relaxation at the achieved
            // priorities and raw income floor. Matching this global upper bound
            // proves no higher Bench/Kiln workload exists anywhere.
            const globalWork=exact(relaxed,request);
            const boundedWork=globalWork?.lp ? keepRawIncome(productionObjective(globalWork),raw,minRate) : null;
            const workCeiling=boundedWork ? priorityCeiling(highs,boundedWork,'material_work') : null;
            if(Number.isFinite(workCeiling) && materialWork>=workCeiling-1e-6*Math.max(1,workCeiling)){
                materialNote=null;
            }
        }
    }
    final=refined;
    plan=audit(final.values);
    if(!plan.success && fallbackSource){
        const unrefined=await liftToFull(fallbackSource);
        if(unrefined?.values){final=unrefined;plan=audit(final.values);}
    } else if(!plan.success&&refined!==r){final=r;plan=audit(final.values);}
    if((!plan.success || !Number.isFinite(plan.rate_per_second) || plan.rate_per_second+1e-7<minRate || plan.rate_per_second>upper+1e-7)
        && activeInput.relax_pair_coverage){
        const exactEnvOpt = !activeInput.roster && activeInput.relax_env_coverage!==false && !Object.values(activeInput.season_crop_minimums||{}).some(c=>c>0) ? {relax_env_coverage:true} : {};
        const exactPayload=JSON.stringify({...JSON.parse(finalPayload),relax_pair_coverage:false,...exactEnvOpt});
        const exactP=exact(exactPayload,request);
        const exactLocal=exactP?.lp ? keepRawIncome(restrict(exactP,names),exact(exactPayload,currencyStage),minRate) : null;
        if(exactLocal){
            const exactLifted=await restoreCatalogue(highs,solveModel,exactLocal,{keys:p.variable_keys,values:final.values},{allowPairRelax:false})
                ?? await restoreCatalogue(highs,solveModel,exactLocal,compactSeed,{allowPairRelax:false});
            if(exactLifted?.values){
                const exactPlan=JSON.parse(pkg.exact_plan(exactPayload,JSON.stringify(request),
                    JSON.stringify({values:exactLifted.values,proven:false,bound:upper,verify_only:true})));
                if(exactPlan.success && Number.isFinite(exactPlan.rate_per_second)
                    && exactPlan.rate_per_second+1e-7>=minRate && exactPlan.rate_per_second<=upper+1e-7){
                    p=exactP;
                    finalPayload=exactPayload;
                    fullPayload=JSON.stringify({...JSON.parse(fullPayload),relax_pair_coverage:false,...exactEnvOpt});
                    payload=JSON.stringify({...JSON.parse(payload),relax_pair_coverage:false,...exactEnvOpt});
                    final=exactLifted;
                    plan=exactPlan;
                }
            }
        }
    }
    }
    if(!plan.success||!Number.isFinite(plan.rate_per_second)||plan.rate_per_second+1e-7<minRate||plan.rate_per_second>upper+1e-7){
        if(meta && activeInput.relax_pair_coverage && usesPairRelax(p?.variable_keys,final?.values))meta.pairRelaxFailed=true;
        return null;
    }
    if (materialPace != null && plan.level_up_preview?.requirements && request.maximize_material_work) {
        // Material work can improve the pace even after the prior stage has
        // fixed its minimum. Verify that additional pace with the native model.
        const needed=plan.level_up_preview.requirements.filter(row=>row.name!==currency && row.need>row.have);
        const paceColumn=p.variable_keys.indexOf('material_pace#0');
        if (needed.length && paceColumn>=0) {
            const pace=Math.min(86400,...needed.map(row=>86400*row.per_second/(row.need-row.have)));
            if (Number.isFinite(pace) && pace>materialPace+1e-8) {
                const values=final.values.slice();
                values[paceColumn]=pace;
                const lifted={...final,values};
                const checked=audit(values);
                if (checked.success && checked.rate_per_second>=minRate-1e-7 && checked.rate_per_second<=upper+1e-7) {
                    final=lifted;
                    plan=checked;
                    materialPace=pace;
                }
            }
        }
    }
    if (activeInput.relax_pair_coverage && !fastVerified && !(skipCoinProof && skipStaffingRefine)) {
        // Relaxed pair coverage omits exact pair:* columns. When the final plan uses
        // 3+ temperature modes (or a reserve climate worker with an owned opposite),
        // check exact overlapping pairs via the compact climate solver.
        const tempModes = new Set((plan.environment_assignments ?? [])
            .map(a => a.mode).filter(m => m === 'Warm' || m === 'Scorching' || m === 'Cool' || m === 'Freeze'));
        const pools = p.staffing_pools ?? [];
        const reserveHF = pools.some(pool => pool.reserve && pool.anchors.some(v =>
            p.variable_keys[v]?.startsWith('staff:Heat Furnace:') && final.values[v] > 0.5));
        const reserveCU = pools.some(pool => pool.reserve && pool.anchors.some(v =>
            p.variable_keys[v]?.startsWith('staff:Cooling Unit:') && final.values[v] > 0.5));
        const hasOwnedCU = pools.some(pool => !pool.reserve && pool.anchors.some(v =>
            p.variable_keys[v]?.startsWith('staff:Cooling Unit:')));
        const hasOwnedHF = pools.some(pool => !pool.reserve && pool.anchors.some(v =>
            p.variable_keys[v]?.startsWith('staff:Heat Furnace:')));
        if (tempModes.size >= 3 || (reserveHF && hasOwnedCU) || (reserveCU && hasOwnedHF)) {
            const exactEnvOpt2 = !activeInput.roster && activeInput.relax_env_coverage!==false && !Object.values(activeInput.season_crop_minimums||{}).some(c=>c>0) ? {relax_env_coverage:true} : {};
            const exactPayload = JSON.stringify({ ...JSON.parse(finalPayload), relax_pair_coverage: false, ...exactEnvOpt2 });
            const exactP = exact(exactPayload, request);
            if (exactP?.lp && exactP.variable_keys?.some(k => k.startsWith('pair:'))) {
                const byKey = new Map(p.variable_keys.map((k, i) => [k, final.values[i]]));
                const oldExtras = p.variable_keys.flatMap((k, i) => k.startsWith('extra#') ? [i] : []);
                const newExtras = exactP.variable_keys.flatMap((k, i) => k.startsWith('extra#') ? [i] : []);
                const extraShift = oldExtras.length - newExtras.length;
                const aligned = exactP.variable_keys.map(k => byKey.get(k) ?? 0);
                if (extraShift >= 0) {
                    for (let i = 0; i < newExtras.length; i++) {
                        aligned[newExtras[i]] = final.values[oldExtras[i + extraShift]];
                    }
                }
                const exactAudit = (values, summaryOnly = false) => JSON.parse(pkg.exact_plan(exactPayload, JSON.stringify(request),
                    JSON.stringify({ values, proven: false, bound: upper, verify_only: true, summary_only: summaryOnly })));
                const baseExact = exactAudit(aligned, true);
                if (baseExact.success) {
                    const cleaned = await refineClimate(exactP, { ...final, values: aligned }, solveModel);
                    if (cleaned !== final && cleaned.values !== aligned) {
                        const checked = exactAudit(cleaned.values);
                        if (checked.success && keepsProduction(plan, checked)
                            && checked.rate_per_second >= minRate - 1e-7 && checked.rate_per_second <= upper + 1e-7) {
                            p = exactP;
                            payload = JSON.stringify({ ...JSON.parse(payload), relax_pair_coverage: false, ...exactEnvOpt2 });
                            final = cleaned;
                            plan = checked;
                        }
                    }
                }
            }
        }
    }
    const used=active(p,final.values);
    if(used.some(name=>!names.has(name)))return null;
    const verified=new Map(p.variable_keys.map((key,v)=>[key,final.values[v]]));
    for(const entry of early){
        const {key,terms}=entry;
        let earned=terms.length&&terms.every(([name])=>verified.has(name))
            ?terms.reduce((total,[name,c])=>total+c*verified.get(name),0):null;
        // The full catalogue just verified the integer crop score as a hard
        // minimum. Unlike the pace and sales floors, it has no priority slack.
        if(key==='crop_variety' && request.crop_variety===entry.upper)earned=entry.upper;
        // Later priorities use the native floor slack. Recover the earlier
        // score with the checked sites before claiming it reaches its ceiling.
        if(!skipCoinProof && !close(earned,entry.upper)){
            const checked=restrict(priority(payload,entry.before,key),names);
            const warm=align(checked,{keys:p.variable_keys,values:final.values});
            let audit=await solveModel(fixPhysical(checked,warm),options(.7),undefined,warm);
            if(!audit?.values)audit=await solveModel(fixPhysical(checked,warm,true),options(.7),undefined,warm);
            if(audit?.values)earned=Math.max(earned??-Infinity,audit.objective);
        }
        if(key==='level_up' && paceProof.refine){
            if(!skipCoinProof && !close(earned,entry.upper)){
                paceProof.attainable=paceProof.refine();
                paceProof.refine=null;
                if(paceProof.attainable!=null || !onIncumbent)return null;
                // Later objectives retain the native pace floor. A verified
                // shift at that floor can seed the full priority search.
                needsWiderSearch=true;
            }
            paceProof.refine=null;
        }
        entry.earned=earned;
        step(key==='crop_variety'?key:'priority:'+key,'done',close(earned,entry.upper));
    }
    const achievedIncome=Math.max(income,plan.rate_per_second);
    upper=Math.max(upper,achievedIncome);
    step('priority:'+currency,'done',close(achievedIncome,upper));
    step('check','done',true);
    const top=early.find(({key})=>key!=='crop_variety');
    if(top&&Number.isFinite(top.earned))first({measure:top.key,objective:top.earned,proven:close(top.earned,top.upper)});
    else if(!top)first({measure:currency,objective:achievedIncome,proven:close(achievedIncome,upper)});
    const verifiedPlan={...plan,continuous_production_checked:true,continuous_checked_recipes:[...names],
        active_continuous_recipes:[...new Set(used)],continuous_site_counts:siteCounts(p,final.values),
        continuous_upper_bounds:bounds,comparison_seed:{keys:p.variable_keys,values:final.values},
        comparison_goals:{currency,currency_value:achievedIncome,
            floors:stage.floors.map(([name,value])=>[name,name===currency?achievedIncome:value]),
            pace:stage.pace??null,crop_variety:stage.crop_variety??null},
        comparison_scores:{crop_variety:stage.crop_variety??null,material_pace:materialPace,material_work:materialWork,stock:null},
        material_work_note:materialNote};
    if(needsWiderSearch){
        onIncumbent(verifiedPlan);
        return null;
    }
    return verifiedPlan;
}
