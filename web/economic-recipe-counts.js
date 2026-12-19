import {parseLinearLp} from './highs-reuse.js';
import {requiredRecipeSites} from './priority-ceilings.js';
import {runPlanModel} from './highs-solve.js';

const expression = terms => [...terms].map(([v,c]) => `${c<0?'-':'+'} ${Math.abs(c)} ${v}`).join(' ');

// The dispatch equations fix each worker's share of a recipe's batches.
// For a row a*r[i] + b*sum(other rates) = 0, the share is -b/(a-b).
// An unrecognized equation leaves its variants free in the relaxation.
function dispatchShares(parsed,recipes,original,mapped) {
    const groups = new Map(recipes.filter(g=>!g.whole).map(g=>[g.rate,g]));
    const shares = new Map();
    for (const {lo,hi,coefficients} of parsed.rows) {
        if (lo!==0 || hi!==0 || !coefficients.length) continue;
        const column = mapped.get(coefficients[0][0]);
        if (!groups.has(column) || !coefficients.every(([v])=>mapped.get(v)===column)) continue;
        const values = new Map(coefficients), variants = original.get(column);
        if (variants.length<2) continue;
        for (const v of variants) {
            const a = values.get(v) || 0, b = values.get(variants[0]===v?variants[1]:variants[0]) || 0;
            if (a===b || !variants.every(u=>u===v || (values.get(u)||0)===b)) continue;
            const share = -b/(a-b);
            if (share>=0 && share<=1) shares.set(v,share);
        }
    }
    return shares;
}

// The best LP value for each proposed worker pool is an upper bound on its
// use even when routes, measured dispatch or crop jobs change. Reuse one
// simplex basis while pricing all pools. A timeout simply drops that row.
export function pricePoolsOnLp(highs, lp, pools) {
    if (!pools.length) return [];
    const model = highs.createModel({format:'lp',data:lp});
    const uppers = new Array(pools.length).fill(undefined);
    try {
        const count = model.getDimensions().numCols;
        const native = new Map(Array.from({length:count},(_,i)=>[Number(model.getColName(i).slice(1)),i]));
        model.changeColsCost({kind:'range',from:0,to:count-1},Array(count).fill(0));
        let previous = [];
        for (let pi = 0; pi < pools.length; pi++) {
            const pool = pools[pi];
            const termsList = pool.terms ?? pool;
            const terms = termsList.map(([v,c])=>[native.get(v),c]).sort(([a],[b])=>a-b);
            if (terms.some(([v])=>v==null)) continue;
            if (previous.length) model.changeColsCost({kind:'set',indices:previous},previous.map(()=>0));
            previous = terms.map(([v])=>v);
            model.changeColsCost({kind:'set',indices:previous},terms.map(([,c])=>c));
            model.zeroAllClocks();
            model.run();
            if (model.getModelStatus()===highs.constants.modelStatus.optimal) {
                const u = model.getObjectiveValue()+1e-9;
                uppers[pi] = u;
                if (pool && typeof pool === 'object' && !Array.isArray(pool)) pool.upper = u;
            }
        }
    } finally {
        model.dispose();
    }
    return uppers;
}

function buildStagePoolEntries(problem, pools, parsed) {
    const ranges = problem.stage_var_ranges;
    if (!(ranges?.length > 1) || !parsed) return null;
    const byStage = new Map();
    const globalPools = [];
    for (const pool of pools) {
        const k = pool.stageIdx ?? -1;
        if (k >= 0 && k < ranges.length) {
            if (!byStage.has(k)) byStage.set(k, []);
            byStage.get(k).push(pool);
        } else {
            globalPools.push(pool);
        }
    }
    const stages = [];
    for (const [k, sPools] of byStage) {
        const [lo, hi] = ranges[k];
        const rLines = [];
        for (let r = 0; r < parsed.rows.length; r++) {
            const {coefficients, lo: rLo, hi: rHi} = parsed.rows[r];
            if (!coefficients.length || !coefficients.every(([v]) => v >= lo && v < hi)) continue;
            const lhs = coefficients.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
            if (rLo === rHi && Number.isFinite(rLo)) rLines.push(` c${rLines.length}: ${lhs} = ${rLo}`);
            else {
                if (Number.isFinite(rLo)) rLines.push(` c${rLines.length}: ${lhs} >= ${rLo}`);
                if (Number.isFinite(rHi)) rLines.push(` c${rLines.length}: ${lhs} <= ${rHi}`);
            }
        }
        const bLines = [];
        for (let v = lo; v < hi; v++) {
            const [vLo, vHi] = parsed.bounds[v];
            bLines.push(Number.isFinite(vHi) ? ` ${vLo} <= x${v} <= ${vHi}` : ` x${v} >= ${vLo}`);
        }
        const sLp = `Maximize\n obj: 0 x${lo}\nSubject To\n${rLines.join('\n')}\nBounds\n${bLines.join('\n')}\nEnd\n`;
        stages.push({ k, sLp, sPools });
    }
    return { stages, globalPools };
}

function workerPoolBounds(highs, problem, pools, parsed = null) {
    if (!pools.length) return;
    const split = buildStagePoolEntries(problem, pools, parsed);
    if (split) {
        for (const { sLp, sPools } of split.stages) pricePoolsOnLp(highs, sLp, sPools);
        if (split.globalPools.length) {
            pricePoolsOnLp(highs, problem.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'), split.globalPools);
        }
        return;
    }
    pricePoolsOnLp(highs, problem.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'), pools);
}

async function workerPoolBoundsAsync(highs, problem, pools, parsed, evalPoolBounds) {
    if (!pools.length) return;
    const split = evalPoolBounds ? buildStagePoolEntries(problem, pools, parsed) : null;
    if (!split) {
        workerPoolBounds(highs, problem, pools, parsed);
        return;
    }
    const jobs = [];
    let firstLocal = true;
    for (const { sLp, sPools } of split.stages) {
        if (firstLocal) {
            firstLocal = false;
            jobs.push({ local: true, sLp, sPools });
        } else {
            jobs.push({
                local: false,
                sPools,
                promise: evalPoolBounds(sLp, sPools.map(p => p.terms)).then(uppers => {
                    if (Array.isArray(uppers)) {
                        for (let i = 0; i < sPools.length; i++) {
                            if (Number.isFinite(uppers[i])) sPools[i].upper = uppers[i];
                        }
                    } else {
                        pricePoolsOnLp(highs, sLp, sPools);
                    }
                }),
            });
        }
    }
    for (const job of jobs) {
        if (job.local) pricePoolsOnLp(highs, job.sLp, job.sPools);
    }
    if (split.globalPools.length) {
        pricePoolsOnLp(highs, problem.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'), split.globalPools);
    }
    await Promise.all(jobs.filter(j => !j.local).map(j => j.promise));
}

// Solve the smaller material-balance and physical-capacity problem before
// choosing the individual workers. A pattern is only a proposal for the full
// planner, which still chooses staffing, routes and ingredient availability.
function prepareEconomicRecipeCounts(highs, problem, {input,timeLimit=1.5,multiStageTight=false,allowContinuousWorkshops=false,includeInfra=false,speedSplit=null,includePower=false}={}) {
    if (!(timeLimit>0) || !problem.production_only || !problem.recipe_options?.length ||
        !Array.isArray(problem.integer_groups) || problem.variables!==problem.variable_keys?.length) return null;
    const parsed = parseLinearLp(problem.lp,problem.variables,false,false);
    if (!parsed || parsed.bounds.some(([lo])=>lo<0)) return null;
    const mapped = new Map(), original = new Map(), bounds = new Map();
    const groups = new Map(), index = new Map(problem.variable_keys.map((key,i)=>[key,i]));
    const capacities = new Map(problem.integer_groups.map(([name,,capacity])=>[name,capacity]));
    const pooledSites = new Map((problem.recipe_variables || []).filter(([v])=>
        parsed.integers[v] && /^(?:s\d+:)?continuous_site:/.test(problem.variable_keys[v])));
    for (const [v,name] of pooledSites) {
        if (!capacities.has(name)) capacities.set(name,parsed.bounds[v][1]);
    }
    const pooledRecipes = new Set(pooledSites.values());
    const cycles = new Map();
    for (const {hi,coefficients} of parsed.rows) {
        if (hi>0 || coefficients.length!==2) continue;
        const rate = coefficients.find(([v,c])=>c>0 && /^(?:s\d+:)?rate:/.test(problem.variable_keys[v]));
        const site = coefficients.find(([v,c])=>c<0 && /^(?:s\d+:)?units:/.test(problem.variable_keys[v]));
        if (rate && site) cycles.set(rate[0],[site[0],rate[1]/-site[1]]);
    }
    const members = input?.roster?.members;
    function assign(v,column,limits) {
        mapped.set(v,column);
        if (!original.has(column)) original.set(column,[]);
        original.get(column).push(v);
        bounds.set(column,limits);
    }
    for (const [rate,name,facility,source,electric,seconds] of problem.recipe_options) {
        const rawKey = problem.variable_keys[rate];
        const stagePrefix = rawKey.match(/^s\d+:/)?.[0] || '';
        const variant = rawKey.slice(stagePrefix.length + 5);
        const site = index.get(`${stagePrefix}units:${variant}`);
        const capacity = cycles.get(rate);
        const whole = !!parsed.integers[site];
        const isContinuousWorkshop = allowContinuousWorkshops && (facility === 'Woodworking Bench' || facility === 'Chimney Kiln');
        if (site==null || (!whole && !pooledRecipes.has(name) && !isContinuousWorkshop) || (!capacities.has(name) && !isContinuousWorkshop) || !(seconds>0)
            || !capacity || capacity[0]!==site || capacity[1]<seconds) return null;
        // Harvest workers with different speeds must share the available roster.
        // The grouped processor can choose its fastest worker in this search.
        const crew = (multiStageTight || source) && members ? variant.match(/__byowned:(\d+)#/) : null;
        const doSpeedSplit = Boolean(speedSplit);
        const speedKey = ((doSpeedSplit || source) && members) ? seconds : 0;
        const key = JSON.stringify([stagePrefix,name,facility,electric,variant.includes('__uncovered'),speedKey,whole]);
        let group = groups.get(key);
        if (!group) {
            const id = groups.size;
            group = {stage:stagePrefix,name,facility,seconds,source,whole,workers:new Set(),limited:true,rate:'r'+id,site:'n'+id};
            groups.set(key,group);
        }
        group.seconds = Math.min(seconds,group.seconds);
        if (crew && members[Number(crew[1])]) group.workers.add(Number(crew[1]));
        else group.limited = false;
        assign(rate,group.rate,[0,Infinity]);
        assign(site,group.site,[0,Infinity]);
    }
    const activeCols = new Map();
    const keepColRe = includeInfra
        ? (includePower
            ? /^(?:(?:s\d+:)?(?:sold:|pace#|generators#|powered_units#|crop_variety#|active:|environment:|pair_relax:|env_alloc:|pair_alloc:|staff:)|inv\d+:|coin_inv\d+|proc_days)/
            : /^(?:(?:s\d+:)?(?:sold:|pace#|generators#|crop_variety#|active:|environment:|pair_relax:|env_alloc:|pair_alloc:|staff:)|inv\d+:|coin_inv\d+|proc_days)/)
        : (includePower
            ? /^(?:(?:s\d+:)?(?:sold:|pace#|generators#|powered_units#|crop_variety#|active:)|inv\d+:|coin_inv\d+|proc_days)/
            : /^(?:(?:s\d+:)?(?:sold:|pace#|generators#|crop_variety#|active:)|inv\d+:|coin_inv\d+|proc_days)/);
    const activeIntRe = includeInfra
        ? (includePower
            ? /^(?:s\d+:)?(?:active:|environment:|pair_relax:|staff:|generators#|powered_units#)/
            : /^(?:s\d+:)?(?:active:|environment:|pair_relax:|staff:|generators#)/)
        : (includePower
            ? /^(?:s\d+:)?(?:active:|powered_units#)/
            : /^(?:s\d+:)?active:/);
    for (const [v,key] of problem.variable_keys.entries()) {
        if (pooledSites.has(v)||keepColRe.test(key)) {
            assign(v,'s'+v,parsed.bounds[v]);
            if (parsed.integers[v] && activeIntRe.test(key)) activeCols.set('s'+v,key);
        }
    }
    const rows = new Set(), objective = new Map();
    function addRow(terms,sense,rhs) {
        if (terms.length) rows.add(expression(terms)+' '+sense+' '+rhs);
    }
    // Tie-break cancellation can leave a tiny signed residual on a staffing
    // column. Price positive unmapped terms at full numerical scale in the
    // original LP. Negative terms can be omitted for an upper bound.
    const residual = parsed.costs.flatMap((c,v)=>c>0 && !mapped.has(v)?[[v,c]]:[]);
    const scale = residual.reduce((largest,[,c])=>Math.max(largest,c),0);
    const excessPools = [];
    if (scale) {
        const ranges = problem.stage_var_ranges;
        if (ranges?.length > 1) {
            const byStage = new Map();
            const globalTerms = [];
            for (const [v, c] of residual) {
                const k = ranges.findIndex(([lo, hi]) => v >= lo && v < hi);
                if (k >= 0) {
                    if (!byStage.has(k)) byStage.set(k, []);
                    byStage.get(k).push([v, c / scale]);
                } else {
                    globalTerms.push([v, c / scale]);
                }
            }
            for (const [stageIdx, terms] of byStage) excessPools.push({ stageIdx, terms });
            if (globalTerms.length) excessPools.push({ terms: globalTerms });
        } else {
            excessPools.push({ terms: residual.map(([v, c]) => [v, c / scale]) });
        }
    }
    for (const [column,variables] of original) {
        const cost = Math.max(...variables.map(v=>parsed.costs[v]));
        if (cost) objective.set(column,cost);
    }
    const siteLimits = new Map([...groups.values()].map(g=>[g.site,
        original.get(g.site).reduce((sum,v)=>sum+parsed.bounds[v][1],0)]));
    // Keep rows that use only mapped variables. The most favorable coefficient
    // accommodates all distributions of the merged rate among its variants.
    for (const {coefficients,lo,hi} of parsed.rows) {
        if (!coefficients.every(([v])=>mapped.has(v))) continue;
        const values = new Map();
        for (const [v,c] of coefficients) {
            const column = mapped.get(v);
            if (!values.has(column)) values.set(column,[]);
            values.get(column).push(c);
        }
        for (const [column,coeffs] of values) if (coeffs.length<original.get(column).length) coeffs.push(0);
        if (Number.isFinite(hi) && coefficients.every(([,c])=>c>=0)) {
            // A nonnegative capacity row bounds each complete group of sites.
            for (const [column,coeffs] of values) {
                const factor = Math.min(...coeffs);
                if (factor>0 && siteLimits.has(column))
                    siteLimits.set(column,Math.min(siteLimits.get(column),hi/factor));
            }
        }
        for (const [sense,rhs] of [['>=',lo],['<=',hi]]) {
            if (!Number.isFinite(rhs)) continue;
            const terms = [];
            for (const [column,coeffs] of values) {
                const c = sense==='>=' ? Math.max(...coeffs) : Math.min(...coeffs);
                if (c) terms.push([column,c]);
            }
            addRow(terms,sense,rhs);
        }
    }
    for (const g of groups.values()) bounds.set(g.site,[0,Math.max(capacities.get(g.name) ?? 0,siteLimits.get(g.site))]);
    for (const sites of requiredRecipeSites(problem,parsed)) {
        if (sites.every(v=>mapped.has(v))) addRow([...new Set(sites.map(v=>mapped.get(v)))].map(id=>[id,1]),'>=',1);
    }
    const recipes = [...groups.values()];
    const shares = dispatchShares(parsed,recipes,original,mapped);
    for (const g of recipes.filter(g=>!g.whole)) {
        const fastest = g.seconds;
        for (const rate of original.get(g.rate)) g.seconds += (shares.get(rate)||0)*(cycles.get(rate)[1]-fastest);
    }
    const pools = [];
    const workerSets = new Set(recipes.filter(g=>g.limited).map(g=>`${g.stage||''}|${[...g.workers].sort((a,b)=>a-b).join(',')}`));
    for (const pool of workerSets) {
        const [st, wStr] = pool.split('|');
        const stageIdx = st ? Number(st.slice(1, -1)) : -1;
        const workers = new Set(wStr.split(',').map(Number));
        const eligible = recipes.filter(g=>g.limited && (g.stage||'')===st && [...g.workers].every(id=>workers.has(id)));
        const columns = eligible.map(g=>input.roster.residents?.includes(g.facility) ? [g.site,1] : [g.rate,g.seconds]);
        pools.push({stageIdx,columns,terms:columns.flatMap(([column,c])=>original.get(column).map(v=>[v,c]))});
    }
    if (multiStageTight) {
        const stagesSeen = new Set(recipes.filter(g=>g.limited).map(g=>g.stage||''));
        for (const st of stagesSeen) {
            const eligible = recipes.filter(g=>g.limited && (g.stage||'')===st);
            if (!eligible.length) continue;
            const stageIdx = st ? Number(st.slice(1, -1)) : -1;
            const columns = eligible.map(g=>input.roster.residents?.includes(g.facility) ? [g.site,1] : [g.rate,g.seconds]);
            pools.push({stageIdx,columns,terms:columns.flatMap(([column,c])=>original.get(column).map(v=>[v,c]))});
        }
    }
    for (const g of recipes.filter(g=>g.source && !g.whole)) {
        // A dispatch rule can assign the fast harvest to just one of several
        // otherwise interchangeable workers. Price that recipe's actual
        // worker-days on its own as well as the shared capacity of its pool.
        const stageIdx = g.stage ? Number(g.stage.slice(1, -1)) : -1;
        pools.push({stageIdx,columns:[[g.rate,g.seconds]],terms:original.get(g.rate).map(v=>[v,g.seconds])});
    }
    const allPools = [...pools, ...excessPools];
    return { parsed, problem, index, original, addRow, objective, rows, bounds, recipes, pools, pooledSites, activeCols, scale, excessPools, allPools };
}

function finishEconomicRecipeCounts(highs, prep, {maxNodes=256,lastStageOnly=false,lastStagesCount=null,mipHeuristicEffort=null,mipRelGap=0.0001,mipHeuristicRunRens=null,mipHeuristicRunRins=null,mipHeuristicRunFeasibilityJump=null,mipAllowCutSeparationAtNodes=null,mipPscostMinReliable=null,mipDetectSymmetry=null,randomSeed=null,mipMaxStartNodes=null,relaxedTolerance=false,mipIterations=null,warmValues=null}={}) {
    const { parsed, problem, index, original, addRow, objective, rows, bounds, recipes, pools, pooledSites, activeCols, scale, excessPools } = prep;
    if (excessPools.some(ep => !Number.isFinite(ep.upper))) return null;
    for (const pool of pools) if (Number.isFinite(pool.upper)) addRow(pool.columns,'<=',pool.upper);
    for (const g of recipes) addRow([[g.rate,g.seconds],[g.site,-1]],'<=',0);
    // Dispatched worker shares are fractional. The separate native reservation
    // is integral and counts once across every participating worker.
    const sites = new Map(recipes.filter(g=>g.whole).map(g=>[g.site,g.name]));
    for (const [v,name] of pooledSites) sites.set('s'+v,name);
    // Every physical allocation has an integral total per recipe. The compact
    // model can split that total across variants while pricing the upper bound.
    const sitesByRecipe = new Map();
    for (const [site,name] of sites) {
        if (!sitesByRecipe.has(name)) sitesByRecipe.set(name,[]);
        sitesByRecipe.get(name).push(site);
    }
    const totals = new Map();
    const totalSources = new Map();
    for (const [name,columns] of sitesByRecipe) {
        let total = columns[0];
        if (columns.length>1) {
            total = 't'+totals.size;
            addRow([...columns.map(site=>[site,1]),[total,-1]],'=',0);
            bounds.set(total,[0,Infinity]);
            totalSources.set(total,columns);
        }
        totals.set(total,name);
    }
    let generalKeys = [...totals.keys()];
    const keepStages = lastStagesCount > 0 ? lastStagesCount : (lastStageOnly ? 1 : 0);
    if (keepStages > 0) {
        let maxStage = -1;
        for (const name of totals.values()) {
            const m = /^s(\d+):/.exec(name);
            if (m) maxStage = Math.max(maxStage, Number(m[1]));
        }
        if (maxStage >= 0) {
            const filtered = generalKeys.filter(v => {
                const m = /^s(\d+):/.exec(totals.get(v) || '');
                return m && Number(m[1]) > maxStage - keepStages;
            });
            if (filtered.length) generalKeys = filtered;
            for (const [col, key] of activeCols) {
                const m = /^s(\d+):/.exec(key);
                if (m && Number(m[1]) > maxStage - keepStages) generalKeys.push(col);
            }
        }
    } else {
        for (const col of activeCols.keys()) generalKeys.push(col);
    }
    const lp = ['Maximize',' obj: '+expression(objective),'Subject To',
        ...[...rows].map((s,i)=>` c${i}: ${s}`),'Bounds',
        ...[...bounds].map(([v,[lo,hi]])=>Number.isFinite(hi) ? ` ${lo} <= ${v} <= ${hi}` : ` ${v} >= ${lo}`),
        'General',...generalKeys.map(v=>' '+v),'End'].join('\n');
    const model = highs.createModel({format:'lp',data:lp});
    try {
        // The compact model can cheaply compare hundreds of building-count patterns.
        const effort = mipHeuristicEffort != null ? mipHeuristicEffort : (lastStageOnly ? 0 : null);
        model.options.set({mip_max_nodes:maxNodes,mip_rel_gap:mipRelGap,...(effort != null ? {mip_heuristic_effort:effort} : {}),...(mipHeuristicRunRens != null ? {mip_heuristic_run_rens:mipHeuristicRunRens} : {}),...(mipHeuristicRunRins != null ? {mip_heuristic_run_rins:mipHeuristicRunRins} : {}),...(mipHeuristicRunFeasibilityJump != null ? {mip_heuristic_run_feasibility_jump:mipHeuristicRunFeasibilityJump} : {}),...(mipAllowCutSeparationAtNodes != null ? {mip_allow_cut_separation_at_nodes:mipAllowCutSeparationAtNodes} : {}),...(mipPscostMinReliable != null ? {mip_pscost_minreliable:mipPscostMinReliable} : {}),...(mipDetectSymmetry != null ? {mip_detect_symmetry:mipDetectSymmetry} : {}),...(randomSeed != null ? {random_seed:randomSeed} : {}),...(mipMaxStartNodes != null ? {mip_max_start_nodes:mipMaxStartNodes} : {}),...(relaxedTolerance ? {primal_feasibility_tolerance:1e-7,dual_feasibility_tolerance:1e-7} : {})});
        if (warmValues) {
            try {
                let warmArr = null;
                if (Array.isArray(warmValues) && warmValues.length === problem.variables) {
                    warmArr = Float64Array.from(warmValues);
                } else if (Array.isArray(warmValues.pairs)) {
                    warmArr = new Float64Array(problem.variables);
                    for (const [k, val] of warmValues.pairs) {
                        if (k.includes('powered_units#')) continue;
                        const vi = index.get(k);
                        if (vi != null) warmArr[vi] = val;
                    }
                    // Recompute powered_units# directly from full problem rows so pruned ordinals never mismatch.
                    for (const { hi, coefficients } of parsed.rows) {
                        if (hi > 1e-9) continue;
                        let pVar = -1;
                        let sumPos = 0;
                        let ok = true;
                        for (const [v, c] of coefficients) {
                            const vk = problem.variable_keys[v] || '';
                            if (c < -0.5 && vk.includes('powered_units#')) {
                                if (pVar >= 0) { ok = false; break; }
                                pVar = v;
                            } else if (c > 0) {
                                sumPos += c * (warmArr[v] || 0);
                            } else {
                                ok = false; break;
                            }
                        }
                        if (ok && pVar >= 0 && sumPos > 1e-9) {
                            warmArr[pVar] = Math.max(warmArr[pVar], Math.ceil(sumPos - 1e-7));
                        }
                    }
                }
                if (warmArr) {
                    const generalSet = new Set(generalKeys);
                    const wholeNSet = new Set(recipes.filter(g => g.whole).map(g => g.site));
                    const colValMap = new Map();
                    for (const [col, vars] of original) {
                        let s = 0;
                        for (const v of vars) s += warmArr[v] || 0;
                        colValMap.set(col, (generalSet.has(col) || wholeNSet.has(col)) ? Math.round(s) : s);
                    }
                    for (const [tot, cols] of totalSources) {
                        let s = 0;
                        for (const c of cols) s += colValMap.get(c) || 0;
                        colValMap.set(tot, Math.round(s));
                    }
                    const numCols = model.getDimensions().numCols;
                    const colValue = new Array(numCols);
                    for (let i = 0; i < numCols; i++) {
                        colValue[i] = colValMap.get(model.getColName(i)) ?? 0;
                    }
                    model.setSolution({ colValue });
                }
            } catch (_) { /* ignore warm-start errors */ }
        }
        if (mipIterations > 0) runPlanModel(model, highs, mipIterations);
        else model.run();
        if (model.getModelStatus()===highs.constants.modelStatus.infeasible) {
            return Object.assign(new Map(),{infeasible:true});
        }
        const excessUpper = excessPools.reduce((sum, ep) => sum + (ep.upper || 0), 0);
        const dual = model.info.get('mip_dual_bound');
        if (model.info.get('primal_solution_status')!==highs.constants.solutionStatus.feasible) {
            if (Number.isFinite(dual) && dual < 1e25) {
                const onlyBound = new Map();
                onlyBound.upper = dual + excessUpper * scale + 1e-7;
                onlyBound.proven = false;
                return onlyBound;
            }
            return null;
        }
        const values = model.getSolution().colValue;
        const selected = new Map();
        const rates = new Map(recipes.map(group=>[group.rate,group]));
        const load = new Map();
        for (let i=0;i<values.length;i++) {
            const column = model.getColName(i);
            const name = totals.get(column);
            if (name && values[i]>=0.5) selected.set(name,Math.round(values[i]));
            const group = rates.get(column);
            if (group) load.set(group.name,(load.get(group.name) || 0)+values[i]*group.seconds);
        }
        // Omit idle capacity from the staffing hint. The full model checks
        // whether the proposed sites can actually support the production rates.
        for (const [name,count] of selected) {
            const needed = Math.ceil((load.get(name) || 0)-1e-8);
            if (needed<=0) selected.delete(name);
            else if (needed<count) selected.set(name,needed);
        }
        // The integer sums, natural capacity limits and cycle times are the
        // planner's recipe metadata. Merging columns relaxes every retained
        // row and every missing row is dropped. Only the resulting dual bound
        // can certify income. Its primal solution supplies site hints.
        const objVal = model.getObjectiveValue();
        if (Number.isFinite(objVal))
            selected.objective = objVal + excessUpper * scale;
        if (Number.isFinite(dual) && dual<1e25)
            selected.upper = Math.max(dual,objVal)+excessUpper*scale+1e-7;
        selected.proven = model.getModelStatus() === highs.constants.modelStatus.optimal;
        return (selected.size || Number.isFinite(selected.upper)) ? selected : null;
    } finally {
        model.dispose();
    }
}

export function economicRecipeCounts(highs, problem, opts = {}) {
    const prep = prepareEconomicRecipeCounts(highs, problem, opts);
    if (!prep) return null;
    workerPoolBounds(highs, problem, prep.allPools, prep.parsed);
    return finishEconomicRecipeCounts(highs, prep, opts);
}

export async function economicRecipeCountsAsync(highs, problem, opts = {}) {
    const prep = prepareEconomicRecipeCounts(highs, problem, opts);
    if (!prep) return null;
    await workerPoolBoundsAsync(highs, problem, prep.allPools, prep.parsed, opts.evalPoolBounds);
    return finishEconomicRecipeCounts(highs, prep, opts);
}

function fixedRecipeSites(problem) {
    const sites = new Map(problem.integer_groups.map(([name,terms])=>[name,terms.map(([v])=>v)]));
    const shared=new Set();
    for (const [v,name] of problem.recipe_variables) {
        if (!problem.variable_keys[v].startsWith('continuous_site:')) continue;
        shared.add(name);
        if (!sites.has(name)) sites.set(name,[]);
        sites.get(name).push(v);
    }
    return {sites,shared};
}

// Condition the executable model on the proposed site counts, then select
// worker alternatives using its continuous relaxation. These additional rows
// make a local search. They supply no global income bound.
export function economicCountNeighborhood(highs,problem,counts,minimumIncome=0,{upperOnly=false}={}) {
    if (!counts?.size || !Number.isFinite(minimumIncome) || minimumIncome<0 || !problem.production_only ||
        !Array.isArray(problem.integer_groups) || !problem.recipe_options?.length) return null;
    const {sites,shared}=fixedRecipeSites(problem);
    if ([...counts].some(([name,n])=>!sites.has(name)||!Number.isSafeInteger(n)||n<0)) return null;
    const op = upperOnly ? '<=' : '=';
    const rows = [...sites].map(([name,columns],i)=>
        ` local_sites_${i}: ${columns.map(v=>'x'+v).join(' + ')} ${op} ${counts.get(name) || 0}`);
    const earnings = expression(problem.primary_objective.map(([v,c])=>['x'+v,c]));
    if(minimumIncome>0)rows.push(` local_income: ${earnings} >= ${minimumIncome}`);
    const restrict = () => problem.lp.replace('\nBounds\n','\n'+rows.join('\n')+'\nBounds\n');
    const relaxation = highs.solve(restrict().replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'));
    if (relaxation.Status!=='Optimal' || !relaxation.Columns) return null;
    const index = new Map(problem.variable_keys.map((k,i)=>[k,i]));
    for (const [rate,name,,source,electric] of problem.recipe_options) {
        const key = problem.variable_keys[rate];
        if (source || electric || shared.has(name) || !key.includes('__byowned:') || relaxation.Columns['x'+rate]?.Primal>1e-10) continue;
        const site = index.get(key.replace(/^((?:s\d+:)?)(?:rate:)/, '$1units:'));
        if (site!=null) rows.push(` local_worker_${site}: x${site} = 0`);
    }
    // The relaxation also bounds the subsequently restricted worker choices.
    return {...problem,lp:restrict(),continuousRestricted:true,localIncomeUpper:relaxation.ObjectiveValue};
}

// Price removing each occupied workshop from a provisional layout. These LPs
// guide the next integer fit only. The measured layout still gets its own audit.
export function priceIdleWorkshop(highs,problem,counts,minimumIncome) {
    if(!counts?.size || !problem.recipe_options?.length || !highs.createModel)return null;
    const facilities=new Map();
    for(const [,recipe,facility] of problem.recipe_options){
        if(!counts.get(recipe))continue;
        if(facilities.has(recipe) && facilities.get(recipe)!==facility)return null;
        facilities.set(recipe,facility);
    }
    if(new Set(facilities.values()).size<2)return null;
    const local=economicCountNeighborhood(highs,problem,counts,minimumIncome);
    if(!local)return null;
    const recipes=[...fixedRecipeSites(problem).sites.keys()];
    const groups=new Map();
    const model=highs.createModel({format:'lp',data:local.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd')});
    let selected=null,estimatedIncome=minimumIncome;
    try{
        const {numRows}=model.getDimensions();
        for(let row=0;row<numRows;row++){
            const match=/^local_sites_(\d+)$/.exec(model.getRowName(row));
            if(!match)continue;
            const recipe=recipes[Number(match[1])],count=counts.get(recipe),facility=facilities.get(recipe);
            if(!count || !facility)continue;
            if(!groups.has(facility))groups.set(facility,[]);
            groups.get(facility).push({row,recipe,count});
        }
        for(const group of groups.values()){
            const rows={kind:'set',indices:group.map(entry=>entry.row)};
            const zero=group.map(()=>0),original=group.map(entry=>entry.count);
            model.changeRowsBounds(rows,zero,zero);
            model.run();
            if(model.getModelStatus()===highs.constants.modelStatus.optimal && model.getObjectiveValue()>estimatedIncome){
                estimatedIncome=model.getObjectiveValue();
                selected=group;
            }
            model.changeRowsBounds(rows,original,original);
        }
    }finally{model.dispose();}
    if(!selected)return null;
    const reduced=new Map(counts);
    for(const {recipe} of selected)reduced.delete(recipe);
    const fit=economicCountNeighborhood(highs,problem,reduced,minimumIncome);
    return fit?{model:fit,estimatedIncome}:null;
}
