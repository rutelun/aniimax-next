import {FACILITIES, opposedPersonality} from './facility-config.js';
import {switchingWorkshops} from './material-flow-schedule.js';
import {recommendBestTeam} from './best-team.js';
import {permanentWorkers} from './reactive-dispatch.js';
import {polishSolution} from './highs-solve.js';

const sum=(terms,values)=>terms.reduce((n,[v,c])=>n+c*values[v],0);
const expression=terms=>terms.map(([v,c])=>(c<0?'- ':'+ ')+Math.abs(c)+' x'+v).join(' ');
const facilities=new Map(FACILITIES.map(f=>[f.name,f]));
const catalogs=new WeakMap();

// The draft objective charges headWeight per worker plus total workload.
// At the minimum headcount, each pool works at most its assigned headcount.
// Once that workload is below headWeight, adding a worker cannot improve the score.
async function solveDraftShift(model, settings, solve, warm, counts, workload, headWeight, highs, evaluateSolve = null, provisional = true, gathProven = false, switches = null) {
    const minimize = terms => {
        const objective = terms.map(([v, cost]) => [v, -cost]);
        return {...model, primary_objective: objective,
            lp: model.lp.replace(/^Maximize\n[^\n]+/, 'Maximize\n obj: ' + expression(objective))};
    };
    // Price the two objectives with auxiliary integer selectors relaxed.
    // Their combined bound gives the original model an early stopping target.
    const countModel=minimize(counts);
    const relaxSelectors=lp=>lp.replace(/\nGeneral\n([\s\S]*?)\nEnd/,(_,section)=>{
        const kept=section.trim().split(/\s+/).filter(name=>
            !model.variable_keys[Number(name.slice(1))]?.startsWith('extra#'));
        return (kept.length?'\nGeneral\n '+kept.join('\n '):'')+'\nEnd';
    });
    countModel.lp=relaxSelectors(countModel.lp);
    const makeWorkModel = t => {
        const wm = minimize(workload);
        wm.lp = relaxSelectors(wm.lp).replace('\nBounds\n',
            '\n minimum_team: ' + expression(counts) + ' <= ' + t + '\nBounds\n');
        return wm;
    };
    // Counts are integer variables, so ceil(-lpObj) is an exact lower bound on
    // minimum team size. When the incumbent already meets it, skip the count MIP.
    const warmTeam = Math.round(sum(counts, warm));
    const validWarmTeam = Math.abs(sum(counts, warm) - warmTeam) <= 1e-7 && warmTeam >= 0 && warmTeam < headWeight;
    const hasManualGathering = !gathProven && (model.recipe_options ?? []).some(o => o[3] && !o[4] && (warm[o[0]] ?? 0) > 1e-10);
    const hasManualSwitch = (model.recipe_options ?? []).some(o => !o[4] && (!switches || switches.has(o[1])) && (warm[o[0]] ?? 0) > 1e-10);
    let team = null, teamProven = false, countWarm = warm, lpLower = null;
    if (highs?.solve && validWarmTeam) {
        const lpCount = highs.solve(countModel.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/, '\nEnd'), { presolve: 'off' });
        if (lpCount.Status === 'Optimal' && Number.isFinite(lpCount.ObjectiveValue)) {
            lpLower = Math.ceil(-lpCount.ObjectiveValue - 1e-7);
            if (lpLower >= warmTeam) {
                team = warmTeam;
                teamProven = true;
            }
        }
    }
    let specCtrl = null, specWorkPromise = null;
    try {
        let usedPresolveOff = false;
        const draftWorkGap = provisional
            ? { mip_abs_gap: 0.05, mip_pscost_minreliable: 2, mip_heuristic_run_feasibility_jump: false }
            : { mip_abs_gap: 0.01, mip_pscost_minreliable: 2, mip_heuristic_run_feasibility_jump: false };
        if (team == null) {
            const countGeneralInts = new Set(Array.from((countModel.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
            const countIsInteger = counts.length > 0 && counts.every(([v, c]) => countGeneralInts.has(v) && Number.isInteger(c));
            const countSettings = countIsInteger
                ? { ...settings, mip_abs_gap: 0.99, mip_pscost_minreliable: 2, mip_heuristic_run_feasibility_jump: false }
                : settings;
            if (evaluateSolve && validWarmTeam) {
                specCtrl = new AbortController();
                specWorkPromise = evaluateSolve(makeWorkModel(warmTeam), {...settings, ...draftWorkGap, rawOptions:true, warm, signal:specCtrl.signal});
            }
            let minimum = await solve(countModel, countSettings, undefined, warm);
            const minTeamRaw = minimum?.values && Number.isFinite(minimum.objective) ? Math.round(-minimum.objective) : null;
            const minDualTeam = Number.isFinite(minimum?.upper) ? Math.ceil(-minimum.upper - 1e-6) : null;
            const minProven = Boolean(minimum?.proven)
                || (countIsInteger && minTeamRaw != null && minDualTeam != null && minDualTeam >= minTeamRaw
                    && Math.abs(sum(counts, minimum.values) - minTeamRaw) <= 1e-7);
            if (!minProven || !minimum?.values) return null;
            team = minTeamRaw;
            teamProven = true;
            // HiGHS presolve can falsely prune valid E-mode / extra-generator branches
            // when tight rate equality rows meet 1500.0000000000002 cycle coefficients.
            // Retry with presolve='off' when manual gathering remains, or when presolve='on'
            // fails to improve an incumbent with manual switchable recipes above lpLower.
            const aboveLower = lpLower != null ? team > lpLower : (validWarmTeam && team >= warmTeam);
            const shouldRetryPresolveOff = aboveLower && team > 0 && (hasManualGathering || (hasManualSwitch && validWarmTeam && team >= warmTeam));
            if (shouldRetryPresolveOff) {
                if (specCtrl && team !== warmTeam) {
                    specCtrl.abort();
                    specCtrl = null;
                    specWorkPromise = null;
                }
                if (evaluateSolve && !specWorkPromise) {
                    specCtrl = new AbortController();
                    specWorkPromise = evaluateSolve(makeWorkModel(team), { ...settings, ...draftWorkGap, rawOptions: true, warm: minimum.values, signal: specCtrl.signal });
                }
                // Only search strictly below the presolve='on' team size: if counts <= team - 1
                // is infeasible under presolve='off', team is certified without re-proving it.
                const improveModel = {
                    ...countModel,
                    lp: countModel.lp.replace('\nBounds\n', `\n count_improve: ${expression(counts)} <= ${team - 1}\nBounds\n`),
                };
                const retry = await solve(improveModel, { ...settings, ...(countIsInteger ? { mip_abs_gap: 0.99 } : {}), presolve: 'off', mip_heuristic_effort: 0, mip_pscost_minreliable: 1, mip_heuristic_run_rens: false, mip_heuristic_run_rins: false, mip_heuristic_run_feasibility_jump: false, mip_heuristic_run_shifting: false, mip_heuristic_run_zi_round: false, mip_allow_restart: false, mip_heuristic_run_root_reduced_cost: false, mip_max_start_nodes: 0 });
                const retryTeam = retry?.values && Number.isFinite(retry.objective)
                    ? Math.round(-retry.objective) : Infinity;
                const retryDualTeam = Number.isFinite(retry?.upper) ? Math.ceil(-retry.upper - 1e-6) : null;
                const retryProven = Boolean(retry?.proven)
                    || (countIsInteger && Number.isFinite(retryTeam) && retryDualTeam != null && retryDualTeam >= retryTeam);
                if (retryTeam < team && Math.abs(sum(counts, retry.values) - retryTeam) <= 1e-7) {
                    minimum = retry;
                    team = retryTeam;
                    teamProven = retryProven || (lpLower != null && team <= lpLower);
                    usedPresolveOff = true;
                    if (specCtrl) {
                        specCtrl.abort();
                        specCtrl = null;
                        specWorkPromise = null;
                    }
                }
            }
            if (!Number.isSafeInteger(team) || team < 0 || team >= headWeight
                || Math.abs(team + minimum.objective) > 1e-7) return null;
            countWarm = minimum.values;
            if (specCtrl && !shouldRetryPresolveOff && team !== warmTeam) {
                specCtrl.abort();
                specCtrl = null;
                specWorkPromise = null;
            }
        }
        const workModel = makeWorkModel(team);
        const workSettings = { ...(usedPresolveOff ? { ...settings, presolve: 'off' } : settings), ...draftWorkGap };
        // If the incumbent already has minimum headcount and matches the LP workload
        // lower bound, it is provably optimal without running work/verify/replay MIPs.
        let lpWorkUpper = null;
        if (highs?.solve) {
            const lpWork = highs.solve(workModel.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/, '\nEnd'), { presolve: 'off' });
            if (lpWork.Status === 'Optimal' && Number.isFinite(lpWork.ObjectiveValue)) {
                lpWorkUpper = lpWork.ObjectiveValue;
                if (teamProven && Math.abs(sum(counts, warm) - team) <= 1e-7) {
                    const lpTarget = -headWeight * team + lpWorkUpper;
                    const lpTol = Math.max(64 * Number.EPSILON * Math.max(1, Math.abs(lpTarget)), 1e-6 * Math.max(1, Math.abs(lpTarget)));
                    if (sum(model.primary_objective, warm) >= lpTarget - lpTol) {
                        return {values: warm, proven: true};
                    }
                }
            }
        }
        let work = specWorkPromise ? (await specWorkPromise) ?? await solve(workModel, workSettings, undefined, countWarm)
            : await solve(workModel, workSettings, undefined, countWarm);
        if (!usedPresolveOff && hasManualGathering && work?.proven && Number.isFinite(work.objective)
            && lpWorkUpper != null && work.objective < lpWorkUpper - 1e-4) {
            const retryWork = await solve(workModel, { ...settings, presolve: 'off' }, undefined, countWarm);
            const retryWorkTeam = retryWork?.values && Number.isFinite(retryWork.objective)
                ? Math.round(sum(counts, retryWork.values)) : Infinity;
            if (retryWork?.values && Number.isFinite(retryWork.objective)
                && Math.abs(sum(counts, retryWork.values) - retryWorkTeam) <= 1e-7
                && (retryWorkTeam < team
                    || (retryWorkTeam === team && retryWork.objective > work.objective + 1e-5))) {
                work = retryWork;
                if (retryWorkTeam < team) {
                    team = retryWorkTeam;
                    teamProven = lpLower != null && team <= lpLower;
                }
                usedPresolveOff = true;
            }
        }
        if (!work?.values || !Number.isFinite(work.objective)) return null;
        const workTeam = Math.round(sum(counts, work.values));
        if (Math.abs(sum(counts, work.values) - workTeam) > 1e-7 || workTeam > team) return null;
        if (workTeam < team) {
            team = workTeam;
            teamProven = lpLower != null && team <= lpLower;
        }
        const workGap = Number.isFinite(work.upper) && Number.isFinite(work.objective)
            ? Math.max(0, work.upper - work.objective) : Infinity;
        const workProven = Boolean(work.proven) || (provisional && workGap <= 0.05 + 1e-6);
        const finishSettings = usedPresolveOff ? { ...settings, presolve: 'off' } : workSettings;
        return await finishDraftShift(model, finishSettings, solve, warm, counts, headWeight, team, work, provisional, teamProven && workProven, workProven);
    } finally {
        if (specCtrl && !specCtrl.signal.aborted) specCtrl.abort();
    }
}

async function solveGatheringShift(model, settings, solve, warm, { target = null, gap = 0 } = {}) {
    const generalSection = model.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/)?.[1] ?? '';
    const gatheringRecipes = new Set((model.recipe_options ?? [])
        .filter(o => o[3] && o[4])
        .map(o => o[1]));
    if (!gatheringRecipes.size) return null;
    const recipeOfVar = new Map((model.recipe_variables ?? []).map(([v, name]) => [v, name]));
    for (const o of model.recipe_options ?? []) recipeOfVar.set(o[0], o[1]);
    const freeVars = new Set();
    const extraInts = [];
    const holdNonGathering = [];
    for (const match of generalSection.matchAll(/\bx(\d+)\b/g)) {
        const v = Number(match[1]);
        const k = model.variable_keys[v] || '';
        if (k.startsWith('power_team:') || k.startsWith('active:')
            || k === 'generators#0' || k.startsWith('staff:Crackle Generator:')) {
            freeVars.add(v);
            continue;
        }
        if (k.startsWith('extra#')) {
            extraInts.push(v);
            continue;
        }
        const rName = recipeOfVar.get(v)
            ?? (k.startsWith('continuous_site:') ? k.split('|')[1]?.replace(/#\d+$/, '') : null)
            ?? (k.startsWith('post:') ? k.slice(5).replace(/^recipe:/, '').split('__by')[0].split(':')[0] : null);
        if (rName && gatheringRecipes.has(rName)) {
            freeVars.add(v);
            continue;
        }
        holdNonGathering.push(` draft_gath_hold_${v}: x${v} = ${Math.round(warm[v] ?? 0)}`);
    }
    // Keep extra# flags free only when they are directly coupled to free
    // gathering/generator work, or lie downstream of a gathering/generator
    // worker's depleted binary that can actually flip (warm > 0.5 or generator).
    // Never run undirected BFS over all continuous extra# vars, which would
    // pull in all 400+ unrelated workshop selectors and stall presolve='off'.
    const intSet = new Set([...generalSection.matchAll(/\bx(\d+)\b/g)].map(m => Number(m[1])));
    const extraAll = new Set();
    for (let v = 0; v < model.variable_keys.length; v++) {
        if (model.variable_keys[v]?.startsWith('extra#')) extraAll.add(v);
    }
    const touchedVars = new Set();
    const genStaffVars = new Set();
    for (const v of freeVars) {
        const k = model.variable_keys[v] || '';
        if (k.startsWith('power_team:') || k.startsWith('active:')) continue;
        touchedVars.add(v);
        if (k === 'generators#0' || k.startsWith('staff:Crackle Generator:')) genStaffVars.add(v);
    }
    for (const [v, name] of recipeOfVar) {
        if (gatheringRecipes.has(name)) touchedVars.add(v);
    }
    for (let v = 0; v < model.variable_keys.length; v++) {
        const k = model.variable_keys[v] || '';
        if (k.startsWith('haul_pool:')) {
            touchedVars.add(v);
            continue;
        }
        if (!k.startsWith('route:') && !k.startsWith('haul:')) continue;
        const rName = k.replace(/^(?:route|haul):/, '').replace(/^recipe:/, '').split('__by')[0].split(':')[0];
        if (gatheringRecipes.has(rName)) touchedVars.add(v);
    }
    const coupledExtras = new Set();
    if (extraInts.length && touchedVars.size) {
        const stStart = model.lp.indexOf('\nSubject To\n'), bStart = model.lp.indexOf('\nBounds\n');
        if (stStart >= 0 && bStart > stStart) {
            const depletedInts = new Set();
            const fwd = new Map();
            const addEdge = (u, v) => { if (!fwd.has(u)) fwd.set(u, []); fwd.get(u).push(v); };
            const eqIntGroups = [];
            const touchedExtraRows = [];
            for (const line of model.lp.slice(stStart + 12, bStart).split('\n')) {
                const m = line.match(/^\s*[^:]+:\s*(.+?)\s*(<=|>=|=)\s*([+-]?[\deE.-]+)\s*$/);
                if (!m) continue;
                const op = m[2], rhs = Number(m[3]);
                const parsed = [...m[1].matchAll(/([+-]?)\s*(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)?\s*x(\d+)\b/g)].map(t => ({
                    v: Number(t[3]),
                    c: (t[1] === '-' ? -1 : 1) * (t[2] != null && t[2] !== '' ? Number(t[2]) : 1),
                }));
                let touches = false, touchesGen = false;
                const rowExtras = [];
                for (const t of parsed) {
                    if (touchedVars.has(t.v)) touches = true;
                    if (genStaffVars.has(t.v)) touchesGen = true;
                    if (extraAll.has(t.v)) rowExtras.push(t);
                }
                if (!rowExtras.length) continue;
                if (touches) touchedExtraRows.push({ rowExtras, touchesGen });
                if (op === '=' && rowExtras.length > 1 && rowExtras.every(t => intSet.has(t.v))) {
                    eqIntGroups.push(rowExtras.map(t => t.v));
                }
                if (rowExtras.length === 2 && parsed.length === 2) {
                    const [a, b] = rowExtras;
                    const aInt = intSet.has(a.v), bInt = intSet.has(b.v);
                    if (aInt !== bInt && op === '>=' && Math.abs(rhs - 1) < 1e-9
                        && Math.abs(a.c - 1) < 1e-9 && Math.abs(b.c - 1) < 1e-9) {
                        // depleted(int) + factor(cont) >= 1
                        const d = aInt ? a.v : b.v, f = aInt ? b.v : a.v;
                        depletedInts.add(d);
                        addEdge(d, f);
                    } else if (!aInt && !bInt && Math.abs(rhs) < 1e-9 && (op === '>=' || op === '<=')) {
                        // +1 max -1 factor >= 0  OR  +1 min -1 factor <= 0
                        const pos = a.c > 0 && b.c < 0 ? a : (b.c > 0 && a.c < 0 ? b : null);
                        const neg = pos === a ? b : a;
                        if (pos) addEdge(neg.v, pos.v);
                    }
                } else if (rowExtras.length === 3 && parsed.length === 3) {
                    const ints = rowExtras.filter(t => intSet.has(t.v));
                    const conts = rowExtras.filter(t => !intSet.has(t.v));
                    if (ints.length === 1 && conts.length === 2) {
                        // max/min selector: factor -> chosen/reason (only when selector is active or factor changed)
                        const pos = conts.find(t => t.c > 0);
                        const neg = conts.find(t => t.c < 0);
                        if (pos && neg) {
                            addEdge(neg.v, ints[0].v);
                            addEdge(pos.v, ints[0].v);
                        }
                    }
                } else if (op === '>=' && Math.abs(rhs + 1) < 1e-9 && rowExtras.length === 2) {
                    // single-site selector: load - factor - reason >= -1
                    const i = rowExtras.find(t => intSet.has(t.v));
                    const c = rowExtras.find(t => !intSet.has(t.v));
                    if (i && c) addEdge(c.v, i.v);
                }
            }
            const canDecrease = new Set();
            const queue = [];
            for (const { rowExtras, touchesGen } of touchedExtraRows) {
                for (const t of rowExtras) {
                    if (depletedInts.has(t.v) && !touchesGen && (warm[t.v] ?? 0) < 0.5) continue;
                    if (touchesGen) canDecrease.add(t.v);
                    if (!coupledExtras.has(t.v)) {
                        coupledExtras.add(t.v);
                        queue.push(t.v);
                    }
                }
            }
            while (queue.length) {
                const u = queue.pop();
                const dec = canDecrease.has(u);
                for (const v of fwd.get(u) ?? []) {
                    // Only propagate into a downstream max/min or selector when the
                    // upstream factor can decrease (generator worker load rising) OR
                    // the downstream continuous max/min is already starved (< 1) in warm.
                    if (!dec && !intSet.has(v) && (warm[v] ?? 1) >= 1 - 1e-6) continue;
                    if (!dec && intSet.has(v) && (warm[u] ?? 1) >= 1 - 1e-6) continue;
                    if (dec) canDecrease.add(v);
                    if (!coupledExtras.has(v)) {
                        coupledExtras.add(v);
                        queue.push(v);
                    }
                }
            }
            let grew = true;
            while (grew && eqIntGroups.length) {
                grew = false;
                for (const grp of eqIntGroups) {
                    if (grp.some(v => coupledExtras.has(v))) {
                        for (const v of grp) {
                            if (!coupledExtras.has(v)) { coupledExtras.add(v); grew = true; }
                        }
                    }
                }
            }
        }
    }
    for (const v of extraInts) {
        if (coupledExtras.has(v)) continue;
        const wv = warm[v] ?? 0;
        if (Math.abs(wv - Math.round(wv)) <= 1e-6) {
            holdNonGathering.push(` draft_gath_hold_${v}: x${v} = ${Math.round(wv)}`);
        }
    }
    if (!holdNonGathering.length) return null;
    const warmObj = sum(model.primary_objective, warm);
    const gathModel = {...model, lp: model.lp.replace('\nBounds\n', '\n' + holdNonGathering.join('\n') + '\nBounds\n')};
    // HiGHS presolve can falsely prune gathering E-mode units (e.g. quartz_ore__electric5,
    // silver_ore__electric7, quick_fresh_water__electric6) when tight rate equality rows
    // meet 1500.0000000000002 cycle coefficients. Because all non-gathering integers are
    // fixed here, this sub-MIP solves in milliseconds directly with presolve='off'.
    const gathOpts = {
        ...settings, presolve: 'off', mip_max_nodes: 256, incumbentIterations: 16000,
        mip_abs_gap: gap, mip_pscost_minreliable: 2, mip_heuristic_run_feasibility_jump: false,
        ...(target != null ? { objective_target: target - gap } : {}),
    };
    const best = await solve(gathModel, gathOpts, undefined, warm);
    const bestObj = best?.values ? sum(model.primary_objective, best.values) : -Infinity;
    const reportedObj = Number.isFinite(best?.objective) ? best.objective : bestObj;
    const provenAtWarm = Boolean(best?.proven && bestObj >= warmObj - 1e-6 && reportedObj >= warmObj - 1e-6);
    if (bestObj > warmObj + 1e-6) return { result: best, obj: bestObj, usedPresolveOff: true, proven: provenAtWarm };
    return provenAtWarm ? { result: null, obj: warmObj, usedPresolveOff: true, proven: true } : null;
}

async function finishDraftShift(model, settings, solve, warm, counts, headWeight, team, work, provisional = true, targetProven = true, workProven = targetProven) {
    const target = -headWeight * team + work.objective;
    const tolerance = 64 * Number.EPSILON * Math.max(1, Math.abs(target));
    const verifyTol = provisional ? Math.max(tolerance, 0.05 + 1e-5) : Math.max(tolerance, 1e-6 * Math.max(1, Math.abs(target)));
    // If the incumbent already attains the proven relaxed optimum, skip
    // exact selector verification and replay.
    if (targetProven && Math.abs(sum(counts, warm) - team) <= 1e-7
        && sum(model.primary_objective, warm) >= target - verifyTol) {
        return {values: warm, proven: true};
    }
    const warmObj = sum(model.primary_objective, warm);
    let bestWarm = warm, bestWarmObj = warmObj;
    // First check whether the relaxed-selector optimum is already feasible with
    // exact integer extra# selectors (takes ~25 ms and certifies optimality).
    const generalSection = model.lp.match(/\nGeneral\n([\s\S]*?)\nEnd/)?.[1] ?? '';
    const fixNonExtra = [];
    for (const match of generalSection.matchAll(/\bx(\d+)\b/g)) {
        const v = Number(match[1]);
        if (model.variable_keys[v]?.startsWith('extra#')) continue;
        fixNonExtra.push(` draft_work_fix_${v}: x${v} = ${Math.round(work.values[v] ?? 0)}`);
    }
    if (fixNonExtra.length >= 16) {
        const verified = await solve(
            {...model, lp: model.lp.replace('\nBounds\n', '\n' + fixNonExtra.join('\n') + '\nBounds\n')},
            {...settings, ...(workProven ? { objective_target: target - verifyTol } : {})}, undefined, work.values);
        if (verified?.values) {
            const verObj = sum(model.primary_objective, verified.values);
            if (workProven && verObj >= target - verifyTol) {
                return { ...verified, proven: Boolean(targetProven || verified.proven) };
            }
            if (verObj > bestWarmObj + 1e-6) {
                bestWarm = verified.values;
                bestWarmObj = verObj;
            }
        }
    }
    const draftGap = provisional ? Math.max(tolerance, Math.min(0.75, 0.001 * Math.abs(target))) : tolerance;
    // Fix binary capacity-decomposition extra# variables whose non-extra
    // site variables are already fixed by power_shift_ / zero bounds.
    const fixedVars = new Map();
    for (const m of model.lp.matchAll(/^\s*power_shift_\d+:\s*[+-]?\s*1\s+x(\d+)\s*=\s*([+-]?[\deE.-]+)\s*$/gm)) {
        fixedVars.set(Number(m[1]), Number(m[2]));
    }
    for (const m of model.lp.matchAll(/^\s*0 <= x(\d+) <= 0\s*$/gm)) fixedVars.set(Number(m[1]), 0);
    const intVars = new Set([...generalSection.matchAll(/\bx(\d+)\b/g)].map(m => Number(m[1])));
    const stStart = model.lp.indexOf('\nSubject To\n'), bStart = model.lp.indexOf('\nBounds\n');
    const staticBitRows = [];
    if (stStart >= 0 && bStart > stStart) {
        for (const line of model.lp.slice(stStart + 12, bStart).split('\n')) {
            const m = line.match(/^\s*[^:]+:\s*(.+?)\s*=\s*([+-]?[\deE.-]+)\s*$/);
            if (!m) continue;
            const parsed = [...m[1].matchAll(/([+-]?)\s*(\d+(?:\.\d+)?)?\s*x(\d+)\b/g)].map(t => ({
                v: Number(t[3]),
                c: (t[1] === '-' ? -1 : 1) * (t[2] != null && t[2] !== '' ? Number(t[2]) : 1),
            }));
            const extras = parsed.filter(t => model.variable_keys[t.v]?.startsWith('extra#'));
            const others = parsed.filter(t => !model.variable_keys[t.v]?.startsWith('extra#'));
            if (!extras.length || !others.length) continue;
            if (others.every(t => fixedVars.has(t.v)) && extras.every(t => intVars.has(t.v))) {
                const rhs = Number(m[2]);
                const fixedRhs = rhs - others.reduce((s, t) => s + t.c * fixedVars.get(t.v), 0);
                // Only lock when the equality uniquely determines the binary extras:
                // fixedRhs == 0 (all same-sign non-negative extras forced to 0), or
                // power-of-2 binary expansion (1, 2, 4, ...). Never lock single-site
                // reason selectors (+1 r1 +1 r2 -1 units = 0 with units == 1).
                const sameSign = extras.every(t => t.c > 0) || extras.every(t => t.c < 0);
                const absCoefs = extras.map(t => Math.abs(t.c)).sort((a, b) => a - b);
                const isPowerOfTwo = sameSign && absCoefs.every((c, i) => Math.abs(c - (1 << i)) < 1e-9);
                const forcedZero = sameSign && Math.abs(fixedRhs) < 1e-9;
                if (forcedZero || isPowerOfTwo) {
                    for (const { v } of extras) {
                        if (fixedVars.has(v)) continue;
                        const val = forcedZero ? 0 : Math.round(warm[v] ?? 0);
                        fixedVars.set(v, val);
                        staticBitRows.push(` static_bit_${v}: x${v} = ${val}`);
                    }
                }
            }
        }
    }
    const replayModel = staticBitRows.length
        ? {...model, lp: model.lp.replace('\nBounds\n', '\n' + staticBitRows.join('\n') + '\nBounds\n')}
        : model;
    // Replay the original search to preserve its choice between equally scoring
    // physical layouts. On a provisional draft, a sub-unit gap (< 1 << headWeight)
    // still proves the exact minimum headcount while avoiding long workload tail proofs.
    // Keep HiGHS's normal MIP tolerances here (never 1e-9): tight 1e-9 tolerances
    // cause presolve='on' to declare valid E-mode / extra-generator branches infeasible
    // on 1500.0000000000002 cycle rows and falsely return the warm incumbent as Optimal.
    // Continuous rates are polished to 1e-10 afterwards via polishSolution.
    const replayOpts = {
        ...settings, mip_max_nodes: 64, incumbentIterations: 16000,
        mip_abs_gap: draftGap, mip_pscost_minreliable: 2, mip_heuristic_run_feasibility_jump: false,
        ...(workProven ? { objective_target: target - draftGap } : {}),
    };
    let replay = await solve(replayModel, replayOpts, undefined, bestWarm);
    if (replay?.proven && replay?.values && sum(counts, replay.values) > team + 1e-7 && replayOpts.presolve !== 'off') {
        const retry = await solve(replayModel, { ...replayOpts, presolve: 'off' }, undefined, bestWarm);
        if (retry?.values && (!replay?.values || sum(model.primary_objective, retry.values) > sum(model.primary_objective, replay.values) + 1e-6)) {
            replay = retry;
        }
    }
    // A feasible shift below the relaxed target has already used the original
    // model's search budget. Pass it to the same production and staffing checks.
    if (replay?.values && sum(model.primary_objective, replay.values) >= bestWarmObj - 1e-6) {
        return targetProven ? { ...replay, targetUpper: target } : replay;
    }
    return bestWarm !== warm ? { values: bestWarm, proven: false, ...(targetProven ? { targetUpper: target } : {}) } : (replay?.values ? replay : null);
}

function contestedShifts(plan,catalog,roster){
    const members=roster.members.slice();
    for(const [i,ability,level,count] of plan.assumed_aniimo??[])members[i]={abilities:{[ability]:level},count};
    const posts=permanentWorkers(plan,members,new Set(roster.residents));
    const active=new Map();
    for(const step of plan.coin_items??[]){
        if(step.status!=='producing'||!(step.busy_units>0&&step.cycle_time>0))continue;
        const spareBatches=Math.max(0,step.facility_count-step.busy_units)/step.cycle_time;
        active.set(step.item_name,(active.get(step.item_name)||0)+spareBatches);
    }
    const recipes=[...active.keys()].map(name=>catalog.get(name)).filter(Boolean);
    const demand=new Map();
    for(const recipe of recipes)for(const ingredient of new Set(recipe.raw_materials))demand.set(ingredient,(demand.get(ingredient)||0)+1);
    const sold=new Map();
    for(const stream of plan.income_streams??[])sold.set(stream.item_name,(sold.get(stream.item_name)||0)+stream.units_per_second);
    return recipes.filter(r=>{
        const spare=active.get(r.name);
        if(!r.aniimo||!r.raw_materials?.some((ingredient,i)=>demand.get(ingredient)>1&&
            spare*(r.required_amount?.[i]??1)>(sold.get(ingredient)||0)+1e-10))return false;
        const [ability,minimum]=r.aniimo,trait=facilities.get(r.facility)?.personality;
        const requiredLevel = r.raw_materials?.length ? 1 : minimum;
        const speeds=new Set();
        members.forEach((m,i)=>{
            const busy=plan.roster_workload?.[i]??0;
            if(busy<=(posts[i]||0)+1e-7||(m.abilities[ability]||0)<requiredLevel)return;
            speeds.add(m.abilities[ability]+'|'+Boolean(trait&&m.personalities?.includes(trait)));
        });
        return speeds.size>1;
    }).map(r=>r.name);
}

function minimumWorkers(jobs){
    const groups=new Map();
    for(const job of jobs){
        const key=[job.ability,job.level,job.personality,job.family,Boolean(job.fixed)].join('|');
        const group=groups.get(key);
        if(group)group.busy+=job.busy;
        else groups.set(key,{...job,key});
    }
    const hosts=[];
    let count=0;
    const compatible=(h,job)=>!h.fixed && !job.fixed && h.ability===job.ability && h.family===job.family
        && h.level>=job.level && (!job.personality||!h.traits.has(opposedPersonality(job.personality)));
    for(const job of [...groups.values()].sort((a,b)=>Number(!!b.fixed)-Number(!!a.fixed) || b.level-a.level
        || Number(!!b.personality)-Number(!!a.personality) || a.key.localeCompare(b.key))){
        if(job.fixed){
            const copies=Math.max(1,Math.ceil(job.busy-1e-6));
            count+=copies;
            hosts.push({...job,spare:0,traits:new Set(job.personality?[job.personality]:[])});
            continue;
        }
        const whole=hosts.find(h=>compatible(h,job) && h.spare>=job.busy-1e-6);
        if(whole){
            whole.spare-=job.busy;
            if(job.personality)whole.traits.add(job.personality);
            continue;
        }
        let remaining=job.busy;
        for(const h of hosts){
            if(remaining<=1e-6)break;
            if(!compatible(h,job) || h.spare<=1e-6)continue;
            const take=Math.min(remaining,h.spare);
            h.spare-=take;
            remaining-=take;
            if(job.personality)h.traits.add(job.personality);
        }
        if(remaining>1e-6){
            const copies=Math.max(1,Math.ceil(remaining-1e-6));
            count+=copies;
            hosts.push({...job,spare:copies-remaining,traits:new Set(job.personality?[job.personality]:[])});
        }
    }
    return count;
}
export function keepsProduction(before,after){
    if(!before?.success||!after?.success||!Number.isFinite(before.rate_per_second)||!Number.isFinite(after.rate_per_second)
        ||after.rate_per_second<before.rate_per_second-1e-9)return false;
    for(const key of ['level_up','level_up_preview']){
        if(Number.isFinite(before[key]?.seconds)&&(!Number.isFinite(after[key]?.seconds)||after[key].seconds>before[key].seconds+1e-5))
            return false;
    }
    const achieved=new Map((after.priorities??[]).map(p=>[p.target,p.per_second]));
    return (before.priorities??[]).every(p=>achieved.get(p.target)>=p.per_second-1e-9);
}

function generatedScore(plan,input,definitions){
    const jobs=[];
    for(const step of plan.coin_items??[]){
        if(step.status!=='producing'||step.electric_level!=null)continue;
        const facility=facilities.get(step.facility);
        for(const task of step.aniimo_tasks??[]){
            const fixed=facility?.category==='Aniimo Materials';
            jobs.push({ability:task.ability,level:task.level,personality:task.personality_bonus?facility?.personality:null,
                family:definitions.get(step.item_name)?.family,fixed,growing:!!task.jobs?.length,
                busy:fixed?step.facility_count:task.busy,label:step.facility+'|'+step.item_name+'|'+task.ability});
        }
    }
    // Environment posts stay fixed by the LP. Count generators separately
    // because each one needs a dedicated Lightning worker for its whole shift.
    const generators=plan.power_generators??plan.power_generator_levels?.length??0;
    const manualWork=jobs.reduce((n,j)=>n+j.busy,0);
    const work=manualWork+generators;
    if(input.aniimo?.startsWith('best')){
        return {people:recommendBestTeam(jobs,plan.hauling_busy||0).shifts.length+generators,manualWork,work};
    }
    return {people:minimumWorkers(jobs)+generators+Math.max(0,Math.ceil((plan.hauling_busy||0)-1e-6)),manualWork,work};
}

// Hold every recipe's combined output and every sale exactly at their
// incumbent values. Whole sites, electric tiers, generators and their staff
// remain in the native model, including competition for scarce ingredients.
export async function refineElectricStaffing(problem,incumbent,solve,{pkg,input,report,fixedRecipes,highs,evaluateSolve}={}){
    const options=problem.recipe_options??[], keys=problem.variable_keys;
    if(!keys || incumbent?.values?.length!==keys.length || !options.length || input?.fixed_homeland
        || (input?.recipe_switching_relaxation && !fixedRecipes?.size))return incumbent;
    const pools=problem.staffing_pools??[];
    const rosterPolish=Boolean(pools.length && highs?.solve);
    // Polish incumbent continuous rates to 1e-10 before deriving tight +/-1e-11
    // power_shift_ equalities; otherwise 1e-8 MIP noise in incumbent (e.g. a
    // 99.99% always_running rate) conflicts with native constraints and makes
    // verification/polishing falsely Infeasible. Only apply on roster models
    // (where continuous rates have extra# slack); generated Best/Minimum
    // workshop schedules already have exact rates and may have stage.pace = 0.
    let original=incumbent.values;
    if(rosterPolish && !fixedRecipes?.size){
        const polishedOrig=polishSolution(highs,problem,{values:original});
        if(polishedOrig?.polished && polishedOrig.values?.length===keys.length
            && polishedOrig.values.every(Number.isFinite)) original=polishedOrig.values;
    }
    const groups=new Map();
    // The income solve already chose staffed and powered recipes. For a map
    // draft, optimize secondary power assignments once pickup shares exist.
    const provisional=input?.roster && !Object.keys(input.roster.dispatch??{}).length;
    const hasSuggested=Boolean(input?.roster?.members?.some(m=>m?.suggested));
    if(provisional && input.map_dispatch_pending && input.always_running && !switchingWorkshops(input).length && !hasSuggested)return incumbent;
    for(const option of options){
        const list=groups.get(option[1])??[];
        list.push(option);groups.set(option[1],list);
    }
    const switches=new Set([...groups]
        .filter(([name,g])=>!fixedRecipes?.has(name)&&g.some(o=>o[4])&&g.some(o=>!o[4])&&g.some(o=>original[o[0]]>1e-10))
        .map(([name])=>name));
    if(!switches.size && !(pools.length && input && !provisional))return incumbent;
    if(!pools.length && (!pkg?.get_all_items || !report))return incumbent;
    const rows=[],warm=[...original],added=[],working=[],counts=[],integer=[],reserveCounts=[];
    const zeroFixed=new Set();
    const row=(terms,op,value)=>rows.push(' power_shift_'+rows.length+': '+expression(terms)+' '+op+' '+value);
    const fix=(v)=>{
        if(Math.abs(original[v])<1e-12)zeroFixed.add(v);
        else row([[v,1]],'=',original[v]);
    };
    // Free equivalent worker variants even for residents and other buildings
    // that cannot use E-mode. Keep their recipe, physical tier and output.
    const transferable=new Set();
    const held=new Set((problem.recipe_variables??[])
        .filter(([,name])=>!switches.has(name)&&!fixedRecipes?.has(name)).map(([v])=>v));
    for(const group of provisional?[]:(problem.staffing_groups??[])){
        if(group.length<2 || !group.every(v=>held.has(v)))continue;
        const terms=group.map(v=>[v,1]);
        const total=sum(terms,original);
        row(terms,'>=',Math.max(0,total-1e-11));
        row(terms,'<=',total+1e-11);
        group.forEach(v=>transferable.add(v));
    }
    for(const [name,group] of groups){
        const terms=group.map(([v])=>[v,1]);
        if(switches.has(name)){
            const total=sum(terms,original);
            row(terms,'>=',Math.max(0,total-1e-11));
            row(terms,'<=',total+1e-11);
        } else group.forEach(([v])=>{if(!transferable.has(v))fix(v);});
    }
    for(const [v,name] of problem.recipe_variables??[]){
        if(!switches.has(name)&&!keys[v].startsWith('rate:')&&!transferable.has(v))fix(v);
    }
    const coverage=new Map();
    keys.forEach((key,v)=>{
        if(key.startsWith('environment:') && pools.length && !provisional){
            const mode=key.split(':',3).join(':');
            if(!coverage.has(mode))coverage.set(mode,[]);
            coverage.get(mode).push([v,1]);
        }else if(/^(sold:|pace#|material_pace#|environment:|pair:|pair_relax:|crop_variety#|lower_level_plots#)/.test(key))fix(v);
    });
    // The native coverage rows still require sufficient light/heat/cold for
    // every plot. The discovery layout can have surplus climate posts.
    for(const terms of coverage.values())row(terms,'<=',Math.round(sum(terms,original)));
    if(problem.primary_objective?.length)row(problem.primary_objective,'>=',sum(problem.primary_objective,original)-1e-9);
    const scorePool=(p,vals)=>Math.max(0,Math.ceil(sum(p.work,vals)-1e-6),Math.round(p.anchors.reduce((n,v)=>n+vals[v],0)));
    function countFor(terms,base,anchors=[],existing=null){
        const index=existing??warm.length;
        if(existing==null){warm.push(base);added.push(' 0 <= x'+index);integer.push(' x'+index);}
        else{warm[existing]=base;}
        row([...terms,[index,-1]],'<=',0);
        if(anchors.length)row([...anchors.map(v=>[v,1]),[index,-1]],'<=',0);
        counts.push([index,1]);working.push(...terms);
        return index;
    }
    let score,baseline,definitions;
    const relaxedCapChecks=[];
    const isGeneratorVar=v=>keys[v]?.startsWith('staff:Crackle Generator:')||keys[v]==='generators#0';
    if(pools.length){
        const reserveWork=[];
        for(const [member,p] of pools.entries()){
            if(!p.work.length&&!p.anchors.length)continue;
            const deployed=scorePool(p,original);
            const count=countFor(p.work,deployed,p.anchors,p.active);
            if(p.reserve){reserveCounts.push([count,1]);reserveWork.push(...p.work.filter(([v])=>!isGeneratorVar(v)));}
            const helpers=input?.crop_peak_helpers?.[member]??0;
            if(helpers>0 || p.crop.some(v=>original[v]>1e-9)){
                const spare=(input?.roster?.members?.[member]?.count??0)-deployed-helpers;
                // A resident's unit occupies a permanent post, just like a
                // generator or climate assignment. Keep one copy harvesting
                // while an idle copy of the same family takes that post.
                const anchors=new Set(p.anchors);
                const permanent=v=>keys[v].startsWith('staff:') || (anchors.has(v) && keys[v].startsWith('units:'));
                const posts=p.work.filter(([v])=>permanent(v));
                if(!provisional && !p.reserve && spare>0 && posts.length){
                    const mobile=p.work.filter(([v])=>!permanent(v));
                    const mobileLimit=sum(mobile,original)+1e-9;
                    const postsLimit=sum(posts,original)+spare;
                    row(mobile,'<=',mobileLimit);
                    row(posts,'<=',postsLimit);
                    relaxedCapChecks.push({terms:mobile,limit:mobileLimit},{terms:posts,limit:postsLimit});
                }else{
                    const workLimit=sum(p.work,original)+1e-9;
                    row(p.work,'<=',workLimit);
                    relaxedCapChecks.push({terms:p.work,limit:workLimit});
                }
            }
        }
        if(reserveCounts.length){
            row(reserveCounts,'<=',pools.filter(p=>p.reserve).reduce((n,p)=>n+scorePool(p,original),0));
            if(reserveWork.length){
                const resWorkLimit=sum(reserveWork,original)+1e-9;
                row(reserveWork,'<=',resWorkLimit);
                relaxedCapChecks.push({terms:reserveWork,limit:resWorkLimit});
            }
        }
        const manualWorking=working.filter(([v])=>!isGeneratorVar(v));
        score=values=>({people:pools.reduce((n,p)=>n+scorePool(p,values),0),manualWork:sum(manualWorking,values),work:sum(working,values),
            reserves:pools.reduce((n,p)=>n+(p.reserve?scorePool(p,values):0),0)});
        baseline=score(original);
    }else{
        if(!catalogs.has(pkg))catalogs.set(pkg,new Map(JSON.parse(pkg.get_all_items()).map(r=>[r.name,r])));
        definitions=catalogs.get(pkg);
        const before=report(original);
        if(!before?.success)return incumbent;
        baseline=generatedScore(before,input,definitions);
        const byAbility=new Map(),fixedDemand=new Map();
        for(const step of before.coin_items??[])if(step.status==='producing'&&!switches.has(step.item_name)){
            for(const t of step.aniimo_tasks??[])fixedDemand.set(t.ability,(fixedDemand.get(t.ability)||0)+t.busy);
        }
        for(const name of switches){
            const ability=definitions.get(name)?.aniimo?.[0];
            if(!ability)return incumbent;
            const terms=byAbility.get(ability)??[];
            for(const [v,,,,electric,seconds] of groups.get(name))if(!electric)terms.push([v,seconds]);
            byAbility.set(ability,terms);
        }
        for(const [ability,terms] of byAbility){
            const fixed=fixedDemand.get(ability)||0;
            const v=countFor(terms,Math.ceil(sum(terms,original)+fixed-1e-6));
            if(fixed)row([...terms,[v,-1]],'<=',-fixed);
        }
        const generator=keys.indexOf('generators#0');
        if(generator>=0){counts.push([generator,1]);working.push([generator,1]);}
        score=values=>{
            const plan=report(values);
            return keepsProduction(before,plan)?generatedScore(plan,input,definitions):null;
        };
    }
    if(!counts.length)return incumbent;
    // Prefer switching manual work to E-mode whenever total occupied Aniimo
    // (and reserves) do not increase. A tiny generator tie-break avoids turning
    // on an idle generator that does not reduce manual work.
    const genPenalty=1e-5;
    const weight=2+Math.ceil(Math.max(sum(working,original),baseline.work,baseline.people));
    const costs=new Map();
    for(const [v,c] of working)costs.set(v,(costs.get(v)||0)-c*(isGeneratorVar(v)?genPenalty:1));
    const useDecomposed=Boolean(input?.always_running && pools.length && (provisional && input.map_dispatch_pending || keys.some(k=>k.startsWith('extra#'))));
    const penalizeReserves=!provisional || Boolean(hasSuggested && baseline.reserves>0);
    if(penalizeReserves)for(const [v] of reserveCounts)costs.set(v,(costs.get(v)||0)-weight);
    const workload=useDecomposed?[...costs].map(([v,c])=>[v,-c]):null;
    const headWeight=weight*(1+(penalizeReserves?baseline.reserves||0:0));
    for(const [v] of counts)costs.set(v,(costs.get(v)||0)-headWeight);
    const exposed=[], exposedFlags=[];
    let reference;
    if(input?.always_running&&!provisional&&input.roster&&switches.size&&report&&pkg?.get_all_items){
        reference=report(original);
        if(reference?.success){
            if(!catalogs.has(pkg))catalogs.set(pkg,new Map(JSON.parse(pkg.get_all_items()).map(r=>[r.name,r])));
            for(const name of contestedShifts(reference,catalogs.get(pkg),input.roster)){
                if(!switches.has(name))continue;
                const group=groups.get(name),manual=group.filter(o=>!o[4]).map(o=>[o[0],1]);
                const flag=warm.length, flow=sum(group.map(o=>[o[0],1]),original);
                warm.push(Number(sum(manual,original)>1e-10));
                added.push(' 0 <= x'+flag+' <= 1');integer.push(' x'+flag);
                row([...manual,[flag,-flow]],'<=',0);
                exposed.push(manual);
                exposedFlags.push(flag);
            }
            if(exposed.length)row(counts,'<=',baseline.people);
        }
    }
    const applyZeroBounds=(lpText)=>{
        if(!zeroFixed.size)return lpText;
        const bIdx=lpText.indexOf('\nBounds\n');
        if(bIdx<0)return lpText;
        const gIdx=lpText.indexOf('\nGeneral\n',bIdx);
        const eIdx=gIdx>=0?gIdx:lpText.indexOf('\nEnd',bIdx);
        if(eIdx<0)return lpText;
        const seen=new Set();
        const boundsBody=lpText.slice(bIdx+8,eIdx).replace(/^([^\n]*\bx(\d+)\b[^\n]*)$/gm,(line,_,id)=>{
            const v=Number(id);
            if(!zeroFixed.has(v))return line;
            seen.add(v);
            return ` 0 <= x${v} <= 0`;
        });
        const missing=[];
        for(const v of zeroFixed)if(!seen.has(v))missing.push(` 0 <= x${v} <= 0`);
        const extraBounds=missing.length?'\n'+missing.join('\n'):'';
        return lpText.slice(0,bIdx+8)+boundsBody+extraBounds+lpText.slice(eIdx);
    };
    const baseLp=applyZeroBounds(problem.lp);
    const objective=[...costs];
    const buildModel=(obj,extraRows=[])=>{
        const allRows=extraRows.length?[...rows,...extraRows]:rows;
        const lp=baseLp.replace(/^Maximize\n[^\n]+/,'Maximize\n obj: '+expression(obj))
            .replace('\nBounds\n','\n'+allRows.join('\n')+'\nBounds\n'+(added.length?added.join('\n')+'\n':''))
            .replace('\nGeneral\n','\nGeneral\n'+(integer.length?integer.join('\n')+'\n':''));
        return {...problem,lp,variables:warm.length,variable_keys:keys.concat(integer.map((_,i)=>'power_team:'+i)),
            tiebreak:[],primary_objective:obj};
    };
    // Tight mip_feasibility_tolerance <= 1e-8 causes HiGHS presolve='on' to
    // falsely declare valid E-mode / extra-generator branches Infeasible on
    // 1500.0000000000002 cycle rows; conversely, default 1e-7 primal tolerance
    // lets 7e-8 balance cheats slip into always_running extra# selectors.
    // Using primal 1e-8 + mip 1e-7 avoids both, then polishSolution refits
    // continuous rates to 1e-10 afterwards.
    const precision=rosterPolish
        ? {primal_feasibility_tolerance:1e-8,mip_feasibility_tolerance:1e-7}
        : (provisional?{}:{mip_feasibility_tolerance:1e-9,primal_feasibility_tolerance:1e-9});
    const settings={mip_max_nodes:2147483647,mip_rel_gap:0,mip_abs_gap:0,...precision};
    let phase1=null, phase2Warm=warm, riskBoundRows=[];
    if(exposedFlags.length){
        // Solve contested-shift risk in a separate first phase with unit weights
        // so Big-M penalties cannot swamp fractional manualWork improvements.
        const initialRisk=exposedFlags.reduce((n,f)=>n+Math.round(warm[f]),0);
        let bestRisk=initialRisk;
        if(initialRisk>0){
            const riskObj=exposedFlags.map(f=>[f,-1]);
            const p1=await solve(buildModel(riskObj),{...settings,mip_abs_gap:0.99,mip_pscost_minreliable:2,mip_heuristic_run_feasibility_jump:false},undefined,warm);
            const p1Risk=p1?.values?.length===warm.length && p1.values.every(Number.isFinite)
                ? exposedFlags.reduce((n,f)=>n+Math.round(p1.values[f]),0) : Infinity;
            if(p1Risk<initialRisk){
                bestRisk=p1Risk;
                phase1=p1;
                phase2Warm=p1.values;
            }else if(p1Risk===initialRisk){
                phase1=p1;
            }
        }
        riskBoundRows=[' power_shift_risk: '+expression(exposedFlags.map(f=>[f,1]))+' <= '+bestRisk];
    }
    const model=buildModel(objective,riskBoundRows);
    let gath=null, gathProven=false;
    const hasGatheringSwitch=(problem.recipe_options??[]).some(o=>o[3]&&o[4]&&switches.has(o[1]));
    if(pools.length && hasGatheringSwitch){
        const gathAttempt=await solveGatheringShift(model,settings,solve,phase2Warm,{gap:0});
        gathProven=Boolean(gathAttempt?.proven);
        if(gathAttempt?.result){
            gath=gathAttempt;
            phase2Warm=gath.result.values;
        }
    }
    const decomposed=useDecomposed && workload.length && workload.every(([,c])=>c>=0)
        ? await solveDraftShift(model,settings,solve,phase2Warm,counts,workload,headWeight,highs,evaluateSolve,provisional,gathProven,switches) : null;
    let result=decomposed;
    if(!result){
        const seed=phase2Warm;
        const full=await solve(model,settings,undefined,seed);
        if(gath){
            const fullObj=full?.values?.length===model.variables ? sum(model.primary_objective,full.values) : -Infinity;
            result=fullObj>=gath.obj-1e-6 ? full : gath.result;
        }else{
            result=full ?? phase1;
        }
    }else if(gath){
        const decObj=result.values?.length===model.variables ? sum(model.primary_objective,result.values) : -Infinity;
        if(decObj<gath.obj-1e-6)result=gath.result;
    }
    // After workshop/generator choices settle, run a final presolve='off' pass over
    // gathering (Mine/Well) + generator integers so spare watts or an extra generator
    // always convert any remaining manual Mine/Well that draftGap, node limits, or
    // presolve='on' on 1500.0000000000002 cycle rows left behind.
    if(pools.length && hasGatheringSwitch && result?.values?.length===model.variables && result!==gath?.result && !result.proven){
        const hasManualGath=(problem.recipe_options??[]).some(o=>o[3]&&!o[4]&&switches.has(o[1])&&(result.values[o[0]]??0)>1e-9);
        const nearTarget=Number.isFinite(result.targetUpper)
            && sum(model.primary_objective,result.values)>=result.targetUpper-0.1;
        if(hasManualGath && !nearTarget){
            const postGath=await solveGatheringShift(model,settings,solve,result.values,{gap:0});
            if(postGath?.result)result=postGath.result;
        }
    }
    if(!result?.values)return incumbent;
    let values=result.values.slice(0,original.length);
    if(values.length!==original.length||!values.every(Number.isFinite))return incumbent;
    let relaxedPolish=false;
    if(rosterPolish){
        const nativeRows=rows.filter(r=>![...r.matchAll(/\bx(\d+)\b/g)].some(m=>Number(m[1])>=original.length));
        const polishProblem=nativeRows.length || zeroFixed.size
            ? {...problem,lp:nativeRows.length ? baseLp.replace('\nBounds\n','\n'+nativeRows.join('\n')+'\nBounds\n') : baseLp}
            : problem;
        let polished=polishSolution(highs,polishProblem,{values});
        if(!polished?.polished && nativeRows.length && report){
            // If tight power_shift_ bounds reject a tiny rate shift (e.g. a
            // 99.99% always_running recipe snapping up to 100% and taking 4e-7
            // from an intermediate surplus), polish directly on the native
            // problem (which carries every priority floor) and let the native
            // keepsProduction verifier confirm all rates/priorities.
            const primaryFloor=problem.primary_objective?.length
                ? {...problem,lp:problem.lp.replace('\nBounds\n','\n polish_primary: '+expression(problem.primary_objective)+' >= '+(sum(problem.primary_objective,original)-1e-9)+'\nBounds\n')}
                : problem;
            polished=polishSolution(highs,primaryFloor,{values});
            if(polished?.polished)relaxedPolish=true;
        }
        if(polished?.polished && polished.values?.length===original.length)values=polished.values;
    }
    const primary=problem.primary_objective??[];
    if(sum(primary,values)<sum(primary,original)-1e-8)return incumbent;
    if(!relaxedPolish){
        if(keys.some((key,v)=>key.startsWith('sold:')&&(Math.abs(original[v])<1e-12 ? Math.abs(values[v])>1e-9 : values[v]<original[v]-1e-9)))return incumbent;
        for(const g of groups.values()){
            if(g.reduce((n,[v])=>n+values[v]-original[v],0)<-1e-9)return incumbent;
        }
    }else if(relaxedCapChecks.some(({terms,limit})=>sum(terms,values)>limit+1e-7)){
        return incumbent;
    }
    const after=score(values);
    if(!after||after.people>baseline.people)return incumbent;
    if(pools.length && penalizeReserves && after.reserves>baseline.reserves)return incumbent;
    const manualRecipes=vals=>exposed.filter(terms=>sum(terms,vals)>1e-10).length;
    const riskChange=manualRecipes(values)-manualRecipes(original);
    const betterLoad=after.manualWork<baseline.manualWork-1e-8
        || (Math.abs(after.manualWork-baseline.manualWork)<=1e-8 && after.work<baseline.work-1e-8);
    const staffingImproved=after.people<baseline.people || (after.people===baseline.people &&
        ((penalizeReserves && after.reserves<baseline.reserves) || ((!penalizeReserves || after.reserves===baseline.reserves) && betterLoad)));
    if(riskChange>0 || (riskChange===0 && !staffingImproved))return incumbent;
    if(report && pools.length){
        reference??=report(original);
        if(!keepsProduction(reference,report(values)))return incumbent;
    }
    return {...incumbent,values};
}
