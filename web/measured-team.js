import {productionObjective, CURRENCY_RELATIVE_GAP, CURRENCY_GAP_FACTOR} from './priority-search.js';
import {priorityCeiling, requiredSiteCapacity, applyRequiredSites} from './priority-ceilings.js';
import {obbtSiteLimits, solveEconomicBound, suggestEconomicScope} from './economic-bound.js';
import {polishSolution} from './highs-solve.js';
import {buildReactiveDispatch,measuredDispatchWork} from './reactive-dispatch.js';
import {cropPeakInput,keepsGrowerAvailability,selectCropPeakTeam} from './crop-peaks.js';

const EPS=1e-8;
const slots=load=>Math.max(0,Math.ceil(load-1e-6));

function workshopJobs(context){
    const recipes=new Map(context.recipes.map(r=>[r.facility+'|'+r.name,r]));
    const jobs=new Map();
    for(const r of context.routes){
        const key=r.facility+'|'+r.item,recipe=recipes.get(key);
        if(!(r.job_rate>0)||!recipe?.ingredients?.length||!recipe.aniimo||r.jobs.some(([action])=>action))continue;
        if(!jobs.has(key))jobs.set(key,{key:key+'|Production',recipe,routes:[]});
        jobs.get(key).routes.push(r);
    }
    return [...jobs.values()];
}

// Required [ability, level, family] entries for every non-workshop route
// (crop/plot jobs like Sowing/Watering/Reaping/Logging/Collecting/Reclaiming
// and gathering jobs like Mine/Well).
export function routeRequirements(route, byRecipe) {
    const recipe = byRecipe.get(route.facility + '|' + route.item);
    if (!recipe) return null;
    if (route.jobs?.some(([action]) => action)) {
        const reqs = [];
        for (const [action, load] of route.jobs) {
            if (!(load > EPS) || !action) continue;
            const job = recipe.jobs?.find(j => j[0] === action);
            if (!job) return null;
            reqs.push([job[1], job[2], null]);
        }
        return reqs;
    }
    if (recipe.aniimo) return [[recipe.aniimo[0], (recipe.raw_materials?.length || recipe.ingredients?.length) ? 1 : recipe.aniimo[1], recipe.family ?? null]];
    return null;
}

function retirementSets(context,jobs,delivery){
    const byRecipe=new Map(context.recipes.map(r=>[r.facility+'|'+r.name,r]));
    const processing=new Set(jobs.flatMap(j=>j.routes));
    const totalLoad=id=>context.busy[id]+(delivery.get(id)||0);
    const hasCourierRoom=(exclude)=>context.members.some((m,i)=>!exclude.has(i) && (m.abilities?.Hauling||0)>=1
        && m.count>(context.permanent[i]||0) && totalLoad(i)<slots(totalLoad(i))-1e-6);
    const workerReqCache=new Map();
    const workerReqs=id=>{
        if(workerReqCache.has(id))return workerReqCache.get(id);
        const work=context.routes.filter(r=>r.member===id && r.job_rate>0);
        const reqs=[];
        let pureWorkshop=true;
        for(const r of work){
            if(processing.has(r))continue;
            pureWorkshop=false;
            const rReqs=routeRequirements(r,byRecipe);
            if(!rReqs){workerReqCache.set(id,null);return null;}
            reqs.push(...rReqs);
        }
        const entry={work,reqs,pureWorkshop};
        workerReqCache.set(id,entry);
        return entry;
    };
    const activeAbilities=context.members.map((_,id)=>new Set(jobs.filter(job=>job.routes.some(r=>r.member===id))
        .map(job=>job.recipe.aniimo[0])));
    const hasFieldCover=(exclude,reqs)=>reqs.every(([ability,level,family])=>
        context.members.some((m,i)=>{
            if(exclude.has(i))return false;
            const dep=slots(totalLoad(i));
            if(dep<=(context.permanent[i]||0))return false;
            if((m.abilities?.[ability]||0)<level)return false;
            if(family && m.family!==family)return false;
            return totalLoad(i)<dep-1e-6;
        }));
    const candidates=context.members.flatMap((m,id)=>{
        if(context.permanent[id])return [];
        const info=workerReqs(id);
        if(!info)return [];
        const deliv=delivery.get(id)||0;
        if(!info.work.length && deliv<=EPS)return [];
        if(deliv>EPS && !hasCourierRoom(new Set([id])))return [];
        if(info.reqs.length && !hasFieldCover(new Set([id]),info.reqs))return [];
        return [id];
    }).sort((a,b)=>Number(!!context.members[b].assumed)-Number(!!context.members[a].assumed)
        || Number(!workerReqs(a).pureWorkshop)-Number(!workerReqs(b).pureWorkshop)
        || Number((delivery.get(a)||0)>EPS)-Number((delivery.get(b)||0)>EPS)
        || totalLoad(a)-totalLoad(b));
    function stillStaffed(removed,{recipe,routes}){
        if(!routes.some(r=>removed.has(r.member)))return true;
        const [ability,level]=recipe.aniimo;
        const minLevel=(recipe.raw_materials?.length || recipe.ingredients?.length)?1:level;
        return context.members.some((m,i)=>!removed.has(i) && activeAbilities[i].has(ability)
            && m.abilities[ability]>=minLevel && totalLoad(i)<slots(totalLoad(i))-1e-6);
    }
    const buildGreedy=list=>{
        const removed=new Set();
        const haulingCovered=()=>![...removed].some(id=>(delivery.get(id)||0)>EPS) || hasCourierRoom(removed);
        const fieldCovered=()=>[...removed].every(id=>hasFieldCover(removed,workerReqs(id).reqs));
        for(const id of list){
            removed.add(id);
            if(!jobs.every(j=>stillStaffed(removed,j)) || !haulingCovered() || !fieldCovered())removed.delete(id);
        }
        return [...removed];
    };
    const all=buildGreedy(candidates);
    const workshopOnly=buildGreedy(candidates.filter(id=>workerReqs(id).pureWorkshop));
    const fieldOnly=buildGreedy(candidates.filter(id=>!workerReqs(id).pureWorkshop));
    return [all,workshopOnly,fieldOnly,all.filter(id=>context.members[id].assumed),...candidates.map(id=>[id])].filter((a,i,sets)=>
        a.length&&sets.findIndex(b=>String(a)===String(b))===i).slice(0,20);
}

function redistribute(context,jobs,removed,previous,delivery,cycleTimes,copies){
    const changed=jobs.filter(j=>j.routes.some(r=>removed.has(r.member)));
    const original=new Set(changed.flatMap(j=>j.routes));
    const routes=context.routes.filter(r=>!original.has(r) && !removed.has(r.member));
    const loads=context.busy.map((n,i)=>removed.has(i)?0:n+(delivery.get(i)||0));
    for(const r of original)if(!removed.has(r.member))loads[r.member]-=r.jobs.reduce((s,[,w])=>s+w,0)+r.walking;
    const policies=Object.fromEntries(Object.entries(previous)
        .map(([key,entries])=>[key,entries.filter(e=>!removed.has(e.member))])
        .filter(([,entries])=>entries.length>0));
    const shifts=[];
    for(const {key,recipe,routes:old} of changed){
        const total=old.reduce((s,r)=>s+r.job_rate,0),[ability,level]=recipe.aniimo;
        const minLevel=(recipe.raw_materials?.length || recipe.ingredients?.length)?1:level;
        const eligible=context.members.flatMap((m,i)=>{
            if(removed.has(i)||copies[i]<=context.permanent[i]||m.abilities[ability]<minLevel||!m.abilities[ability]
                ||loads[i]>=copies[i]-1e-6)return [];
            const match=old.find(r=>r.member===i);
            const seconds=match?match.jobs[0][1]/match.job_rate:cycleTimes.get(key+'|'+i);
            if(!(seconds>0))return [];
            const walk=previous[key]?.find(e=>e.member===i)?.travel_seconds??0;
            return [{member:i,seconds,walk,share:0}];
        });
        if(!eligible.length)return null;
        shifts.push({key,total,old,eligible});
    }
    // A finished batch frees its operator. Other recipes still compete for the
    // same copies. Rebalance these simultaneous requests before pricing walks.
    for(let pass=0;pass<16;pass++)for(const {eligible,total} of shifts){
        for(const e of eligible)loads[e.member]-=e.share*total*(e.seconds+e.walk);
        const weights=eligible.map(e=>Math.max(0,copies[e.member]-loads[e.member]));
        const sum=weights.reduce((s,n)=>s+n,0);
        if(sum<=EPS)weights.fill(1);
        for(const [i,e] of eligible.entries()){
            e.share=weights[i]/(sum>EPS?sum:weights.length);
            loads[e.member]+=e.share*total*(e.seconds+e.walk);
        }
    }
    for(const {eligible,key,old,total} of shifts){
        policies[key]=eligible.filter(e=>e.share>EPS).map(({member,share})=>({member,share}));
        for(const e of eligible)if(e.share>EPS){
            const rate=total*e.share;
            routes.push({...old[0],member:e.member,visits:rate,job_rate:rate,jobs:[['',rate*e.seconds]],walking:rate*e.walk});
        }
    }
    // Keep active pools' original counts (matching app.js's focusedWorkers check)
    // while zeroing retired and undeployed idle pools so they never wake up.
    const members=context.members.map((m,i)=>removed.has(i) || !(copies[i]>0)
        ? {...m,count:0,assumed:false}
        : m);
    const busy=context.busy.map((n,i)=>removed.has(i)?0:n);
    return buildReactiveDispatch({...context,members,busy,routes,previous:policies});
}

export function fixedProduction(pkg,highs,input,plan,dispatch,retired,capacities,baselineTimes,postOverrides=null,unlockAnchor=null,unlockRate=null){
    const {pace,floors,crop_variety}=plan.comparison_goals;
    const stage=JSON.stringify({pace,floors,crop_variety,material_pace:plan.comparison_scores?.material_pace,
        maximize_material_work:plan.comparison_scores?.material_work!=null});
    const seed=plan.comparison_seed,prior=new Map(seed.keys.map((k,i)=>[k,seed.values[i]]));
    const hasPairRelax=seed.keys.some(k=>k.startsWith('pair_relax:'));
    const hasCompactDispatch=Boolean(input.compact_dispatch)
        || Object.keys(dispatch??{}).length>0;
    const activeSet=new Set();
    for(const r of plan.active_continuous_recipes||[])activeSet.add(r);
    for(const s of plan.coin_items||[])if(s.status==='producing'&&s.item_name)activeSet.add(s.item_name);
    for(const r of plan.roster_routes||[])if(r.job_rate>0&&r.item)activeSet.add(r.item);
    for(const name of Object.keys(input.season_crop_minimums||{}))activeSet.add(name);
    for(const [k,val] of prior){
        if(!(Math.abs(val)>1e-12))continue;
        if(k.startsWith('rate:')||k.startsWith('units:')||/^site:\d+:/.test(k)){
            const prefix=k.startsWith('rate:')?5:k.startsWith('units:')?6:k.indexOf(':',5)+1;
            const rest=k.slice(prefix);
            const end=rest.indexOf('__by');
            activeSet.add((end>=0?rest.slice(0,end):rest).replace(/#\d+$/,''));
        }else if(k.startsWith('continuous_site:')){
            const bar=k.indexOf('|');
            const hash=k.lastIndexOf('#');
            if(bar>=0)activeSet.add(k.slice(bar+1,hash>=0?hash:k.length));
        }
    }
    const useRestricted=activeSet.size>0 && !plan.recipe_schedule;
    const payload=JSON.stringify({
        ...input,
        always_running_recipes:useRestricted?[...activeSet]:plan.continuous_checked_recipes,
        ...(useRestricted?{restrict_to_checked_recipes:true}:{}),
        ...(hasPairRelax?{relax_pair_coverage:true}:{}),
        ...(hasCompactDispatch?{compact_dispatch:true}:{}),
        roster:{...input.roster,dispatch},
    });
    const model=JSON.parse(pkg.exact_problem(payload,stage));
    if(!model.staffing_groups?.length)return null;
    const times=new Map();
    const dispatchMap=dispatch||{};
    for(const [v,name,facility,gathering,electric,seconds] of model.recipe_options||[]){
        if(gathering||electric)continue;
        const key=model.variable_keys[v];
        if(dispatchMap[facility+'|'+name+'|Production']?.length)times.set(key,seconds);
    }
    // Recipes that transitioned from un-dispatched (integer `units:` + `post:`) in `prior`
    // to dispatched (continuous busy-time `units:` + integer `continuous_site:`) in `model`.
    const newlyDispatchedRecipes=new Set();
    const continuousRecipes=new Set();
    for(const k of model.variable_keys){
        if(!k.startsWith('continuous_site:'))continue;
        const bar=k.indexOf('|');
        const hash=k.lastIndexOf('#');
        if(bar>=0){
            const name=k.slice(bar+1,hash>=0?hash:k.length);
            continuousRecipes.add(name);
            if(!prior.has(k))newlyDispatchedRecipes.add(name);
        }
    }
    // Index prior crew-variant variables by their base prefix so omitted retired
    // crew variants under compact_dispatch still contribute to group batch totals.
    const priorByCrewBase=new Map();
    for(const [k,val] of prior){
        const idx=k.indexOf('__by');
        if(idx<0 || !(Math.abs(val)>0))continue;
        const base=k.slice(0,idx+4);
        if(!priorByCrewBase.has(base))priorByCrewBase.set(base,[]);
        priorByCrewBase.get(base).push([k,val]);
    }
    const rows=[];
    const relaxableRows=new Set();
    const relaxableRowNames=new Set();
    const mergedContinuousRates=new Map();
    for(const group of model.staffing_groups){
        const firstKey=model.variable_keys[group[0]];
        // A recipe newly added to dispatch did not have a `continuous_site:` variable in
        // `prior`, and its `units:` variable changed meaning from integer sites to busy time.
        // Its batch rate (`rate:`) and sales (`sold:`) are already held, which pins both.
        if(firstKey.startsWith('continuous_site:') && !group.some(v=>prior.has(model.variable_keys[v])))continue;
        if(unlockRate && unlockRate(firstKey, group, model.variable_keys))continue;
        const crewIdx=firstKey.indexOf('__by');
        if(crewIdx>=0 && firstKey.startsWith('units:') && newlyDispatchedRecipes.has(firstKey.slice(6,crewIdx)))continue;
        // A dispatchable fixed-site or units variable measures busy time. Hold the
        // batch rate even when the replacement worker has a different speed or trait.
        const terms=group.map(v=>{
            const key=model.variable_keys[v],rateKey=key.replace(/^(?:site:\d+|units):/,'rate:');
            const seconds=(key.startsWith('site:')||key.startsWith('units:'))&&key.includes('__by')?times.get(rateKey):null;
            return [v,seconds?1/seconds:1];
        });
        let amount;
        let isBusyTime=false;
        if(crewIdx>=0){
            const base=firstKey.slice(0,crewIdx+4);
            isBusyTime=(firstKey.startsWith('site:')||firstKey.startsWith('units:'))
                && group.some(v=>times.has(model.variable_keys[v].replace(/^(?:site:\d+|units):/,'rate:')));
            amount=(priorByCrewBase.get(base)||[]).reduce((n,[k,val])=>{
                const rateKey=k.replace(/^(?:site:\d+|units):/,'rate:');
                const sec=isBusyTime?(baselineTimes?.get(rateKey)??times.get(rateKey)):null;
                return n+(sec?1/sec:1)*val;
            },0);
        }else{
            amount=terms.reduce((n,[v,c])=>n+c*(prior.get(model.variable_keys[v])??0),0);
        }
        // When a continuous-site recipe runs on BOTH manual and E-mode sites
        // simultaneously (e.g. Chimney Kiln manual + E-mode), physical site counts
        // are already locked (`continuous_site:` and `units:__electric`). Hold their
        // combined batch rate together so a tiny shift in manual operator speed/share
        // can rebalance manual vs E-mode output on the same physical sites.
        const rateMatch=firstKey.startsWith('rate:')
            ? firstKey.match(/^rate:(.+?)(?:__by.*|__electric\d+)?(#\d+)$/)
            : null;
        if(rateMatch && continuousRecipes.has(rateMatch[1])){
            const mergeKey=rateMatch[1]+rateMatch[2];
            const entry=mergedContinuousRates.get(mergeKey) || {firstIdx:group[0],terms:[],amount:0};
            entry.terms.push(...terms);
            entry.amount+=amount;
            mergedContinuousRates.set(mergeKey,entry);
            continue;
        }
        const rowIdx=rows.length;
        const rowName='hold_'+group[0];
        rows.push(' '+rowName+': '+terms.map(([v,c])=>c+' x'+v).join(' + ')+' = '+amount);
        // When reduced walking/hauling lifts a previously 100%-depleted worker below
        // 1.0, always_running requires its throttled continuous-site workshop to run
        // faster (>= prior) on the exact same physical site (`continuous_site:` stays =).
        const recipeName=crewIdx>=0
            ? firstKey.slice(firstKey.indexOf(':')+1, crewIdx)
            : firstKey.slice(firstKey.indexOf(':')+1).replace(/#\d+$/,'');
        if(amount>EPS && (firstKey.startsWith('sold:')
            || (continuousRecipes.has(recipeName) && (firstKey.startsWith('rate:') || isBusyTime)))){
            relaxableRows.add(rowIdx);
            relaxableRowNames.add(rowName);
        }
    }
    for(const {firstIdx,terms,amount} of mergedContinuousRates.values()){
        const rowIdx=rows.length;
        const rowName='hold_'+firstIdx;
        rows.push(' '+rowName+': '+terms.map(([v,c])=>c+' x'+v).join(' + ')+' = '+amount);
        if(amount>EPS){
            relaxableRows.add(rowIdx);
            relaxableRowNames.add(rowName);
        }
    }
    for(const [i,pool] of model.staffing_pools.entries()){
        // Keep the physical posts and the available copies of each pool. A
        // retired worker must be idle across every task including deliveries.
        for(const v of pool.anchors){
            const key=model.variable_keys[v];
            const baseKey=key.replace(/#\d+$/,'');
            if(unlockAnchor && unlockAnchor(baseKey, key, i))continue;
            const val=postOverrides?.has(key) ? postOverrides.get(key)
                : postOverrides?.has(baseKey) ? postOverrides.get(baseKey)
                : (prior.get(key)??0);
            rows.push(' post_'+v+': x'+v+' = '+val);
        }
        if(i<capacities.length || retired.has(i)){
            const max=retired.has(i)?0:(capacities[i]||0);
            if(pool.work.length)rows.push(' capacity_'+i+': '+pool.work.map(([v,c])=>c+' x'+v).join(' + ')+' <= '+max);
        }
    }
    // Preserve physical climate buildings/modes, overlapping pairs, generator
    // count, and active continuous_site counts from `prior` so the existing
    // homeland layout coordinates and site signatures stay valid.
    for(let v=0;v<model.variables;v++){
        const key=model.variable_keys[v];
        if(!/^(?:environment|pair|pair_relax|continuous_site):|^generators#/.test(key) || !prior.has(key))continue;
        rows.push(' env_keep_'+v+': x'+v+' = '+Math.round(prior.get(key)));
    }
    let lp=model.lp.replace('\nBounds\n','\n'+rows.join('\n')+'\nBounds\n');
    const solveOpts={mip_max_nodes:32,mip_feasibility_tolerance:1e-7,primal_feasibility_tolerance:1e-8,mip_rel_gap:0};
    const verifyFixed=vals=>{
        const cand=JSON.parse(pkg.exact_plan(payload,stage,JSON.stringify({values:vals,proven:false,verify_only:true,bound:0})));
        if(!cand.success||cand.rate_per_second+1e-9<plan.rate_per_second)return null;
        for(const key of ['level_up','level_up_preview'])if(plan[key]?.seconds!=null&&!(cand[key]?.seconds<=plan[key].seconds+1e-5))return null;
        const priorities=new Map(cand.priorities.map(p=>[p.target,p.per_second]));
        if(plan.priorities.some(p=>!((priorities.get(p.target)??0)>=p.per_second-1e-9)))return null;
        if(plan.comparison_scores?.material_work!=null&&model.primary_objective.reduce((s,[v,c])=>s+vals[v]*c,0)+1e-7<plan.comparison_scores.material_work)return null;
        return cand;
    };
    let values=null, next=null;
    if(highs?.createModel){
        const cm=highs.createModel({format:'lp',data:lp});
        const statuses=highs.constants.modelStatus;
        try{
            cm.options.set({...solveOpts,presolve:'on'});
            cm.run();
            let lpData=null, intCols=null;
            const loadMeta=()=>{
                if(lpData)return;
                lpData=cm.getLp();
                intCols=[];
                for(let i=0;i<lpData.numCols;i++)if(lpData.integrality[i]===1)intCols.push(i);
            };
            if(cm.getModelStatus()===statuses.infeasible){
                loadMeta();
                const lpCheckOpts={presolve:'off',primal_feasibility_tolerance:1e-7};
                const isLpInteger=()=>{
                    if(cm.getModelStatus()!==statuses.optimal)return false;
                    const sol=cm.getSolution().colValue;
                    return Boolean(sol && intCols.every(i=>Number.isFinite(sol[i]) && Math.abs(sol[i]-Math.round(sol[i]))<=1e-6));
                };
                if(intCols.length)cm.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>0));
                cm.clearSolver();
                cm.options.set(lpCheckOpts);
                cm.run();
                const strictLpFeasible=cm.getModelStatus()!==statuses.infeasible;
                if(strictLpFeasible && !isLpInteger()){
                    if(intCols.length)cm.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>1));
                    cm.clearSolver();
                    cm.options.set({...solveOpts,presolve:'off',mip_allow_restart:false});
                    cm.run();
                }
                if(cm.getModelStatus()!==statuses.optimal && relaxableRowNames.size>0){
                    const relaxIdx=[], relaxLo=[], relaxHi=[];
                    for(let r=0;r<lpData.numRows;r++){
                        if(!relaxableRowNames.has(cm.getRowName(r)))continue;
                        relaxIdx.push(r);
                        relaxLo.push(lpData.rowLower[r]);
                        relaxHi.push(Infinity);
                    }
                    if(relaxIdx.length){
                        cm.changeRowsBounds({kind:'set',indices:relaxIdx},relaxLo,relaxHi);
                        if(intCols.length)cm.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>0));
                        cm.clearSolver();
                        cm.options.set(lpCheckOpts);
                        cm.run();
                        if(cm.getModelStatus()!==statuses.infeasible && !isLpInteger()){
                            if(intCols.length)cm.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>1));
                            cm.clearSolver();
                            cm.options.set({...solveOpts,presolve:'on',mip_allow_restart:false});
                            cm.run();
                            if(cm.getModelStatus()===statuses.infeasible){
                                cm.clearSolver();
                                cm.options.set({...solveOpts,presolve:'off',mip_allow_restart:false});
                                cm.run();
                            }
                        }
                    }
                }
            }
            if(cm.getModelStatus()!==statuses.optimal)return null;
            loadMeta();
            const numCols=lpData.numCols;
            const colIdx=Array.from({length:numCols},(_,i)=>Number(cm.getColName(i).slice(1)));
            const toValues=colVal=>{
                const out=Array(model.variables).fill(0);
                for(let i=0;i<numCols;i++)out[colIdx[i]]=colVal[i];
                return out;
            };
            const native=cm.getSolution().colValue.slice();
            values=toValues(native);
            next=verifyFixed(values);
            if(!next && intCols.every(i=>Number.isFinite(native[i]) && Math.abs(native[i]-Math.round(native[i]))<=1e-6)){
                for(const i of intCols){
                    const r=Math.round(native[i]);
                    cm.changeColBounds(i,r,r);
                }
                if(intCols.length)cm.changeColsIntegrality({kind:'set',indices:intCols},intCols.map(()=>0));
                cm.clearSolver();
                cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'on'});
                cm.run();
                if(cm.getModelStatus()!==statuses.optimal){
                    cm.clearSolver();
                    cm.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9,presolve:'off'});
                    cm.run();
                }
                if(cm.getModelStatus()===statuses.optimal){
                    values=toValues(cm.getSolution().colValue);
                    next=verifyFixed(values);
                }
            }
        }finally{
            cm.dispose();
        }
    }else{
        let result=highs.solve(lp,solveOpts);
        if(result.Status==='Infeasible'){
            const stripGeneral=text=>text.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd');
            const lpCheckOpts={presolve:'off',primal_feasibility_tolerance:1e-7};
            if(relaxableRows.size>0){
                const relaxedRows=rows.map((r,idx)=>relaxableRows.has(idx)?r.replace(' = ',' >= '):r);
                const relaxedLp=model.lp.replace('\nBounds\n','\n'+relaxedRows.join('\n')+'\nBounds\n');
                const relLpCheck=highs.solve(stripGeneral(relaxedLp),lpCheckOpts);
                if(relLpCheck.Status==='Infeasible')return null;
                const strictLpCheck=highs.solve(stripGeneral(lp),lpCheckOpts);
                if(strictLpCheck.Status!=='Infeasible'){
                    result=highs.solve(lp,{...solveOpts,presolve:'off'});
                }
                if(result.Status==='Infeasible'){
                    let relRes=highs.solve(relaxedLp,solveOpts);
                    if(relRes.Status==='Infeasible'){
                        relRes=highs.solve(relaxedLp,{...solveOpts,presolve:'off'});
                    }
                    if(relRes.Status==='Optimal'){
                        lp=relaxedLp;
                        result=relRes;
                    }
                }
            }else{
                const strictLpCheck=highs.solve(stripGeneral(lp),lpCheckOpts);
                if(strictLpCheck.Status==='Infeasible')return null;
                result=highs.solve(lp,{...solveOpts,presolve:'off'});
            }
        }
        if(result.Status!=='Optimal')return null;
        const raw=model.variable_keys.map((_,v)=>result.Columns['x'+v]?.Primal??0);
        values=raw;
        next=verifyFixed(raw);
        if(!next){
            values=polishSolution(highs,{...model,lp},{values:raw}).values;
            next=verifyFixed(values);
        }
    }
    if(!next)return null;
    return {...plan,...next,comparison_seed:{keys:model.variable_keys,values},
        roster_dispatch:dispatch,_baselineTimes:times};
}

// First try the workers already on duty. When a reserve would otherwise
// stay deployed, offer its places to an owned pool eligible for its work.
function* replacementTeams(context, jobs, ids, deployed, capacity) {
    yield {copies:deployed, capacity};
    const places=ids.reduce((n,id)=>n+(context.members[id].assumed?deployed[id]:0),0);
    if(!places)return;
    const affected=jobs.filter(j=>j.routes.some(r=>ids.includes(r.member)));
    for(const [i,member] of context.members.entries()){
        const spare=member.count-capacity[i];
        if(member.assumed || ids.includes(i) || spare<=0 || !affected.some(({recipe})=>
            member.abilities[recipe.aniimo[0]]>=((recipe.raw_materials?.length || recipe.ingredients?.length)?1:recipe.aniimo[1])))continue;
        const copies=deployed.slice(), limits=capacity.slice();
        const extra=Math.min(places,spare);
        copies[i]+=extra;
        limits[i]+=extra;
        yield {copies,capacity:limits};
    }
}

export function dispatchClose(a, b) {
    const keysA = Object.keys(a), keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
        const listA = a[key], listB = b[key];
        if (!listB || listA.length !== listB.length) return false;
        for (let i = 0; i < listA.length; i++) {
            const ea = listA[i], eb = listB[i];
            if (ea.member !== eb.member || Math.abs(ea.share - eb.share) > 1e-6
                || Math.abs((ea.travel_seconds || 0) - (eb.travel_seconds || 0)) > 1e-5) return false;
        }
    }
    return true;
}

// Re-certify the currency ceiling under the compacted dispatch using exact
// integer relaxations when the pure LP relaxation leaves a wide (>0.1%) gap.
export function tightenCompactedCurrencyBound(pkg, highs, baseInput, prefix, currency, lpCeiling, rate, initialScope) {
    if (!Number.isFinite(lpCeiling) || !(rate > 0) || !highs?.createModel) return lpCeiling;
    const incomeTarget = rate * CURRENCY_GAP_FACTOR;
    if (lpCeiling <= incomeTarget + 1e-7) return lpCeiling;
    const compactInput = { ...baseInput, compact_dispatch: true, relax_pair_coverage: true };
    const stageStr = JSON.stringify(prefix);
    const build = (recipes, extraLimits, relaxReasons) => productionObjective(JSON.parse(
        pkg.exact_priority_problem(JSON.stringify({
            ...compactInput,
            always_running_recipes: [...recipes],
            restrict_to_checked_recipes: false,
            ...(extraLimits ? { recipe_site_limits: extraLimits } : {}),
            ...(relaxReasons ? { relax_min_reasons: true } : {}),
        }), stageStr, currency)
    ));
    const raw = build([], null, false);
    const siteCap = prefix.pace > 0 && !compactInput.recipe_switching_relaxation ? requiredSiteCapacity(raw) : null;
    const proofScope = new Set(initialScope);
    let obbtLimits = { ...(siteCap?.limits ?? {}) };
    const obbtProbed = new Set();
    let upper = lpCeiling;
    let relaxedBound = true;
    let prevObj = null;

    for (let round = 0; round < 4; round++) {
        // Defer OBBT until after round 0: seeding proofScope with the active
        // continuous recipes lets round 0 discover missing throttled recipes cheaply.
        if (round > 0) {
            const toProbe = [...proofScope].filter(n => !obbtProbed.has(n));
            if (toProbe.length) {
                const tightened = obbtSiteLimits(highs, raw, toProbe, incomeTarget, obbtLimits);
                if (tightened?.infeasible) return Math.min(upper, incomeTarget);
                if (tightened?.limits) obbtLimits = tightened.limits;
                for (const n of toProbe) obbtProbed.add(n);
            }
        }
        const extraLimits = Object.keys(obbtLimits).length ? obbtLimits : null;
        const model = applyRequiredSites(build(proofScope, extraLimits, relaxedBound), siteCap);
        let bound = solveEconomicBound(highs, model, {
            scope: [...proofScope],
            exact: true,
            relativeGap: CURRENCY_RELATIVE_GAP,
            exactGap: false,
            deferExactGap: true,
            incomeTarget,
        });
        if (!Number.isFinite(bound?.upper)) break;
        upper = Math.min(upper, bound.upper);
        if (upper <= incomeTarget + 1e-7) return upper;
        if (bound.needsExactGap || (Number.isFinite(bound.objective) && bound.objective <= incomeTarget + 1e-7)) {
            const exact = solveEconomicBound(highs, model, {
                scope: [...proofScope],
                exact: true,
                relativeGap: CURRENCY_RELATIVE_GAP,
                exactGap: true,
                incomeTarget,
            });
            if (Number.isFinite(exact?.upper)) {
                upper = Math.min(upper, exact.upper);
                if (upper <= incomeTarget + 1e-7) return upper;
            }
        }
        if (!bound.values) break;
        const activeSet = new Set(bound.activeRecipes ?? []);
        const allThrottled = (bound.throttledRecipes ?? []).filter(n => !proofScope.has(n));
        const activeThrottled = activeSet.size ? allThrottled.filter(n => activeSet.has(n)) : allThrottled;
        let next = activeThrottled.length ? activeThrottled : allThrottled;
        let usedCompact = false;
        if (round === 0 && proofScope.size <= 4 && next.length) {
            const suggested = suggestEconomicScope(model, bound.values, proofScope).filter(n => !proofScope.has(n));
            if (suggested.length && suggested.length < next.length) {
                next = suggested;
                usedCompact = true;
            }
        }
        if (!next.length) next = suggestEconomicScope(model, bound.values, proofScope).filter(n => !proofScope.has(n));
        if (!next.length) next = [...new Set([...bound.occupiedRecipes, ...bound.activeRecipes])].filter(n => !proofScope.has(n));
        const flat = relaxedBound && Number.isFinite(bound.objective) && prevObj != null
            && bound.objective >= prevObj - 5e-4 * Math.max(1, Math.abs(prevObj));
        prevObj = bound.objective;
        for (const n of next) proofScope.add(n);
        if (relaxedBound && (proofScope.size >= 8 || flat || upper <= incomeTarget * 1.003 || (usedCompact && proofScope.size <= 12) || !next.length)) {
            relaxedBound = false;
        } else if (!next.length) {
            break;
        }
    }
    return upper;
}

function handsWorkToReserve(context, next, ids, jobs, byRecipe) {
    const ownedRetired = ids.filter(id => !context.members[id].assumed);
    if (!ownedRetired.length) return false;
    if (jobs.some(({recipe}) =>
        next.roster_routes.some(r => r.item === recipe.name && r.facility === recipe.facility && context.members[r.member]?.assumed) &&
        ownedRetired.some(id => (context.members[id].abilities?.[recipe.aniimo[0]] || 0) >= ((recipe.raw_materials?.length || recipe.ingredients?.length) ? 1 : recipe.aniimo[1])))) {
        return true;
    }
    for (const r of next.roster_routes) {
        if (!(r.job_rate > EPS) || !context.members[r.member]?.assumed) continue;
        const reqs = routeRequirements(r, byRecipe);
        if (!reqs?.length) continue;
        if (reqs.some(([ab, lv, fam]) => ownedRetired.some(id =>
            (context.members[id].abilities?.[ab] || 0) >= lv && (!fam || context.members[id].family === fam)))) {
            return true;
        }
    }
    return false;
}

function membersForPlan(baseMembers, plan) {
    const out = baseMembers.map(m => m ? { ...m } : { count: 0, abilities: {}, personalities: [], assumed: true });
    for (const [id, ability, level, capacity = 1, family = null] of plan?.assumed_aniimo || []) {
        if (!out[id]) out[id] = { count: capacity, abilities: { [ability]: level }, personalities: [], assumed: true, family };
    }
    const len = Math.max(out.length, plan?.roster_workload?.length || 0);
    for (let i = 0; i < len; i++) {
        if (!out[i]) out[i] = { count: 0, abilities: {}, personalities: [], assumed: true };
    }
    return out;
}

function compactOneStep(pkg, highs, { plan, context, input, limit, cycleTimes, baselineTimes, byRecipe, rejectedSingletons }) {
    const jobs = workshopJobs(context);
    const delivery = new Map(plan.delivery_assignments ?? plan.hauling_staffing);
    const old = plan.crop_peaks;
    const alternatives = retirementSets(context, jobs, delivery).filter(ids =>
        ids.length > 1 || !rejectedSingletons?.has(ids[0]));
    if (!alternatives.length) return null;
    const baseDisp = plan.roster_dispatch && Object.keys(plan.roster_dispatch).length ? plan.roster_dispatch : null;
    const preserveDispatched = pol => {
        if (!pol || !baseDisp) return pol;
        const out = { ...pol };
        for (const key of Object.keys(out)) {
            if ((key.endsWith('|Production') || key.endsWith('|Hauling')) && !(baseDisp[key]?.length > 0)) {
                delete out[key];
            }
        }
        return out;
    };
    const deployed = context.busy.map((n, i) => slots(n + (delivery.get(i) || 0)));
    for (const ids of alternatives) {
        for (const team of replacementTeams(context, jobs, ids, deployed, old.counts)) {
            const retired = new Set(ids);
            const policy = preserveDispatched(redistribute(context, jobs, retired, baseDisp || plan.reactive_dispatch, delivery, cycleTimes, team.copies));
            if (!policy) continue;
            let next = fixedProduction(pkg, highs, input, plan, policy, retired, team.capacity, baselineTimes);
            if (!next) continue;
            const touchedIds = new Set(ids);
            for (let i = 0; i < team.copies.length; i++) {
                if ((team.copies[i] || 0) !== (deployed[i] || 0)) touchedIds.add(i);
            }
            const openProcKeys = new Set();
            for (const step of next.coin_items || []) {
                if (step.status !== 'producing' || !((step.busy_units ?? step.facility_count) > 0) || step.electric_level != null) continue;
                const rec = byRecipe.get(`${step.facility}|${step.item_name}`);
                if (!rec?.ingredients?.length || !rec.aniimo) continue;
                const key = `${step.facility}|${step.item_name}|Production`;
                const prevEntries = (baseDisp || plan.reactive_dispatch)?.[key] || [];
                const inDispatch = prevEntries.some(e => e.share > EPS && touchedIds.has(e.member));
                const [ability] = rec.aniimo;
                const qualifies = [...touchedIds].some(id => {
                    const m = context.members[id];
                    return m && (m.abilities?.[ability] || 0) > 0 && (!rec.family || m.family === rec.family);
                });
                if (inDispatch || qualifies) openProcKeys.add(key);
            }
            const stripOpen = prev => {
                if (!prev || !openProcKeys.size) return prev;
                const out = { ...prev };
                for (const key of openProcKeys) delete out[key];
                return out;
            };
            const openDrifted = (a, b) => {
                for (const key of openProcKeys) {
                    const la = (a?.[key] || []).filter(e => e.share > 1e-6);
                    const lb = (b?.[key] || []).filter(e => e.share > 1e-6);
                    if (la.length !== lb.length) return true;
                    const ma = new Map(la.map(e => [e.member, e.share]));
                    for (const e of lb) if (!ma.has(e.member) || Math.abs(ma.get(e.member) - e.share) > 1e-2) return true;
                }
                return false;
            };
            const reducedFor = p => membersForPlan(context.members, p).map((m, i) => retired.has(i) || !(team.copies[i] > 0)
                ? { ...m, count: 0, assumed: false }
                : m);
            let priced = policy;
            for (let iter = 0; iter < 2 && openProcKeys.size; iter++) {
                const refreshed = preserveDispatched(buildReactiveDispatch({ ...context, members: reducedFor(next), busy: next.roster_workload, routes: next.roster_routes, previous: stripOpen(priced) }));
                if (!openDrifted(priced, refreshed)) break;
                const refit = fixedProduction(pkg, highs, input, plan, refreshed, retired, team.capacity, baselineTimes);
                if (!refit) { next = null; break; }
                next = refit;
                priced = refreshed;
            }
            if (!next) continue;
            // Exact travel-only reconciliation holding converged shares fixed.
            const travelPriced = preserveDispatched(buildReactiveDispatch({ ...context, members: reducedFor(next), busy: next.roster_workload, routes: next.roster_routes, previous: priced }));
            if (!dispatchClose(priced, travelPriced)) {
                next = fixedProduction(pkg, highs, input, plan, travelPriced, retired, team.capacity, baselineTimes);
                if (!next) continue;
                priced = travelPriced;
            } else {
                priced = travelPriced;
            }
            const nextContext = { ...context, members: membersForPlan(context.members, next), busy: next.roster_workload, routes: next.roster_routes };
            const measured = measuredDispatchWork(next, priced, context.recipes);
            const peaks = selectCropPeakTeam({ ...cropPeakInput({ ...nextContext, delivery: measured.delivery, limit }), recommend: false });
            if (!keepsGrowerAvailability(peaks.growerOutsideLoad, old.growerOutsideLoad)) continue;
            if (!(peaks.completion < old.targetSeconds || peaks.completion <= old.completion + EPS)) continue;
            if (old.recurring && Number.isFinite(old.p95TargetSeconds) && Number.isFinite(old.p95) && Number.isFinite(peaks.p95)
                && !(peaks.p95 < old.p95TargetSeconds || peaks.p95 <= old.p95 + EPS)) continue;
            const saved = old.counts.reduce((n, count, i) => n + count - (peaks.counts[i] ?? 0), 0);
            const reservesSaved = old.counts.reduce((n, count, i) => n + (context.members[i]?.assumed ? count - (peaks.counts[i] ?? 0) : 0), 0);
            if (saved < 0 || reservesSaved < 0 || (!saved && !reservesSaved)) continue;
            // Releasing an owned operator can leave a suggested worker doing its
            // compatible workshop or field jobs. Keep the owned shift in that case.
            if (!reservesSaved && handsWorkToReserve(context, next, ids, jobs, byRecipe)) continue;
            return {
                plan: {
                    ...next,
                    crop_peaks: peaks,
                    reactive_dispatch: priced,
                    layout_walking: measured.walking,
                    delivery_assignments: measured.delivery,
                    hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
                },
                context: nextContext,
                priced,
            };
        }
        if (ids.length === 1) rejectedSingletons?.add(ids[0]);
    }
    return null;
}

export function compactMeasuredTeam(pkg, highs, { plan, context, input, limit, recommend = true, skipReprice = false }) {
    if (!plan.continuous_production_checked || !plan.comparison_seed || !plan.crop_peaks || plan.recipe_schedule) return null;
    const byRecipe = new Map(context.recipes.map(r => [r.facility + '|' + r.name, r]));
    const activeSet = new Set();
    for (const r of plan.active_continuous_recipes || []) activeSet.add(r);
    for (const s of plan.coin_items || []) if (s.status === 'producing' && s.item_name) activeSet.add(s.item_name);
    for (const r of plan.roster_routes || []) if (r.job_rate > 0 && r.item) activeSet.add(r.item);
    for (const name of Object.keys(input.season_crop_minimums || {})) activeSet.add(name);
    const useRestricted = activeSet.size > 0 && !plan.recipe_schedule;
    const baseline = JSON.parse(pkg.exact_problem(JSON.stringify({
        ...input,
        ...(useRestricted ? { always_running_recipes: [...activeSet], restrict_to_checked_recipes: true } : {}),
        roster: { ...input.roster, dispatch: plan.roster_dispatch },
    }), '{}'));
    const cycleTimes = new Map();
    const baselineTimes = new Map();
    const baseDispatch = plan.roster_dispatch || {};
    for (const [v, name, facility, gathering, electric, seconds] of baseline.recipe_options) {
        const vKey = baseline.variable_keys[v];
        if (!gathering && !electric && baseDispatch[facility + '|' + name + '|Production']?.length) {
            baselineTimes.set(vKey, seconds);
        }
        const worker = vKey.match(/__byowned:(\d+)/);
        if (worker) cycleTimes.set(facility + '|' + name + '|Production|' + worker[1], seconds);
    }

    let current = null;
    let curPlan = plan;
    let curContext = context;
    const rejectedSingletons = new Set();
    for (let pass = 0; pass < 6; pass++) {
        const step = compactOneStep(pkg, highs, { plan: curPlan, context: curContext, input, limit, cycleTimes, baselineTimes, byRecipe, rejectedSingletons });
        if (!step) break;
        current = step;
        curPlan = step.plan;
        curContext = step.context;
    }
    if (!current) return null;

    let { plan: next, priced } = current;
    if (recommend) {
        const finalPeaks = selectCropPeakTeam(cropPeakInput({
            ...current.context,
            delivery: next.delivery_assignments ?? next.hauling_staffing,
            limit,
        }));
        next = { ...next, crop_peaks: finalPeaks };
    }
    const prevUpperValid = Number.isFinite(plan.upper_bound) && plan.upper_bound >= next.rate_per_second - 1e-7;
    if (prevUpperValid && (skipReprice || plan.upper_bound <= next.rate_per_second * 1.001 + 1e-7)) {
        return {
            ...next,
            upper_bound: Math.max(plan.upper_bound, next.rate_per_second),
            proven_optimal: plan.proven_optimal ?? false,
            continuous_upper_bounds: plan.continuous_upper_bounds,
            measure_top: plan.measure_top,
        };
    }
    // A ceiling from the previous dispatch can depend on its workers.
    // Reprice each priority under the new policy, using the full-precision
    // floors from the solve. The serialized keys round floats for lookup.
    const goals = plan.comparison_goals, actualFloors = new Map(goals.floors);
    const pricedInput = { ...input, roster: { ...input.roster, dispatch: priced } };
    const relaxed = JSON.stringify({ ...pricedInput, always_running_recipes: [], restrict_to_checked_recipes: false });
    const bounds = [];
    const priorSales = new Set();
    let upper, top;
    for (const [key] of plan.continuous_upper_bounds || []) {
        const [target, prefix] = JSON.parse(key);
        prefix.floors = (prefix.floors || []).map(([name, rate]) => [name, actualFloors.get(name) ?? rate]);
        if (prefix.pace != null) prefix.pace = goals.pace;
        const model = target === 'crop_variety' ? JSON.parse(pkg.exact_crop_variety_problem(relaxed))
            : productionObjective(JSON.parse(pkg.exact_priority_problem(relaxed, JSON.stringify(prefix), target)));
        let ceiling = priorityCeiling(highs, model, target);
        if (!Number.isFinite(ceiling)) continue;
        if (target !== goals.currency && model.primary_objective) {
            for (const [v, c] of model.primary_objective) {
                const vKey = model.variable_keys?.[v];
                if (c > 0 && vKey?.startsWith('sold:')) priorSales.add(vKey.slice(5).replace(/#\d+$/, ''));
            }
        }
        if (target === goals.currency) {
            if (prevUpperValid) ceiling = Math.min(ceiling, plan.upper_bound);
            const initialScope = [...new Set([...Object.keys(input.season_crop_minimums ?? {}), ...priorSales])];
            ceiling = tightenCompactedCurrencyBound(pkg, highs, pricedInput, prefix, target, ceiling, next.rate_per_second, initialScope);
            if (prevUpperValid) ceiling = Math.min(ceiling, plan.upper_bound);
            upper = ceiling;
        }
        bounds.push([key, ceiling]);
        if (target === plan.measure_top?.measure) top = ceiling;
    }
    if (!(upper >= next.rate_per_second - 1e-7)) return null;
    const measure = plan.measure_top;
    return {
        ...next,
        upper_bound: Math.max(upper, next.rate_per_second),
        proven_optimal: false,
        continuous_upper_bounds: bounds,
        measure_top: measure ? { ...measure, proven: Number.isFinite(top) && Math.abs(top - measure.objective) <= EPS } : undefined,
    };
}
