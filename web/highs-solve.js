import * as reuse from './highs-reuse.js';
const configuredOptions = new WeakMap();
const FULL_PLAN_EFFORT = 30;
const FULL_PLAN_NODE_LIMIT = 2048;

// Main-plan passes use a fixed branch-and-bound effort. LPs run to completion.
// A slower computer therefore explores the same tree before returning an incumbent.
export function planSearchOptions({time_limit: effort = FULL_PLAN_EFFORT, ...options}) {
    // Keep the short witness and repair passes cheap before the full search.
    const nodes = effort >= FULL_PLAN_EFFORT ? FULL_PLAN_NODE_LIMIT : Math.max(1, Math.ceil(effort / 2));
    // A single root node can spend hundreds of thousands of LP iterations on
    // cuts or restarts. Use the planner’s work scale once a feasible shift exists.
    const incumbentIterations = options.mipIterations == null ? 4000 * Math.max(1, effort) : undefined;
    const mipIterations = options.mipIterations ?? (incumbentIterations != null ? Math.max(40000, incumbentIterations * 4) : undefined);
    return {mip_max_nodes: nodes, incumbentIterations, mipIterations, ...options};
}

// A single MIP node may itself solve many LPs. Count their iterations as well
// as nodes so two equally large trees cannot differ arbitrarily in cost.
export function runPlanModel(model, highs, mipIterations, reachesCeiling, incumbentIterations, minDual) {
    if (!highs?.constants?.callbackType || (!mipIterations && !reachesCeiling && !incumbentIterations && minDual == null)) return model.run();
    let attained=false;
    const callback=highs.constants.callbackType;
    const events={[callback.mipInterrupt]:event=>{
        const iterations=event.data.mip_total_lp_iterations;
        if(attained || (mipIterations && iterations>=mipIterations)
            || (incumbentIterations && iterations>=incumbentIterations && Number.isFinite(event.data.mip_primal_bound))
            || (minDual!=null && Number.isFinite(event.data.mip_dual_bound) && event.data.mip_dual_bound<=minDual))
            event.interrupt();
    }};
    if(reachesCeiling)events[callback.mipImprovingSolution]=({data})=>{
        attained=reachesCeiling(data.mip_solution);
    };
    return model.run(events);
}

export function searchStopped(status, statuses) {
    return [statuses.timeLimit, statuses.iterationLimit, statuses.solutionLimit, statuses.interrupted].includes(status);
}

function applyOptions(model, options) {
    let state = configuredOptions.get(model);
    if (!state) { state={defaults:new Map(),previous:[]}; configuredOptions.set(model,state); }
    const next = {...options};
    for (const name of state.previous) if (!(name in next)) {
        const value=state.defaults.get(name);
        // The JS setter rejects non-finite numbers. HiGHS accepts its native
        // option spelling when restoring an unbounded target on a reused model.
        next[name]=value===-Infinity?'-inf':value===Infinity?'inf':value;
    }
    for (const name of Object.keys(options)) if (!state.defaults.has(name)) state.defaults.set(name,model.options.get(name));
    // Reset only caller-controlled options. resetOptions() would also reset the WASM
    // wrapper's protected single-thread settings and change subsequent search behavior.
    model.options.set(next);
    state.previous=Object.keys(options);
}

// Column names preserve worker identity while a native model is updated between stages.
// Reuse is bounded to one model per runtime; unsupported LP syntax takes a fresh model.
export function solveWithIncumbent(highs, problem, options, incumbent, reuseModel = true) {
    const {model,names,persistent} = reuse.acquireModel(highs,problem,reuseModel);
    try {
        const integerModel = /\nGeneral\n\s*x\d/.test(problem.lp);
        if (integerModel) model.clearSolver();
        model.zeroAllClocks();
        const {mipIterations,incumbentIterations,primaryCeiling,minDual,exactPureLpWarm,...nativeOptions} = options;
        applyOptions(model,nativeOptions);
        if (incumbent?.length === problem.variables) {
            const keys = problem.variable_keys;
            let hasExtra = false, allExtraZero = true;
            if (integerModel && keys?.length === problem.variables) {
                for (let v = 0; v < keys.length; v++) {
                    if (!keys[v]?.startsWith('extra#') && !keys[v]?.includes(':extra#')) continue;
                    hasExtra = true;
                    if (Math.abs(incumbent[v] ?? 0) > 1e-12) { allExtraZero = false; break; }
                }
            }
            const tryExactPureLp = Boolean(exactPureLpWarm && reuseModel && integerModel && !(hasExtra && allExtraZero));
            let warmSet = false;
            if (tryExactPureLp) {
                const genIdx = problem.lp.indexOf('\nGeneral\n');
                const bndIdx = problem.lp.indexOf('\nBounds\n');
                if (genIdx > bndIdx && bndIdx >= 0) {
                    const ints = new Set(Array.from(problem.lp.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                    let allIntFinite = true;
                    const bndLines = problem.lp.slice(bndIdx + 8, genIdx).split('\n').map(line => {
                        const bm = line.match(/\bx(\d+)\b/);
                        if (!bm) return line;
                        const v = Number(bm[1]);
                        if (!ints.has(v)) return line;
                        const val = incumbent[v];
                        if (!Number.isFinite(val) || Math.abs(val - Math.round(val)) > 1e-4) { allIntFinite = false; return line; }
                        const rVal = Math.round(val);
                        return ` ${rVal} <= x${v} <= ${rVal}`;
                    });
                    if (allIntFinite) {
                        const pureLp = problem.lp.slice(0, bndIdx + 8) + bndLines.join('\n') + '\nEnd\n';
                        const repModel = highs.createModel({ format: 'lp', data: pureLp });
                        try {
                            const repTol = Math.max(1e-9, nativeOptions.primal_feasibility_tolerance ?? 1e-7);
                            repModel.options.set({ primal_feasibility_tolerance: repTol, dual_feasibility_tolerance: repTol });
                            repModel.run();
                            if (repModel.getModelStatus() === highs.constants.modelStatus.optimal
                                && repModel.info.get('primal_solution_status') === highs.constants.solutionStatus.feasible) {
                                const repSol = repModel.getSolution().colValue;
                                if (repSol?.length === names.length) {
                                    const repByName = new Map();
                                    for (let ri = 0; ri < repSol.length; ri++) repByName.set(repModel.getColName(ri), repSol[ri]);
                                    const aligned = names.map(nm => repByName.get(nm) ?? 0);
                                    if (aligned.every(Number.isFinite)) {
                                        model.setSolution({ colValue: aligned });
                                        warmSet = true;
                                    }
                                }
                            }
                        } catch (_) { /* fall through */ } finally { repModel.dispose(); }
                    }
                }
            }
            const repairWarm = Boolean(!warmSet && reuseModel && integerModel
                && keys?.length === problem.variables
                && ((hasExtra && allExtraZero) || tryExactPureLp)
                && (options.mip_rel_gap ?? 0) > 0 && (options.mip_max_nodes ?? Infinity) <= 512);
            if (warmSet) {
                // Seeded with exact feasible solution from pure LP completion.
            } else if (repairWarm) {
                const sec = problem.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/)?.[1] ?? '';
                const ints = new Set(Array.from(sec.matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                const parts = problem.lp.split('\nBounds\n');
                const genIdx = (parts[1] || '').indexOf('\nGeneral\n');
                const bndLines = (genIdx >= 0 ? parts[1].slice(0, genIdx) : parts[1] || '').split('\n');
                const bndMap = new Map();
                for (let bi = 0; bi < bndLines.length; bi++) {
                    const bm = bndLines[bi].match(/\bx(\d+)\b/);
                    if (bm) bndMap.set(Number(bm[1]), bi);
                }
                const fixedInts = new Set();
                for (const v of ints) {
                    if (!keys[v]?.includes(':units:')) continue;
                    const val = incumbent[v];
                    if (Number.isFinite(val) && Math.abs(val - Math.round(val)) < 1e-5) {
                        const rVal = Math.round(val);
                        const bi = bndMap.get(v);
                        if (bi != null) {
                            bndLines[bi] = ` ${rVal} <= x${v} <= ${rVal}`;
                            fixedInts.add(v);
                        }
                    }
                }
                if (fixedInts.size > 0) {
                    const remInts = [...ints].filter(v => !fixedInts.has(v));
                    const repTail = remInts.length ? '\nGeneral\n ' + remInts.map(v => 'x' + v).join(' ') + '\nEnd\n' : '\nEnd\n';
                    const repLp = parts[0] + '\nBounds\n' + bndLines.join('\n') + repTail;
                    const repModel = highs.createModel({ format: 'lp', data: repLp });
                    try {
                        repModel.options.set({ mip_max_nodes: 16, mip_rel_gap: 1e-4, mip_heuristic_effort: 0.1, mip_pscost_minreliable: 2 });
                        runPlanModel(repModel, highs, 4000);
                        if (repModel.info.get('primal_solution_status') === highs.constants.solutionStatus.feasible) {
                            const repSol = repModel.getSolution().colValue;
                            if (repSol?.length === names.length) {
                                const repByName = new Map();
                                for (let ri = 0; ri < repSol.length; ri++) repByName.set(repModel.getColName(ri), repSol[ri]);
                                const aligned = names.map(nm => repByName.get(nm) ?? 0);
                                if (aligned.every(Number.isFinite)) model.setSolution({ colValue: aligned });
                            }
                        }
                    } catch (_) { /* skip warm start */ } finally { repModel.dispose(); }
                }
            } else if (hasExtra && allExtraZero) {
                // Aligned incumbents from another model zero out extra# binaries,
                // which is infeasible as a full start. For bounded primal heuristics,
                // supply only non-extra# integers so HiGHS completes extra# itself;
                // skip on exact proofs where HiGHS 1.15.1 can misreport partial starts.
                if ((options.mip_max_nodes ?? Infinity) <= 64) {
                    const sec = problem.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/)?.[1] ?? '';
                    const ints = new Set(Array.from(sec.matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                    const warm = { indices: [], values: [] };
                    for (let i = 0; i < names.length; i++) {
                        const v = Number(names[i].slice(1));
                        const val = incumbent[v];
                        if (ints.has(v) && !keys[v]?.startsWith('extra#') && !keys[v]?.includes(':extra#') && Number.isFinite(val)
                            && Math.abs(val - Math.round(val)) < 1e-6) {
                            warm.indices.push(i);
                            warm.values.push(Math.round(val));
                        }
                    }
                    if (warm.indices.length) model.setSolution(warm);
                }
            } else {
                const values = names.map(name => incumbent[Number(name.slice(1))] ?? 0);
                if (values.every(Number.isFinite)) model.setSolution({ colValue: values });
            }
        }
        let reachesCeiling, primaryAttained=false;
        if(Number.isFinite(primaryCeiling) && problem.primary_objective?.length && integerModel){
            const indices=new Map(names.map((name,i)=>[Number(name.slice(1)),i]));
            const terms=problem.primary_objective.map(([v,c])=>[indices.get(v),c]);
            reachesCeiling=values=>{
                const produced=terms.reduce((sum,[i,c])=>sum+c*values[i],0);
                primaryAttained=Math.abs(produced-primaryCeiling)<=1e-9;
                return primaryAttained;
            };
        }
        runPlanModel(model,highs,mipIterations,reachesCeiling,integerModel ? incumbentIterations : undefined,integerModel ? minDual : undefined);
        const status = model.getModelStatus();
        const statuses = highs.constants.modelStatus;
        if (status === statuses.infeasible) {
            return { Status: 'Infeasible', Nodes: integerModel ? (model.info.get('mip_node_count') ?? 0) : 0 };
        }
        const reachedTarget = (Number.isFinite(options.objective_target) && status === statuses.objectiveTarget)
            || (primaryAttained && status === statuses.interrupted);
        if (status !== statuses.optimal && !reachedTarget && !searchStopped(status,statuses)) return { Status: 'No solution' };
        // A timeout without a feasible incumbent must never be treated as a production plan.
        if (model.info.get('primal_solution_status') !== highs.constants.solutionStatus.feasible) {
            return { Status: 'No solution' };
        }
        const solution = model.getSolution();
        const objective = model.getObjectiveValue();
        // HiGHS also reports optimal when the requested relative/absolute gap is met.
        // Later priorities need the actual dual bound until the gap closes.
        const hasGap = options.mip_rel_gap > 0 || options.mip_abs_gap > 0;
        const dual = integerModel && (status !== statuses.optimal || hasGap)
            ? model.info.get('mip_dual_bound') : undefined;
        const rounding = 32 * Number.EPSILON * Math.max(1, Math.abs(objective));
        const openGap = status === statuses.optimal && integerModel && hasGap
            && (!Number.isFinite(dual) || Math.abs(dual - objective) > rounding);
        return {
            Status: openGap ? 'Gap target reached' : status === statuses.optimal ? 'Optimal'
                : reachedTarget ? 'Objective target reached' : status === statuses.timeLimit ? 'Time limit reached' : 'Search limit reached',
            ObjectiveValue: objective,
            UpperBound: status === statuses.optimal && !openGap ? objective : dual,
            Columns: Object.fromEntries(names.map((name, i) => [name, { Primal: solution.colValue[i] }])),
        };
    } catch (error) {
        if (persistent) reuse.discardReusableModel(highs);
        if (error?.status === -1) return { Status: 'No solution' };
        throw error;
    } finally {
        if (!persistent) model.dispose();
    }
}

// A MIP's feasibility tolerance is looser than the independent native check. Refit just
// its continuous rates with the selected whole buildings/workplaces fixed. This cheap LP
// avoids restarting the much slower native simplex solely to repair MIP rounding noise.
// It supplies no new global proof, and the native bounds/flow/workplace checks still run.
export function polishSolution(highs, problem, result, trailingRows = []) {
    if (!result?.values || result.values.length !== problem.variables) return result;
    const section = problem.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/);
    if (!section) return result;
    const integers = [...section[1].matchAll(/\bx(\d+)\b/g)].map(m=>Number(m[1]));
    if (!integers.every(v=>Number.isFinite(result.values[v]) && Math.abs(result.values[v]-Math.round(result.values[v]))<=1e-5)) return result;
    let refit = reuse.refitNativeShift(highs, problem, integers,
        integers.map(v=>Math.round(result.values[v])), trailingRows);
    if (!refit) {
        const fixed = integers.map(v=>` final_fix_${v}: x${v} = ${Math.round(result.values[v])}`).join('\n');
        const lp = problem.lp.replace('\nBounds\n',`\n${fixed}\nBounds\n`).replace(/\nGeneral\n[\s\S]*\nEnd/,'\nEnd');
        let refined = highs.solve(lp,{primal_feasibility_tolerance:1e-10,dual_feasibility_tolerance:1e-10});
        if (refined.Status !== 'Optimal') {
            refined = highs.solve(lp,{primal_feasibility_tolerance:1e-10,dual_feasibility_tolerance:1e-10,presolve:'off'});
        }
        if (refined.Status !== 'Optimal' || !Number.isFinite(refined.ObjectiveValue) || !refined.Columns) return result;
        refit = {score:refined.ObjectiveValue,values:Array.from({length:problem.variables},(_,i)=>refined.Columns['x'+i]?.Primal ?? 0)};
    }
    const {values,score} = refit;
    if (!Number.isFinite(score)) return result;
    if (!integers.every(v=>Math.abs(values[v]-Math.round(values[v]))<=1e-7)) return result;
    const objective = score+(problem.tiebreak || []).reduce((sum,[v,w])=>sum+w*values[v],0);
    return {...result,values,objective,polished:true};
}

// HiGHS can accept a small overload in an integer solution. Refit the rates
// with the same whole sites and workers before another goal locks in that rate.
export function attainablePriority(highs, problem, result) {
    const checked = polishSolution(highs, problem, result);
    const tolerance = 1e-10 * Math.max(1, Math.abs(result.objective));
    if (!checked.polished || checked.objective >= result.objective - tolerance) return result;
    return {...checked, proven:false, searchProven:false,
        upper:result.proven ? Math.max(result.upper ?? result.objective, result.objective) : result.upper};
}
