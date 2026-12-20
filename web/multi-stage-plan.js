import { LEVEL_UP_COSTS, MAX_HOME_LEVEL, MODULE_MAX_LEVELS, simpleSetup } from './facility-config.js';
import { solveWithIncumbent, planSearchOptions } from './highs-solve.js';
import { tryPriorityPlan } from './continuous-priority-plan.js?v=fast-6';
import { continuousProduction } from './continuous-production.js';
import { economicRecipeCounts, economicRecipeCountsAsync } from './economic-recipe-counts.js';
import { switchingWorkshops, materialChains } from './material-flow-schedule.js';
import { comparePlans } from './opportunity-comparison.js';
import { economicRecipeUse } from './economic-bound.js';
import { collapseRosterInput, expandRosterPlan } from './roster-collapse.js';
import { decodeCsrProblem } from './csr-decode.js';
import { resourceBoundsFromFloor } from './resource-bounds.js';

const MODULE_KEY_TO_NAME = {
    ecological_module: 'Ecological Module',
    kitchen_module: 'Kitchen Module',
    resource_detector: 'Resource Detector',
    crafting_module: 'Crafting Module',
};

const SOLVE_OPTIONS = { mip_rel_gap: 0, time_limit: 30, primal_feasibility_tolerance: 1e-9, mip_feasibility_tolerance: 1e-9 };
const LONG_HORIZON_DAYS = 30;
const MAX_RV = Math.max(...Object.keys(LEVEL_UP_COSTS).map(Number));

function columnValues(problem, result) {
    return Array.from({ length: problem.variables }, (_, i) => result.Columns?.['x' + i]?.Primal ?? 0);
}

function tiebreakOf(problem, values) {
    return (problem.tiebreak || []).reduce((sum, [v, w]) => sum + w * (values[v] || 0), 0);
}

function solveLpRelax(highs, lpOrCsr, { mode = 'obj', numVars = 0, options = null } = {}) {
    const isCsr = Boolean(lpOrCsr && typeof lpOrCsr === 'object' && lpOrCsr.matrix);
    if (!isCsr && typeof highs.createModel !== 'function') {
        const genIdx = lpOrCsr.indexOf('\nGeneral\n');
        return highs.solve(genIdx >= 0 ? lpOrCsr.slice(0, genIdx) + '\nEnd\n' : lpOrCsr);
    }
    const mdl = isCsr
        ? highs.createModel(lpOrCsr)
        : highs.createModel({
            format: 'lp',
            data: (() => {
                const genIdx = lpOrCsr.indexOf('\nGeneral\n');
                return genIdx >= 0 ? lpOrCsr.slice(0, genIdx) + '\nEnd\n' : lpOrCsr;
            })(),
        });
    try {
        if (options) mdl.options.set(options);
        mdl.run();
        if (mdl.getModelStatus() !== highs.constants.modelStatus.optimal) {
            return { Status: 'Other' };
        }
        const ObjectiveValue = mdl.getObjectiveValue();
        if (mode === 'obj') return { Status: 'Optimal', ObjectiveValue };
        const sol = mdl.getSolution();
        const { numCols } = mdl.getDimensions();
        if (mode === 'primalNonzero') {
            const Columns = {};
            const vals = sol.colValue;
            if (isCsr) {
                for (let i = 0; i < numCols; i++) {
                    const v = vals[i];
                    if (v > 1e-7) Columns['x' + i] = { Primal: v };
                }
            } else {
                for (let i = 0; i < numCols; i++) {
                    const v = vals[i];
                    if (v > 1e-7) Columns[mdl.getColName(i)] = { Primal: v };
                }
            }
            return { Status: 'Optimal', ObjectiveValue, Columns };
        }
        const size = Math.max(numVars, numCols);
        const colPrimal = new Float64Array(size);
        const colDual = new Float64Array(size);
        colDual.fill(-1e9);
        const vals = sol.colValue;
        const duals = sol.colDual;
        if (isCsr) {
            colPrimal.set(vals.subarray(0, Math.min(numCols, size)));
            if (duals) colDual.set(duals.subarray(0, Math.min(numCols, size)));
        } else {
            for (let i = 0; i < numCols; i++) {
                const name = mdl.getColName(i);
                if (name.charCodeAt(0) === 120) {
                    const idx = Number(name.slice(1));
                    if (idx >= 0 && idx < size) {
                        colPrimal[idx] = vals[i];
                        if (duals) colDual[idx] = duals[i];
                    }
                }
            }
        }
        const rowDual = sol.rowDual ? new Float64Array(sol.rowDual) : null;
        return { Status: 'Optimal', ObjectiveValue, colPrimal, colDual, rowDual };
    } finally {
        mdl.dispose();
    }
}

function solveLp(highs, problem, options = SOLVE_OPTIONS, incumbent = undefined, timed = false) {
    if (!problem?.lp) return null;
    const opts = timed ? options : planSearchOptions(options);
    let result = solveWithIncumbent(highs, problem, opts, incumbent);
    if (result.Status === 'Infeasible' && !(result.Nodes > 0) && opts.presolve !== 'off') {
        result = solveWithIncumbent(highs, problem, { ...opts, presolve: 'off' }, incumbent);
    }
    const proven = result.Status === 'Optimal';
    if (!proven && !['Objective target reached', 'Gap target reached', 'Time limit reached', 'Search limit reached'].includes(result.Status)) {
        return null;
    }
    if (!Number.isFinite(result.ObjectiveValue) || !result.Columns) return null;
    const values = columnValues(problem, result);
    return { values, proven, objective: result.ObjectiveValue + tiebreakOf(problem, values), upper: result.UpperBound };
}

export function solveJointMipCandidate(highs, problem, options = SOLVE_OPTIONS, incumbent = undefined) {
    return solveLp(highs, problem, options, incumbent);
}

async function solveDirectOnce(pkg, highs, input) {
    const inputJson = JSON.stringify(input);
    const stage = { floors: [] };

    const alignWarm = (prob, prevProb, prevSol) => {
        if (!prob?.variable_keys?.length || !prevProb?.variable_keys?.length || !prevSol?.values?.length) return undefined;
        if (prob.variables === prevProb.variables && prob.variable_keys.every((k, i) => k === prevProb.variable_keys[i])) {
            return prevSol.values;
        }
        const byKey = new Map(prevProb.variable_keys.map((k, i) => [k, prevSol.values[i]]));
        return prob.variable_keys.map(k => byKey.get(k) ?? 0);
    };

    let lastProb = null, lastSol = null;
    if (input.level_up) {
        if (input.level_up.fixed_pace != null) {
            stage.pace = input.level_up.fixed_pace;
        } else {
            const luProb = JSON.parse(pkg.exact_level_up_problem(inputJson));
            if (luProb.lp) {
                const luSol = solveLp(highs, luProb);
                if (!luSol) return { plan: { success: false, error: 'Level-up model infeasible' } };
                stage.pace = luSol.objective;
                lastProb = luProb;
                lastSol = luSol;
            }
        }
    }

    const stageProblems = [];
    for (const target of input.priorities || []) {
        if (!target || target === 'coins') continue;
        const pProb = JSON.parse(pkg.exact_priority_problem(inputJson, JSON.stringify(stage), target));
        if (!pProb.lp) continue;
        const pSol = solveLp(highs, pProb, SOLVE_OPTIONS, alignWarm(pProb, lastProb, lastSol));
        if (!pSol) return { plan: { success: false, error: `Priority ${target} infeasible` } };
        stageProblems.push([pProb, pSol]);
        lastProb = pProb;
        lastSol = pSol;
        if (target === 'level_up') stage.pace = pSol.objective;
        else stage.floors.push([target, pSol.objective]);
    }

    const mainProb = JSON.parse(pkg.exact_problem(inputJson, JSON.stringify(stage)));
    if (!mainProb.lp) return { plan: { success: false, error: 'Empty exact problem' } };
    const mainSol = solveLp(highs, mainProb, {
        ...SOLVE_OPTIONS,
        mip_rel_gap: 0.001,
        mip_pscost_minreliable: 2,
        mip_heuristic_run_feasibility_jump: false,
    }, alignWarm(mainProb, lastProb, lastSol));
    if (!mainSol) return { plan: { success: false, error: 'Main problem infeasible' } };

    const plan = JSON.parse(pkg.exact_plan(inputJson, JSON.stringify(stage), JSON.stringify({
        values: mainSol.values,
        proven: mainSol.proven,
        bound: Number.isFinite(mainSol.upper) ? mainSol.upper : mainSol.objective,
    })));
    return { plan, mainProb, mainSol, stageProblems };
}

async function directSolveSingleStage(pkg, highs, input) {
    if (!input.always_running || input.always_running_recipes != null) {
        return (await solveDirectOnce(pkg, highs, input)).plan;
    }
    const checked = new Set();
    for (let iter = 0; iter < 3; iter++) {
        const res = await solveDirectOnce(pkg, highs, { ...input, always_running_recipes: [...checked] });
        if (!res.plan?.success) {
            if (checked.size === 0) return res.plan;
            break;
        }
        const active = new Set();
        for (const row of res.plan.coin_items || []) {
            if (row.status === 'producing' && row.item_name) active.add(row.item_name);
        }
        if (res.mainProb?.recipe_options && res.mainSol?.values) {
            const use = economicRecipeUse(res.mainProb, res.mainSol.values);
            for (const name of [...use.activeRecipes, ...use.occupiedRecipes]) active.add(name);
        }
        for (const [sp, ss] of res.stageProblems || []) {
            if (sp?.recipe_options && ss?.values) {
                for (const name of economicRecipeUse(sp, ss.values).throttledRecipes) active.add(name);
            }
        }
        const missing = [...active].filter(name => !checked.has(name));
        if (!missing.length) return res.plan;
        for (const name of missing) checked.add(name);
    }
    return (await solveDirectOnce(pkg, highs, { ...input, always_running_recipes: undefined })).plan;
}

export async function defaultSolveSingleStage(pkg, highs, input, opts = {}) {
    if (input.always_running && !input.level_up) {
        const solveModel = async (problem, modelOpts = SOLVE_OPTIONS, _infeasibleMsg, incumbent, timed = false) =>
            solveLp(highs, problem, modelOpts, incumbent, timed);
        let checkedShift = null;
        try {
            const accelerated = await tryPriorityPlan(pkg, input, {
                highs,
                solveModel,
                step: () => {},
                first: () => {},
                skipStaffingRefine: Boolean(opts.skipStaffingRefine),
                skipCoinProof: Boolean(opts.skipCoinProof),
                evaluateCounts: opts.evaluateCounts,
                evaluateBound: opts.evaluateBound,
                evaluateSolve: opts.evaluateSolve,
                ...(opts.parallelWorkers != null ? { parallelWorkers: opts.parallelWorkers } : {}),
                onPrefixReady: opts.onPrefixReady,
                onIncumbent: (plan) => { checkedShift = plan; },
            });
            if (accelerated?.success) return accelerated;
        } catch (_) {
            // Fall through to continuousProduction + direct LP solve
        }
        if (opts.skipStaffingRefine && checkedShift?.success) {
            if (opts.skipCoinProof) return checkedShift;
            const checkedUb = checkedShift.upper_bound;
            const checkedRate = checkedShift.rate_per_second || 0;
            // On roster models without optimal personalities, falling back to unpruned
            // continuousProduction/solveDirectOnce can take 100s+ for <0.5% gain.
            const maxAccept = input.roster ? 1.02 : 1.005;
            if (!Number.isFinite(checkedUb) || checkedRate <= 0 || checkedUb <= checkedRate * maxAccept) return checkedShift;
        }
        const keepCheckedShift = (otherPlan) => {
            const tightUpper = Math.min(checkedShift.upper_bound ?? Infinity, otherPlan?.upper_bound ?? Infinity);
            return Number.isFinite(tightUpper)
                ? { ...checkedShift, upper_bound: Math.max(checkedShift.rate_per_second, tightUpper) }
                : checkedShift;
        };
        const searchInput = checkedShift
            ? {
                ...input,
                compact_dispatch: true,
                always_running_recipes: checkedShift.continuous_checked_recipes?.length
                    ? checkedShift.continuous_checked_recipes
                    : checkedShift.active_continuous_recipes,
            }
            : { ...input, compact_dispatch: true };
        let plan;
        try {
            plan = await continuousProduction(
                searchInput,
                async (trial) => {
                    const p = await directSolveSingleStage(pkg, highs, trial);
                    if (checkedShift?.success && p?.success && !p.proven_optimal
                        && comparePlans(checkedShift, p, input, input, 1e-8).direction <= 0) {
                        return keepCheckedShift(p);
                    }
                    return p;
                },
            );
        } catch (error) {
            if (checkedShift?.success) return checkedShift;
            throw error;
        }
        if (checkedShift?.success && (!plan?.success || comparePlans(checkedShift, plan, input, input, 1e-8).direction < 0)) {
            return keepCheckedShift(plan);
        }
        if (checkedShift?.success && plan?.success && Number.isFinite(checkedShift.upper_bound)) {
            const tightUpper = Math.min(checkedShift.upper_bound, plan.upper_bound ?? Infinity);
            return { ...plan, upper_bound: Math.max(plan.rate_per_second, tightUpper) };
        }
        return plan;
    }

    return directSolveSingleStage(pkg, highs, input);
}

function buildUpgradeLookup(upgradeRows) {
    const map = new Map();
    for (const row of upgradeRows || []) {
        map.set(`${row.kind}:${row.name}:${row.level}`, row);
    }
    return map;
}

function expandTiers(tiers = []) {
    const out = [];
    for (const { count = 0, level = 1 } of tiers) {
        for (let i = 0; i < count; i++) out.push(level);
    }
    return out.sort((a, b) => b - a);
}

function collapseTiers(levels = []) {
    const counts = new Map();
    for (const lv of levels) counts.set(lv, (counts.get(lv) || 0) + 1);
    return [...counts.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([level, count]) => ({ count, level }));
}

function facilitiesEqual(a = {}, b = {}) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
        const ta = expandTiers(a[k]);
        const tb = expandTiers(b[k]);
        if (ta.length !== tb.length) return false;
        for (let i = 0; i < ta.length; i++) if (ta[i] !== tb[i]) return false;
    }
    return true;
}

export function computeUpgradeCost(ownedFacilities = {}, neededFacilities = {}, ownedModules = {}, neededModules = {}, upgradeRows = []) {
    const lookup = buildUpgradeLookup(upgradeRows);
    let facilityCoins = 0;
    let moduleCoins = 0;
    const upgrades = [];
    const nextOwnedFacilities = {};

    const allFacNames = new Set([...Object.keys(ownedFacilities), ...Object.keys(neededFacilities)]);
    for (const name of [...allFacNames].sort()) {
        const have = expandTiers(ownedFacilities[name]);
        const need = expandTiers(neededFacilities[name]);
        const kept = [...have];
        const upCounts = new Map();

        for (let i = 0; i < need.length; i++) {
            const targetLv = need[i];
            if (i < have.length) {
                const curLv = have[i];
                if (targetLv > curLv) {
                    let cost = 0;
                    for (let lv = curLv + 1; lv <= targetLv; lv++) {
                        cost += lookup.get(`facility:${name}:${lv}`)?.upgrade_coins || 0;
                    }
                    facilityCoins += cost;
                    kept[i] = targetLv;
                    const key = `${curLv}->${targetLv}`;
                    const prev = upCounts.get(key) || { fromLevel: curLv, toLevel: targetLv, count: 0, cost: 0 };
                    prev.count += 1;
                    prev.cost += cost;
                    upCounts.set(key, prev);
                }
            } else {
                const buyCost = lookup.get(`facility:${name}:${targetLv}`)?.buy_coins || 0;
                facilityCoins += buyCost;
                kept.push(targetLv);
                const key = `0->${targetLv}`;
                const prev = upCounts.get(key) || { fromLevel: 0, toLevel: targetLv, count: 0, cost: 0 };
                prev.count += 1;
                prev.cost += buyCost;
                upCounts.set(key, prev);
            }
        }
        nextOwnedFacilities[name] = collapseTiers(kept);
        for (const item of upCounts.values()) {
            upgrades.push({ kind: 'facility', name, ...item, auto: false });
        }
    }

    const nextOwnedModules = { ...ownedModules };
    for (const [key, modName] of Object.entries(MODULE_KEY_TO_NAME)) {
        const curLv = ownedModules[key] || 0;
        const targetLv = Math.max(curLv, neededModules[key] || 0);
        if (targetLv > curLv) {
            let cost = 0;
            for (let lv = curLv + 1; lv <= targetLv; lv++) {
                cost += lookup.get(`module:${modName}:${lv}`)?.upgrade_coins || 0;
            }
            moduleCoins += cost;
            nextOwnedModules[key] = targetLv;
            upgrades.push({ kind: 'module', name: modName, fromLevel: curLv, toLevel: targetLv, count: 1, cost, auto: true });
        }
    }

    return {
        totalCoins: facilityCoins + moduleCoins,
        facilityCoins,
        moduleCoins,
        nextOwnedFacilities,
        nextOwnedModules,
        upgrades,
    };
}

function extractUsedFacilities(plan, ownedFacilities, recipeLevelByName = null, sourceFacilities = null) {
    const used = {};
    const swBusy = new Map();
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing') continue;
        const lv = s.facility_level || recipeLevelByName?.get(s.item_name) || 1;
        if (plan?.recipe_switching_candidate && materialChains[s.facility]) {
            const busy = s.busy_units ?? s.facility_count ?? 0;
            if (busy > 1e-4) {
                const prev = swBusy.get(s.facility) || { busy: 0, maxLv: 1 };
                prev.busy += busy;
                prev.maxLv = Math.max(prev.maxLv, lv);
                swBusy.set(s.facility, prev);
            }
            continue;
        }
        const units = Math.ceil(s.facility_count || s.busy_units || 0);
        if (units <= 0) continue;
        if (!used[s.facility]) used[s.facility] = [];
        for (let i = 0; i < units; i++) used[s.facility].push(lv);
    }
    for (const [fac, { busy, maxLv }] of swBusy.entries()) {
        const units = Math.ceil(busy - 1e-4);
        if (units <= 0) continue;
        if (!used[fac]) used[fac] = [];
        for (let i = 0; i < units; i++) used[fac].push(maxLv);
    }
    for (const r of plan?.recipes || []) {
        const units = Math.ceil(r.units || 0);
        if (units <= 0) continue;
        if (!used[r.facility]) used[r.facility] = [];
        for (let i = 0; i < units; i++) used[r.facility].push(r.facility_level || 1);
    }
    const out = {};
    const allNames = new Set([...Object.keys(ownedFacilities || {}), ...Object.keys(used)]);
    for (const name of allNames) {
        const have = expandTiers(ownedFacilities?.[name]);
        const need = (used[name] || []).sort((a, b) => b - a);
        const src = sourceFacilities ? expandTiers(sourceFacilities?.[name]) : null;
        if (src) {
            for (let i = 0; i < need.length; i++) {
                need[i] = Math.max(need[i] || 1, src[i] || 1);
            }
            need.sort((a, b) => b - a);
        }
        const len = Math.max(have.length, need.length);
        const merged = [];
        for (let i = 0; i < len; i++) merged.push(Math.max(have[i] || 1, need[i] || 1));
        if (merged.length) out[name] = collapseTiers(merged);
    }
    return out;
}

function facilityOwnedCount(ownedFacilities, facility) {
    return (ownedFacilities?.[facility] || []).reduce((s, t) => s + (t?.count || 0), 0);
}

function peelDedicatedTailTiers(active, M) {
    let mSub = M;
    let lSub = active.length;
    let totalBusy = active.reduce((s, a) => s + a.busy, 0);
    while (lSub > 2 && mSub > 1) {
        const last = active[lSub - 1];
        const needUnits = Math.max(1, Math.ceil(last.busy - 1e-4));
        const prefixBusy = totalBusy - last.busy;
        if (needUnits === 1 && prefixBusy <= (mSub - 1) - 1e-4) {
            totalBusy = prefixBusy;
            mSub -= 1;
            lSub -= 1;
        } else {
            break;
        }
    }
    return { mSub, lSub };
}

function packSharedMaterialChain(steps, chain, ownedCount = 0) {
    const byItem = new Map();
    let maxFacCount = 0;
    for (const s of steps) {
        const busy = s.busy_units ?? s.facility_count ?? s.units ?? 0;
        if (!(busy > 1e-4)) continue;
        const fc = Math.round(s.facility_count || 0);
        if (fc > maxFacCount) maxFacCount = fc;
        const prev = byItem.get(s.item_name) || { item: s.item_name, busy: 0, electricBusy: 0 };
        prev.busy += busy;
        if (s.electric_level != null) prev.electricBusy += busy;
        byItem.set(s.item_name, prev);
    }
    const active = [...byItem.values()].sort((a, b) => {
        const ia = chain.indexOf(a.item);
        const ib = chain.indexOf(b.item);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const totalBusy = active.reduce((s, a) => s + a.busy, 0);
    const ceilSum = active.reduce((s, a) => s + Math.ceil(a.busy - 1e-4), 0);
    const M = Math.max(1, Math.ceil(totalBusy - 1e-4), maxFacCount, ownedCount || 0);
    const initial = new Map();
    const initialElec = new Map();
    // If every active tier fits on its own dedicated physical machine(s), no switching is needed.
    if (ceilSum <= M) {
        for (const a of active) {
            const cnt = Math.max(1, Math.ceil(a.busy - 1e-4));
            const elecCnt = Math.min(cnt, Math.ceil(a.electricBusy - 1e-4));
            initial.set(a.item, cnt);
            if (elecCnt > 0) initialElec.set(a.item, elecCnt);
        }
        return { initial, initialElec };
    }
    // Tail-merge Day-0 assignment: dedicated fixed machines for head tiers (0..split-1) and
    // merge tiny tail tiers (split..L-1) onto the remaining machine(s), starting on `split`.
    if (active.length >= 3 && M >= 2) {
        for (let split = active.length - 2; split >= 1; split--) {
            let mHead = 0;
            const headCounts = [];
            for (let i = 0; i < split; i++) {
                const cnt = Math.max(1, Math.ceil(active[i].busy - 1e-4));
                headCounts.push(cnt);
                mHead += cnt;
            }
            const mTail = M - mHead;
            if (mTail < 1) continue;
            let tailBusy = 0;
            for (let i = split; i < active.length; i++) tailBusy += active[i].busy;
            if (tailBusy <= mTail - 0.01) {
                for (let i = 0; i < split; i++) {
                    initial.set(active[i].item, headCounts[i]);
                    const ec = Math.min(headCounts[i], Math.ceil(active[i].electricBusy - 1e-4));
                    if (ec > 0) initialElec.set(active[i].item, ec);
                }
                initial.set(active[split].item, mTail);
                if (active[split].electricBusy > 1e-4) initialElec.set(active[split].item, mTail);
                return { initial, initialElec };
            }
        }
    }
    // Peel off dedicated higher tiers (T3, T2) that fit on fixed machines without switching.
    const { mSub, lSub } = peelDedicatedTailTiers(active, M);
    for (let i = lSub; i < active.length; i++) {
        const a = active[i];
        initial.set(a.item, 1);
        if (a.electricBusy > 1e-4) initialElec.set(a.item, 1);
    }
    const sub = active.slice(0, lSub);
    // 2-switch overflow pattern: M_sub - 1 machines stay on T0, machine #M_sub starts on T1.
    if (lSub === 2 && mSub >= 2 && sub[0].busy > (mSub - 1) + 1e-4 && sub[0].busy < mSub - 1e-4
        && (sub[0].busy - (mSub - 1)) <= 0.45) {
        initial.set(sub[0].item, mSub - 1);
        initial.set(sub[1].item, 1);
        const e0 = Math.min(mSub - 1, Math.floor(sub[0].electricBusy + 1e-4));
        if (e0 > 0) initialElec.set(sub[0].item, e0);
        if (sub[1].electricBusy > 1e-4) initialElec.set(sub[1].item, 1);
        return { initial, initialElec };
    }
    const fractional = [];
    for (const entry of sub) {
        const whole = Math.floor(entry.busy + 1e-4);
        const elecWhole = Math.min(whole, Math.floor(entry.electricBusy + 1e-4));
        if (whole > 0) initial.set(entry.item, (initial.get(entry.item) || 0) + whole);
        if (elecWhole > 0) initialElec.set(entry.item, (initialElec.get(entry.item) || 0) + elecWhole);
        const rem = entry.busy - whole;
        if (rem > 1e-4 && rem < 1 - 1e-4) {
            fractional.push({ item: entry.item, share: rem, electric: entry.electricBusy - elecWhole > 1e-4 });
        }
    }
    let cursor = 0;
    for (const r of fractional) {
        if (cursor <= 1e-4) {
            initial.set(r.item, (initial.get(r.item) || 0) + 1);
            if (r.electric) initialElec.set(r.item, (initialElec.get(r.item) || 0) + 1);
        }
        cursor += r.share;
        if (cursor >= 1 - 1e-4) cursor = Math.max(0, cursor - 1);
    }
    return { initial, initialElec };
}

function extractPlanRecipesByFacility(plan, ownedFacilities = null, initialByFacility = null) {
    const map = new Map();
    if (plan?.coin_items?.length) {
        const byFac = new Map();
        for (const s of plan.coin_items) {
            if (s.status !== 'producing' || !s.item_name) continue;
            if (!byFac.has(s.facility)) byFac.set(s.facility, []);
            byFac.get(s.facility).push(s);
        }
        for (const [facility, steps] of byFac) {
            if (initialByFacility?.has(facility)) {
                const override = initialByFacility.get(facility);
                if (override?.size) { map.set(facility, new Map(override)); continue; }
            }
            const chain = materialChains[facility];
            const hasTurns = chain && steps.some(s => /takes turns with/i.test(s.reason || ''));
            if (hasTurns) {
                const { initial } = packSharedMaterialChain(steps, chain, facilityOwnedCount(ownedFacilities, facility));
                if (initial.size) map.set(facility, initial);
                continue;
            }
            const fm = new Map();
            for (const s of steps) {
                fm.set(s.item_name, (fm.get(s.item_name) || 0) + Math.max(1, Math.round(s.facility_count || 1)));
            }
            map.set(facility, fm);
        }
        return map;
    }
    for (const r of plan?.recipes || []) {
        if ((r.rate_per_second || 0) <= 1e-9 && (r.units || 0) <= 0) continue;
        if (!map.has(r.facility)) map.set(r.facility, new Map());
        const fm = map.get(r.facility);
        fm.set(r.name, (fm.get(r.name) || 0) + Math.max(1, Math.round(r.units || 1)));
    }
    return map;
}

function extractElectricByFacility(plan, ownedFacilities = null) {
    const map = new Map();
    const byFac = new Map();
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing' || !s.item_name) continue;
        if (!byFac.has(s.facility)) byFac.set(s.facility, []);
        byFac.get(s.facility).push(s);
    }
    for (const [facility, steps] of byFac) {
        const chain = materialChains[facility];
        const hasTurns = chain && steps.some(s => /takes turns with/i.test(s.reason || ''));
        if (hasTurns) {
            const { initialElec } = packSharedMaterialChain(steps, chain, facilityOwnedCount(ownedFacilities, facility));
            if (initialElec.size) map.set(facility, initialElec);
            continue;
        }
        const fm = new Map();
        for (const s of steps) {
            if (!s.electric_level) continue;
            fm.set(s.item_name, (fm.get(s.item_name) || 0) + Math.max(1, Math.round(s.facility_count || 1)));
        }
        if (fm.size) map.set(facility, fm);
    }
    return map;
}

function extractPlanTeam(plan, rosterMembers = null) {
    const roster = [];
    if (plan?.aniimo?.length) {
        for (const a of plan.aniimo) {
            roster.push(`${a.facility || ''}:${a.name || a.species || ''}`);
        }
        return roster;
    }
    if (rosterMembers?.length) {
        const busyByMember = new Map();
        const facBusyByMember = new Map();
        const addFacBusy = (m, fac, amt) => {
            if (m == null || !fac || !(amt > 1e-6)) return;
            let fm = facBusyByMember.get(m);
            if (!fm) { fm = new Map(); facBusyByMember.set(m, fm); }
            fm.set(fac, (fm.get(fac) || 0) + amt);
        };
        for (const r of plan?.roster_routes || []) {
            if (r.member != null && (r.busy || 0) > 1e-6) {
                busyByMember.set(r.member, (busyByMember.get(r.member) || 0) + r.busy);
                addFacBusy(r.member, r.facility || r.station || '', r.busy);
            }
        }
        if (busyByMember.size === 0) {
            for (const s of plan?.coin_items || []) {
                if (s.status === 'producing' && s.crew != null) {
                    const amt = s.busy_units || s.facility_count || 1;
                    busyByMember.set(s.crew, (busyByMember.get(s.crew) || 0) + amt);
                    addFacBusy(s.crew, s.facility || '', amt);
                }
            }
            for (const [building, m, share] of plan?.staffing || []) {
                if (m != null && (share || 0) > 1e-6) {
                    busyByMember.set(m, (busyByMember.get(m) || 0) + share);
                    addFacBusy(m, building || '', share);
                }
            }
            for (const [, , m, busy] of plan?.crop_assignments || []) {
                if (m != null && (busy || 0) > 1e-6) {
                    busyByMember.set(m, (busyByMember.get(m) || 0) + busy);
                }
            }
        }
        for (const [mIdx, busy] of busyByMember) {
            if (busy <= 1e-6) continue;
            const m = rosterMembers[mIdx];
            const label = m?.name?.trim() || m?.species || `Aniimo #${mIdx + 1}`;
            let primaryFac = '';
            let bestAmt = -1;
            for (const [fac, amt] of facBusyByMember.get(mIdx) || []) {
                if (amt > bestAmt) { bestAmt = amt; primaryFac = fac; }
            }
            const cnt = Math.min(m?.count || 1, Math.max(1, Math.ceil(busy - 1e-6)));
            for (let i = 0; i < cnt; i++) roster.push(`${primaryFac}:${label}`);
        }
        return roster;
    }
    const busyByPool = new Map();
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing') continue;
        const fac = s.facility || '';
        if (s.aniimo_tasks?.length) {
            for (const t of s.aniimo_tasks) {
                const key = `${fac}:${t.ability} Lv.${t.level}`;
                busyByPool.set(key, (busyByPool.get(key) || 0) + (t.busy || 0));
            }
        } else if (s.aniimo) {
            const key = `${fac}:${s.aniimo.ability} Lv.${s.aniimo.level}`;
            busyByPool.set(key, (busyByPool.get(key) || 0) + (s.busy_units || s.facility_count || 1));
        }
    }
    if ((plan?.power_generators || 0) > 0) {
        busyByPool.set(':Lightning', (busyByPool.get(':Lightning') || 0) + plan.power_generators);
    }
    for (const [key, busy] of busyByPool) {
        if (busy <= 1e-6) continue;
        const cnt = Math.max(1, Math.ceil(busy - 1e-6));
        for (let i = 0; i < cnt; i++) roster.push(key);
    }
    return roster;
}

export function computeStageDiff(prevPlan, currPlan, upgrades = [], recipeLevelByName = null, rosterMembers = null, ownedFacilities = null, currInitialByFac = null, prevInitialByFac = null) {
    const prevTeam = extractPlanTeam(prevPlan, rosterMembers);
    const currTeam = extractPlanTeam(currPlan, rosterMembers);
    const prevCounts = new Map();
    const currCounts = new Map();
    for (const k of prevTeam) prevCounts.set(k, (prevCounts.get(k) || 0) + 1);
    for (const k of currTeam) currCounts.set(k, (currCounts.get(k) || 0) + 1);

    const removedByFac = new Map();
    const addedByFac = new Map();
    for (const [k, c] of [...prevCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const diff = c - (currCounts.get(k) || 0);
        if (diff <= 0) continue;
        const sep = k.indexOf(':');
        const fac = sep >= 0 ? k.slice(0, sep) : '';
        const name = sep >= 0 ? k.slice(sep + 1) : k;
        if (!removedByFac.has(fac)) removedByFac.set(fac, []);
        for (let i = 0; i < diff; i++) removedByFac.get(fac).push(name);
    }
    for (const [k, c] of [...currCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const diff = c - (prevCounts.get(k) || 0);
        if (diff <= 0) continue;
        const sep = k.indexOf(':');
        const fac = sep >= 0 ? k.slice(0, sep) : '';
        const name = sep >= 0 ? k.slice(sep + 1) : k;
        if (!addedByFac.has(fac)) addedByFac.set(fac, []);
        for (let i = 0; i < diff; i++) addedByFac.get(fac).push(name);
    }

    const removes = [];
    const swaps = [];
    const adds = [];
    const allTeamFacs = new Set([...removedByFac.keys(), ...addedByFac.keys()]);
    for (const facility of [...allTeamFacs].sort()) {
        const remList = removedByFac.get(facility) || [];
        const addList = addedByFac.get(facility) || [];
        const swapN = facility ? Math.min(remList.length, addList.length) : 0;
        for (let i = 0; i < swapN; i++) {
            swaps.push({ kind: 'swap', from: remList[i], to: addList[i], facility });
        }
        for (let i = swapN; i < remList.length; i++) {
            removes.push({ kind: 'remove', from: remList[i], facility });
        }
        for (let i = swapN; i < addList.length; i++) {
            adds.push({ kind: 'add', to: addList[i], facility });
        }
    }
    const rawTeam = [...removes, ...swaps, ...adds];
    const teamGrouped = new Map();
    for (const item of rawTeam) {
        const gk = `${item.kind}|${item.from || ''}|${item.to || ''}|${item.facility || ''}`;
        const prev = teamGrouped.get(gk);
        if (prev) prev.count = (prev.count || 1) + 1;
        else teamGrouped.set(gk, { ...item });
    }
    const team = [...teamGrouped.values()];

    const recipes = [];
    const prevRec = extractPlanRecipesByFacility(prevPlan, ownedFacilities, prevInitialByFac);
    const currRec = extractPlanRecipesByFacility(currPlan, ownedFacilities, currInitialByFac);
    const prevElec = prevPlan ? extractElectricByFacility(prevPlan, ownedFacilities) : new Map();
    const currElec = extractElectricByFacility(currPlan, ownedFacilities);
    const allFacs = new Set([...prevRec.keys(), ...currRec.keys()]);
    for (const facility of [...allFacs].sort()) {
        const pMap = prevRec.get(facility) || new Map();
        const cMap = currRec.get(facility) || new Map();
        const allIds = new Set([...pMap.keys(), ...cMap.keys()]);
        const removed = [];
        const added = [];
        for (const id of [...allIds].sort()) {
            const p = pMap.get(id) || 0;
            const c = cMap.get(id) || 0;
            if (p > c) removed.push({ id, count: p - c });
            else if (c > p) added.push({ id, count: c - p });
            if (prevPlan && p > 0 && c > 0) {
                const pElec = Math.min(p, prevElec.get(facility)?.get(id) || 0);
                const cElec = Math.min(c, currElec.get(facility)?.get(id) || 0);
                const toElec = Math.max(0, cElec - pElec - Math.max(0, c - p));
                const toAniimo = Math.max(0, pElec - cElec - Math.max(0, p - c));
                if (toElec > 0) {
                    recipes.push({
                        kind: 'mode',
                        modeChange: 'to_electric',
                        facility,
                        toId: id,
                        count: toElec,
                        level: recipeLevelByName?.get(id) || null,
                    });
                }
                if (toAniimo > 0) {
                    recipes.push({
                        kind: 'mode',
                        modeChange: 'to_aniimo',
                        facility,
                        toId: id,
                        count: toAniimo,
                        level: recipeLevelByName?.get(id) || null,
                    });
                }
            }
        }
        let ri = 0;
        let ai = 0;
        while (ri < removed.length && ai < added.length) {
            const n = Math.min(removed[ri].count, added[ai].count);
            recipes.push({
                kind: 'swap',
                facility,
                fromId: removed[ri].id,
                toId: added[ai].id,
                count: n,
                level: recipeLevelByName?.get(added[ai].id) || null,
            });
            removed[ri].count -= n;
            added[ai].count -= n;
            if (removed[ri].count === 0) ri++;
            if (added[ai].count === 0) ai++;
        }
        for (; ai < added.length; ai++) {
            recipes.push({
                kind: 'add',
                facility,
                toId: added[ai].id,
                count: added[ai].count,
                level: recipeLevelByName?.get(added[ai].id) || null,
            });
        }
        for (; ri < removed.length; ri++) {
            recipes.push({
                kind: 'remove',
                facility,
                fromId: removed[ri].id,
                count: removed[ri].count,
                level: recipeLevelByName?.get(removed[ri].id) || null,
            });
        }
    }

    return { upgrades, team, recipes };
}

function modulesAtRv(rv) {
    const out = {};
    for (const [k, list] of Object.entries(MODULE_MAX_LEVELS)) {
        out[k] = list[Math.min(rv, list.length) - 1] || 0;
    }
    return out;
}

function primaryRatePerDay(plan, primaryPriority) {
    if (!plan?.success) return 0;
    if (!primaryPriority || primaryPriority === 'coins' || primaryPriority === 'level_up') {
        return (plan.rate_per_second || 0) * 86400;
    }
    const prioEntry = (plan.priorities || []).find(p => p.target === primaryPriority);
    if (prioEntry) return (prioEntry.per_second || 0) * 86400;
    return (plan.priority_rates?.[primaryPriority] ?? plan.rate_per_second ?? 0) * 86400;
}

function stockToPairs(stockObj = {}) {
    return Object.entries(stockObj)
        .filter(([, q]) => Number.isFinite(q) && q > 0)
        .map(([k, q]) => [k, q]);
}

function computeFutureStockTargets(k, toRv, currentStock, includeProcessing, itemsByName, finalPlan, ownedFacilities) {
    const need = new Map();
    const benchLv = Math.max(0, ...expandTiers(ownedFacilities['Woodworking Bench']));
    const kilnLv = Math.max(0, ...expandTiers(ownedFacilities['Chimney Kiln']));

    const addMaterial = (item, qty) => {
        if (!item || qty <= 0) return;
        const info = itemsByName.get(item);
        const canCraftNow = !info || (
            (info.facility === 'Woodworking Bench' && info.facility_level <= benchLv) ||
            (info.facility === 'Chimney Kiln' && info.facility_level <= kilnLv)
        );
        if (canCraftNow || !info?.raw_materials?.length) {
            need.set(item, (need.get(item) || 0) + qty);
            return;
        }
        // Expand higher-tier material down to raw/craftable prerequisites
        info.raw_materials.forEach((mat, idx) => {
            const perBatch = info.required_amount?.[idx] ?? 1;
            const yieldAmt = info.yield_amount || 1;
            addMaterial(mat, (qty * perBatch) / yieldAmt);
        });
    };

    for (let j = k + 2; j <= toRv; j++) {
        for (const [item, qty] of LEVEL_UP_COSTS[j]?.items || []) {
            addMaterial(item, qty);
        }
    }

    if (includeProcessing && finalPlan) {
        const prodItems = finalPlan.coin_items?.length
            ? finalPlan.coin_items.filter(s => s.status === 'producing').map(s => s.item_name)
            : (finalPlan.recipes || []).filter(r => (r.rate_per_second || 0) > 1e-9).map(r => r.name);
        for (const pName of prodItems) {
            const info = itemsByName.get(pName);
            if (!info || info.sell_currency !== 'coins' || !(info.sell_value > 0)) continue;
            for (const mat of info.raw_materials || []) {
                if (!need.has(mat)) need.set(mat, 500);
            }
        }
    }

    const targets = [];
    for (const [item, total] of need) {
        const rem = total - (currentStock[item] || 0);
        if (rem >= 1) targets.push([item, Math.round(rem)]);
    }
    return targets;
}

async function refineWithFutureStock(pkg, highs, baseStageInput, candFacilities, costList, currentStock, plan, days, futureTargets) {
    if (!futureTargets.length || !Number.isFinite(days) || days <= 0) return plan;
    try {
        const luObj = {
            cost: costList,
            stock: stockToPairs(currentStock),
            future_stock: futureTargets,
            no_sell_stock: true,
        };
        const refInput = {
            ...baseStageInput,
            always_running: false,
            facilities: candFacilities,
            level_up: luObj,
            level_up_preview: null,
        };
        const refJson = JSON.stringify(refInput);
        const floors = (plan.priorities || [])
            .filter(p => p.target && p.target !== 'level_up' && p.target !== 'coins')
            .map(p => [p.target, p.per_second]);
        const stage = {
            pace: 1 / days,
            coins: plan.rate_per_second || 0,
            floors,
        };
        const prob = JSON.parse(pkg.exact_problem(refJson, JSON.stringify(stage)));
        if (!prob?.lp) return plan;
        const sol = solveLp(highs, prob);
        if (!sol) return plan;
        const refined = JSON.parse(pkg.exact_plan(refJson, JSON.stringify(stage), JSON.stringify({
            values: sol.values,
            proven: sol.proven,
            bound: Number.isFinite(sol.upper) ? sol.upper : sol.objective,
        })));
        const refDays = refined?.level_up?.seconds != null ? refined.level_up.seconds / 86400 : Infinity;
        if (refined?.success && refDays <= days + 1e-3) {
            return refined;
        }
    } catch (_) {
        // Keep original plan on refinement error
    }
    return plan;
}

function updateStockAfterStage(currentStock, costItems, plan, durationDays, dailyCoinExpense, stageUpgradeCoins, rvCoinCost) {
    const next = { ...currentStock };
    const report = plan?.level_up || plan?.level_up_preview;
    if (report) {
        for (const req of report.requirements || []) {
            if (req.name === 'coins') continue;
            const have = currentStock[req.name] || 0;
            const endQty = Math.max(0, have + (req.per_second || 0) * 86400 * durationDays - req.need);
            if (endQty >= 1) next[req.name] = endQty;
            else delete next[req.name];
        }
        for (const [item, left] of report.leftovers || []) {
            if (item === 'coins') continue;
            if (left >= 1) next[item] = left;
            else delete next[item];
        }
    } else {
        for (const [item, qty] of costItems) {
            next[item] = Math.max(0, (next[item] || 0) - qty);
            if (next[item] < 1) delete next[item];
        }
    }
    const coinEarned = (plan?.rate_per_second || 0) * 86400 * durationDays;
    next.coins = Math.max(0, (next.coins || 0) + coinEarned - rvCoinCost - stageUpgradeCoins - dailyCoinExpense * durationDays);
    return next;
}

function withWorkshopSwitching(stageInput, alwaysRunning, rvCostItems = [], forcedFacs = null, normalRecipes = null, maxElecOneRecipes = null) {
    const extraNormal = {
        ...(Array.isArray(normalRecipes) && normalRecipes.length ? { recipe_switching_normal_recipes: normalRecipes } : {}),
        ...(Array.isArray(maxElecOneRecipes) && maxElecOneRecipes.length ? { recipe_switching_max_electric_one: maxElecOneRecipes } : {}),
    };
    if (forcedFacs?.length) {
        return { ...stageInput, recipe_switching_relaxation: true, recipe_switching_facilities: forcedFacs, recipe_switching_normal_only: false, ...extraNormal };
    }
    const baseFacs = alwaysRunning ? switchingWorkshops(stageInput) : [];
    const costNames = new Set((rvCostItems || []).map(([name]) => name));
    const swFacs = baseFacs.filter((fac) => {
        const chain = materialChains[fac] || [];
        let neededDepth = 0;
        for (let i = 0; i < chain.length; i++) {
            if (costNames.has(chain[i])) neededDepth = Math.max(neededDepth, i + 1);
        }
        const ownedCount = (stageInput.facilities?.[fac] || []).reduce((s, t) => s + (t.count || 0), 0);
        return neededDepth > ownedCount;
    });
    return swFacs.length > 0
        ? { ...stageInput, recipe_switching_relaxation: true, recipe_switching_facilities: swFacs, recipe_switching_normal_only: false, ...extraNormal }
        : (Object.keys(extraNormal).length ? { ...stageInput, ...extraNormal } : stageInput);
}

const CHAIN_RAW_ITEM = {
    'Woodworking Bench': 'wood_block',
    'Chimney Kiln': 'mineral_sand',
};
const CHAIN_DEFAULT_REQS = [8, 8, 8, 4];

function computeUpstreamRawRate(plan, rawItem, itemsByName) {
    if (!rawItem || !itemsByName) return 0;
    let rate = 0;
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing' || !(s.cycle_time > 0) || !s.item_name) continue;
        const info = itemsByName.get(s.item_name);
        if (!info) continue;
        const units = s.busy_units ?? s.facility_count ?? s.units ?? 0;
        if (!(units > 0)) continue;
        if (info.byproduct_item === rawItem && info.byproduct?.[1] > 0) {
            rate += (units / s.cycle_time) * info.byproduct[1];
        } else if (s.item_name === rawItem) {
            rate += (units / s.cycle_time) * (info.yield_amount || 1);
        }
    }
    return rate;
}

/**
 * Exact piecewise-linear causal simulator for a serial workshop chain (T0 -> T1 -> ... -> T_{L-1}).
 * Tracks inventory conservation and caps each tier at its planned target batch count so intermediate
 * outputs needed directly (e.g. Standard Planks for an RV upgrade) are preserved.
 */
export function simulateMaterialChainSchedule(spec, phases = [], { overflowSingleDrain = false, tailMerge = null } = {}) {
    const { M, L, rawRate, rawTotalNeed, rates, reqs, targetBatches, initInv } = spec;
    const mSub = spec.mSub ?? M;
    const lSub = spec.lSub ?? L;
    const inv = initInv ? [...initInv] : new Array(L + 1).fill(0);
    const produced = new Array(L).fill(0);
    let rawDelivered = 0;
    let t = 0;
    const events = [];
    let prevAssign = null;
    let initAssign = null;

    const withTail = (subAssign) => {
        const full = new Array(L).fill(0);
        for (let i = 0; i < lSub; i++) full[i] = subAssign[i] || 0;
        for (let i = lSub; i < L; i++) full[i] = 1;
        return full;
    };
    const allSubOn = (k) => {
        const sub = new Array(lSub).fill(0);
        sub[k] = mSub;
        return withTail(sub);
    };

    const recordAssign = (assign) => {
        if (!prevAssign) {
            initAssign = [...assign];
        } else if (assign.some((v, i) => v !== prevAssign[i])) {
            events.push({ sec: t, from: [...prevAssign], to: [...assign] });
        }
        prevAssign = [...assign];
    };

    const advanceSub = (dt, assign, inflow0) => {
        if (dt <= 1e-9) return;
        let rem = dt;
        for (let iter = 0; iter < 16 && rem > 1e-9; iter++) {
            const r = new Array(L).fill(0);
            const dInv = new Array(L + 1).fill(0);
            dInv[0] = inflow0;
            for (let i = 0; i < L; i++) {
                const remTarget = targetBatches ? Math.max(0, targetBatches[i] - produced[i]) : Infinity;
                if (assign[i] > 0 && remTarget > 1e-9) {
                    const cap = assign[i] * rates[i];
                    const inRate = dInv[i];
                    r[i] = inv[i] > 1e-9 ? cap : Math.min(cap, Math.max(0, inRate) / reqs[i]);
                    dInv[i] -= r[i] * reqs[i];
                    dInv[i + 1] += r[i];
                }
            }
            let step = rem;
            for (let i = 0; i < L; i++) {
                if (inv[i] > 1e-9 && dInv[i] < -1e-12) {
                    const hit = inv[i] / (-dInv[i]);
                    if (hit < step) step = hit;
                }
                if (targetBatches && r[i] > 1e-12) {
                    const remTarget = targetBatches[i] - produced[i];
                    if (remTarget > 1e-9) {
                        const hitT = remTarget / r[i];
                        if (hitT < step) step = hitT;
                    }
                }
            }
            for (let i = 0; i <= L; i++) inv[i] = Math.max(0, inv[i] + dInv[i] * step);
            for (let i = 0; i < L; i++) produced[i] += r[i] * step;
            t += step;
            rem -= step;
        }
    };

    for (const ph of phases) {
        if (ph.endSec <= t + 1e-9) continue;
        recordAssign(ph.assign);
        const dur = ph.endSec - t;
        const rawRem = Math.max(0, rawTotalNeed - rawDelivered);
        if (rawRem > 1e-9 && rawRate > 1e-12) {
            const tRaw = rawRem / rawRate;
            if (tRaw < dur - 1e-9) {
                rawDelivered += rawRate * tRaw;
                advanceSub(tRaw, ph.assign, rawRate);
                advanceSub(dur - tRaw, ph.assign, 0);
            } else {
                rawDelivered += rawRate * dur;
                advanceSub(dur, ph.assign, rawRate);
            }
        } else {
            advanceSub(dur, ph.assign, 0);
        }
    }

    // End-of-stage drain
    if (tailMerge) {
        // Dedicated prefix tiers (0..split-1) stay fixed forever; machine #M drains tail tiers split..L-1
        // one by one (e.g. #4 switches ONCE Refined Ore -> Microcrystalline Ore Plate after T0..T2 finish).
        const { split, headCounts } = tailMerge;
        const makeTailAssign = (tailTier) => {
            const a = new Array(L).fill(0);
            for (let i = 0; i < split; i++) a[i] = headCounts[i];
            a[tailTier] = M - headCounts.reduce((s, v) => s + v, 0);
            return a;
        };
        const aInit = makeTailAssign(split);
        recordAssign(aInit);
        const rawRem = Math.max(0, rawTotalNeed - rawDelivered);
        if (rawRem > 1e-6 && rawRate > 1e-12) {
            const tRaw = rawRem / rawRate;
            rawDelivered = rawTotalNeed;
            advanceSub(tRaw, aInit, rawRate);
        }
        // Drain any tiny residual on prefix tiers 0..split while #M is still on `split`.
        for (let k = 0; k <= split; k++) {
            const remK = targetBatches ? Math.max(0, targetBatches[k] - produced[k]) : (inv[k] / reqs[k]);
            const batchesK = Math.min(remK, inv[k] / reqs[k]);
            if (batchesK > 1e-6 && aInit[k] > 0) {
                advanceSub(batchesK / (aInit[k] * rates[k]), aInit, 0);
            }
        }
        // Now switch ONLY the tail machine(s) sequentially through split+1 .. L-1, snapping each
        // switch up to a whole hour so upstream tiers are 100% done before the UI switch timestamp.
        for (let k = split + 1; k < L; k++) {
            const snappedT = Math.max(t, Math.ceil(t / 3600) * 3600);
            if (snappedT > t + 1e-9) advanceSub(snappedT - t, prevAssign, 0);
            const ak = makeTailAssign(k);
            recordAssign(ak);
            const remK = targetBatches ? Math.max(0, targetBatches[k] - produced[k]) : (inv[k] / reqs[k]);
            const batchesK = Math.min(remK, inv[k] / reqs[k]);
            if (batchesK > 1e-6 && ak[k] > 0) {
                advanceSub(batchesK / (ak[k] * rates[k]), ak, 0);
            }
        }
        return {
            doneSec: t,
            doneDays: t / 86400,
            produced,
            inv,
            events,
            initAssign: initAssign || aInit,
        };
    }

    // End-of-stage drain for the switching sub-chain (0..lSub-1); dedicated tail tiers (lSub..L-1)
    // run continuously on their own fixed machines with zero switches.
    const need0 = targetBatches ? Math.max(0, targetBatches[0] - produced[0]) : Infinity;
    if (need0 > 1e-6 && (rawTotalNeed - rawDelivered > 1e-6 || inv[0] > 1e-6)) {
        const a0 = allSubOn(0);
        recordAssign(a0);
        const rawRem = Math.max(0, rawTotalNeed - rawDelivered);
        if (rawRem > 1e-6 && rawRate > 1e-12) {
            const tRaw = rawRem / rawRate;
            rawDelivered = rawTotalNeed;
            advanceSub(tRaw, a0, rawRate);
        }
        const rem0 = targetBatches ? Math.max(0, targetBatches[0] - produced[0]) : (inv[0] / reqs[0]);
        const batches0 = Math.min(rem0, inv[0] / reqs[0]);
        if (batches0 > 1e-6) {
            advanceSub(batches0 / (mSub * rates[0]), a0, 0);
        }
    }
    if (overflowSingleDrain && lSub === 2 && mSub >= 2) {
        // Keep the (mSub - 1) T0 machines untouched and switch ONLY machine #mSub back to T1.
        const rem1 = targetBatches ? Math.max(0, targetBatches[1] - produced[1]) : (inv[1] / reqs[1]);
        const batches1 = Math.min(rem1, inv[1] / reqs[1]);
        if (batches1 > 1e-6) {
            const a1 = withTail([mSub - 1, 1]);
            recordAssign(a1);
            advanceSub(batches1 / rates[1], a1, 0);
        }
    } else {
        for (let k = 1; k < lSub; k++) {
            const remK = targetBatches ? Math.max(0, targetBatches[k] - produced[k]) : (inv[k] / reqs[k]);
            const batchesK = Math.min(remK, inv[k] / reqs[k]);
            if (batchesK > 1e-6) {
                const ak = allSubOn(k);
                recordAssign(ak);
                advanceSub(batchesK / (mSub * rates[k]), ak, 0);
            }
        }
    }
    // Finish any tiny residual on the dedicated tail tiers without switching any machine.
    if (lSub < L) {
        const curA = prevAssign || allSubOn(Math.min(1, lSub - 1));
        for (let k = lSub; k < L; k++) {
            const remK = targetBatches ? Math.max(0, targetBatches[k] - produced[k]) : (inv[k] / reqs[k]);
            const batchesK = Math.min(remK, inv[k] / reqs[k]);
            if (batchesK > 1e-6) {
                advanceSub(batchesK / rates[k], curA, 0);
            }
        }
    }

    return {
        doneSec: t,
        doneDays: t / 86400,
        produced,
        inv,
        events,
        initAssign: initAssign || allSubOn(0),
    };
}

function extractMaterialChainSpec(plan, facility, durationDays, switchedFacilities = null, itemsByName = null, ownedFacilities = null) {
    const chain = materialChains[facility];
    if (!chain) return null;
    const facSteps = (plan?.coin_items || []).filter(s => s.status === 'producing' && s.facility === facility && s.item_name);
    if (facSteps.length < 2) return null;
    const hasTurns = facSteps.some(s => /takes turns with/i.test(s.reason || ''));
    const isSwitchedFac = (Array.isArray(switchedFacilities) && switchedFacilities.includes(facility)) || hasTurns;
    const byItem = new Map();
    let maxFacCount = 0;
    for (const step of facSteps) {
        const busy = isSwitchedFac
            ? (step.busy_units ?? step.facility_count ?? step.units ?? 0)
            : (step.facility_count ?? step.units ?? step.busy_units ?? 0);
        if (!(busy > 1e-4)) continue;
        const fc = Math.round(step.facility_count || 0);
        if (fc > maxFacCount) maxFacCount = fc;
        const cyc = Number.isFinite(step.cycle_time) && step.cycle_time > 0 ? step.cycle_time : 22.7;
        const rate = 1 / cyc;
        const prev = byItem.get(step.item_name) || { item: step.item_name, busy: 0, electricBusy: 0, rateWeight: 0, physCap: 0, physUnits: 0 };
        prev.busy += busy;
        if (step.electric_level != null) prev.electricBusy += busy;
        prev.rateWeight += busy * rate;
        const stepUnits = Math.max(1, Math.ceil(busy - 1e-4));
        prev.physCap += stepUnits * rate;
        prev.physUnits += stepUnits;
        byItem.set(step.item_name, prev);
    }
    const active = [...byItem.values()]
        .map(e => {
            const mixed = e.electricBusy > 1e-4 && (e.busy - e.electricBusy) > 1e-4;
            const totalUnits = Math.max(1, Math.ceil(e.busy - 1e-4));
            // When a tier mixes manual (#1) + E-mode (#2), its true per-unit physical capacity
            // across `totalUnits` machines is `physCap / physUnits` (not busy-weighted average!).
            const capRate = mixed && e.physUnits >= totalUnits
                ? (e.physCap / e.physUnits)
                : (e.busy > 0 ? e.rateWeight / e.busy : 1 / 22.7);
            return {
                item: e.item,
                chainIdx: chain.indexOf(e.item),
                busy: e.busy,
                electricBusy: e.electricBusy,
                rateWeight: e.rateWeight,
                rate: capRate,
            };
        })
        .filter(e => e.chainIdx >= 0)
        .sort((a, b) => a.chainIdx - b.chainIdx);
    if (active.length < 2) return null;

    let totalBusy = 0;
    let ceilSum = 0;
    let fractionalCount = 0;
    for (const a of active) {
        totalBusy += a.busy;
        const whole = Math.floor(a.busy + 1e-4);
        ceilSum += Math.ceil(a.busy - 1e-4);
        const rem = a.busy - whole;
        if (rem > 1e-4 && rem < 1 - 1e-4) fractionalCount++;
    }
    const ownedCount = facilityOwnedCount(ownedFacilities, facility);
    const M = Math.max(1, Math.ceil(totalBusy - 1e-4), isSwitchedFac ? maxFacCount : 0, ownedCount);
    if (fractionalCount < 2 || ceilSum <= M) return null;

    const { mSub, lSub } = peelDedicatedTailTiers(active, M);
    const L = active.length;
    const Dsec = (Number.isFinite(durationDays) && durationDays > 1e-3) ? durationDays * 86400 : 86400;
    const rates = active.map(a => a.rate);
    const reqs = active.map(a => {
        const info = itemsByName?.get(a.item);
        const r = info?.required_amount?.[0];
        return Number.isFinite(r) && r > 0 ? r : (CHAIN_DEFAULT_REQS[a.chainIdx] ?? 8);
    });
    const targetBatches = active.map((a, i) => (a.rateWeight ?? (a.busy * rates[i])) * Dsec);
    const initInv = new Array(L + 1).fill(0);
    for (let i = 1; i < L; i++) {
        const deficit = targetBatches[i] * reqs[i] - targetBatches[i - 1];
        if (deficit > 1e-6) initInv[i] = deficit;
    }

    const rawItem = active[0].chainIdx === 0 ? CHAIN_RAW_ITEM[facility] : chain[active[0].chainIdx - 1];
    const minRawRate = (targetBatches[0] * reqs[0]) / Dsec;
    const upstreamRate = computeUpstreamRawRate(plan, rawItem, itemsByName);
    const leftoverRaw = ((plan?.level_up?.leftovers || plan?.level_up_preview?.leftovers || [])
        .find(([name]) => name === rawItem)?.[1]) || 0;
    const leftoverRate = leftoverRaw > 0 ? (targetBatches[0] * reqs[0] + leftoverRaw) / Dsec : 0;
    const rawRate = Math.max(minRawRate, upstreamRate, leftoverRate);
    const rawTotalNeed = targetBatches[0] * reqs[0];

    return {
        facility,
        M,
        mSub,
        L,
        lSub,
        active,
        items: active.map(a => a.item),
        busy: active.map(a => a.busy),
        isElectric: active.map(a => a.electricBusy > a.busy * 0.5),
        rates,
        reqs,
        targetBatches,
        initInv,
        rawItem,
        rawRate,
        rawTotalNeed,
        durationDays: Dsec / 86400,
    };
}

function planRareWorkshopSchedule(spec, goalDays = null) {
    const { M, L, rawRate, rawTotalNeed, rates, reqs, targetBatches, durationDays } = spec;
    const mSub = spec.mSub ?? M;
    const lSub = spec.lSub ?? L;
    const Dsec = durationDays * 86400;
    const rawStopSec = rawRate > 1e-12 ? rawTotalNeed / rawRate : 0;
    const b0Raw = rawRate / (rates[0] * reqs[0]);
    const w0Sec = targetBatches[0] / rates[0];
    const w1Sec = targetBatches[1] / rates[1];

    const withTail = (sub) => {
        const full = new Array(L).fill(0);
        for (let i = 0; i < lSub; i++) full[i] = sub[i] || 0;
        for (let i = lSub; i < L; i++) full[i] = 1;
        return full;
    };
    const allT0 = withTail([mSub]);
    const splitT1 = withTail(mSub >= 2 ? [mSub - 1, 1] : [0, 1]);

    const cands = [];
    // K = 0: pure all-mSub serial cascade (only lSub - 1 bulk switches across the whole stage)
    cands.push({ K: 0, dedicated: false, overflow: false, minMidDays: Infinity, sim: simulateMaterialChainSchedule(spec, []) });

    // Dedicated split when fewer than mSub machines already exceed raw inflow
    const m0Needed = Math.max(1, Math.ceil(b0Raw - 1e-4));
    if (mSub >= 2 && m0Needed < mSub && rawStopSec > 0) {
        const sub = new Array(lSub).fill(0);
        sub[0] = m0Needed;
        sub[1] = mSub - m0Needed;
        cands.push({
            K: 0,
            dedicated: true,
            overflow: false,
            minMidDays: rawStopSec / 86400,
            sim: simulateMaterialChainSchedule(spec, [{ endSec: rawStopSec, assign: withTail(sub) }]),
        });
    }

    // 2-Switch Overflow pattern when only [T0, T1] share mSub >= 2 machines and T0 overflow is small
    // (e.g. Kiln #1 Fire 4 covers 95.6% of raw; Kiln #2 starts on T1, helps T0 briefly before rawStop,
    // then returns to T1 — only 2 single-machine switches total across the entire stage!).
    if (lSub === 2 && mSub >= 2 && b0Raw > (mSub - 1) + 1e-4 && b0Raw < mSub - 1e-4 && rawStopSec > 7200) {
        const fixedRawCap = (mSub - 1) * rates[0] * reqs[0];
        const overflowRaw = Math.max(0, rawTotalNeed - fixedRawCap * rawStopSec);
        const clearDur = Math.min(rawStopSec * 0.85, (overflowRaw / (rates[0] * reqs[0])) * 1.03);
        const tHelpStart = Math.max(3600, rawStopSec - clearDur);
        const overflowPhases = [
            { endSec: tHelpStart, assign: splitT1 },
            { endSec: rawStopSec, assign: allT0 },
        ];
        cands.push({
            K: 0,
            dedicated: false,
            overflow: true,
            minMidDays: Math.min(tHelpStart, rawStopSec - tHelpStart) / 86400,
            sim: simulateMaterialChainSchedule(spec, overflowPhases, { overflowSingleDrain: true }),
        });
    }

    // K = 1, 2, 3 rare mid-stage T1 windows on machine #mSub + end-of-stage all-mSub cascade
    let tailT2plus = 0;
    for (let i = 2; i < lSub; i++) tailT2plus += targetBatches[i] / (mSub * rates[i]);

    for (const K of [1, 2, 3]) {
        const horizons = [rawStopSec];
        if (Dsec - tailT2plus > rawStopSec + 3600) horizons.push(Dsec - tailT2plus);
        let bestForK = null;
        for (const H of horizons) {
            const maxOff = Math.max(0, mSub * H - w0Sec);
            const t2Total = Math.min(w1Sec * 0.98, maxOff * 0.96);
            if (t2Total <= 3600) continue;
            const t1Total = H - t2Total;
            if (t1Total <= 3600) continue;
            const dt2 = t2Total / K;
            const t0ProdRate = Math.min(mSub * rates[0], rawRate / reqs[0]);
            const t0NetDrainInT2 = Math.max(0, rates[1] * reqs[1] - (mSub - 1) * rates[0]);
            const minFirstT0 = Math.min(t1Total * 0.8, (t0NetDrainInT2 * dt2) / Math.max(1e-12, t0ProdRate) * 1.02);
            const rawPileRate = Math.max(0, rawRate - (mSub - 1) * rates[0] * reqs[0]);
            const rawDrainRate = Math.max(1e-9, mSub * rates[0] * reqs[0] - rawRate);
            const wantLastT0 = H <= rawStopSec + 60
                ? Math.min(t1Total * 0.5, (rawPileRate / rawDrainRate) * dt2 * 1.03)
                : Math.min(t1Total * 0.5, (H - rawStopSec) + Math.max(0, (rawPileRate * dt2 - (mSub * rates[0] * reqs[0]) * (H - rawStopSec)) / rawDrainRate));
            const lastT0 = Math.max(0, Math.min(t1Total - minFirstT0, wantLastT0));
            const remT0 = Math.max(0, t1Total - lastT0);
            const firstT0 = K === 1 ? remT0 : Math.max(minFirstT0, remT0 / K);
            const otherT0 = K > 1 ? Math.max(0, (remT0 - firstT0) / (K - 1)) : 0;

            const phases = [];
            let cur = 0;
            let minMidSec = dt2;
            for (let c = 0; c < K; c++) {
                const d0 = c === 0 ? firstT0 : otherT0;
                if (d0 > 60) {
                    minMidSec = Math.min(minMidSec, d0);
                    cur += d0;
                    phases.push({ endSec: cur, assign: allT0 });
                }
                cur += dt2;
                phases.push({ endSec: cur, assign: splitT1 });
            }
            if (lastT0 > 60) {
                minMidSec = Math.min(minMidSec, lastT0);
                cur += lastT0;
                phases.push({ endSec: cur, assign: allT0 });
            }
            const sim = simulateMaterialChainSchedule(spec, phases);
            if (!bestForK || sim.doneSec < bestForK.sim.doneSec) {
                bestForK = { K, dedicated: false, overflow: false, minMidDays: minMidSec / 86400, sim };
            }
        }
        if (bestForK) cands.push(bestForK);
    }

    // Tail-merge pattern: give dedicated fixed machines to the busy head tiers (0..split-1) and
    // merge the tiny tail tiers (split..L-1, e.g. T2+T3 on #4) onto the remaining machine(s).
    // Produces just 1 switch (#4: T2 -> T3) for RV 21->22, stays 100% mode-pure (never toggles
    // manual <-> E-mode on the same machine), and keeps #3 & #4 in E-mode!
    let tailMergeCand = null;
    if (L >= 3 && M >= 2) {
        for (let split = L - 2; split >= 1; split--) {
            const headCounts = [];
            let mHead = 0;
            for (let i = 0; i < split; i++) {
                const cnt = Math.max(1, Math.ceil(spec.busy[i] - 1e-4));
                headCounts.push(cnt);
                mHead += cnt;
            }
            const mTail = M - mHead;
            if (mTail < 1) continue;
            let tailBusy = 0;
            for (let i = split; i < L; i++) tailBusy += spec.busy[i];
            if (tailBusy > mTail - 0.01) continue;
            const tailModePure = !spec.isElectric || spec.isElectric.slice(split).every(v => v === spec.isElectric[split]);
            let sim = simulateMaterialChainSchedule(spec, [], { tailMerge: { split, headCounts } });
            // If a single end-of-stage T_{L-1} drain delays the whole stage by >= ~5h (e.g. +8h on
            // RV 21->22 Microcrystalline Ore Plate), run one pre-drain pass on machine #M just
            // before rawStopSec so ~97% of T_{L-1} is crafted early and the stage finishes on time!
            const goalBound = goalDays ?? durationDays;
            if (mTail === 1 && split === L - 2 && sim.doneDays > goalBound + 0.15 && rawStopSec > 7200) {
                const drainFinalSec = targetBatches[L - 1] / rates[L - 1];
                const catchupSec = Math.max(7200, Math.ceil((spec.busy[split] * (drainFinalSec + 7200) * 1.35) / 3600) * 3600);
                const tBack = Math.floor((rawStopSec - catchupSec) / 3600) * 3600;
                const tStart = Math.floor((tBack - Math.ceil(drainFinalSec / 3600) * 3600) / 3600) * 3600;
                if (tStart >= 3600 && tBack >= tStart + 3600 && rawStopSec >= tBack + 3600) {
                    const aInit = new Array(L).fill(0);
                    const aFinal = new Array(L).fill(0);
                    for (let i = 0; i < split; i++) { aInit[i] = headCounts[i]; aFinal[i] = headCounts[i]; }
                    aInit[split] = 1;
                    aFinal[L - 1] = 1;
                    const simPre = simulateMaterialChainSchedule(
                        spec,
                        [{ endSec: tStart, assign: aInit }, { endSec: tBack, assign: aFinal }],
                        { tailMerge: { split, headCounts } },
                    );
                    if (simPre.doneDays < sim.doneDays - 0.20) {
                        sim = simPre;
                    }
                }
            }
            const cand = {
                K: 0,
                dedicated: false,
                overflow: false,
                tailMerge: true,
                tailSlotNum: mTail === 1 ? M : null,
                tailModePure,
                minMidDays: rawStopSec / 86400,
                sim,
            };
            if (!tailMergeCand
                || (cand.tailModePure && !tailMergeCand.tailModePure)
                || (cand.tailModePure === tailMergeCand.tailModePure
                    && (cand.sim.doneDays < tailMergeCand.sim.doneDays - 0.10
                        || (cand.sim.doneDays <= tailMergeCand.sim.doneDays + 0.10
                            && (cand.sim.events.length < tailMergeCand.sim.events.length
                                || (cand.sim.events.length === tailMergeCand.sim.events.length && cand.sim.doneSec < tailMergeCand.sim.doneSec)))))) {
                tailMergeCand = cand;
            }
        }
    }

    const finalizeCandidate = (cand) => {
        if (!cand?.sim) return cand;
        if (cand.tailMerge) return cand;
        const rawEvents = cand.sim.events || [];
        if (!rawEvents.length) return cand;
        if (cand.overflow) {
            // 2-switch overflow: snap the first switch (T1 -> T0) down to whole hour so raw
            // finishes <= rawStop, then ceiling-snap the return switch (T0 -> T1).
            const ev0 = rawEvents[0];
            const tHelpSnap = Math.max(3600, Math.floor(ev0.sec / 3600) * 3600);
            const phases = [
                { endSec: tHelpSnap, assign: splitT1 },
                { endSec: rawStopSec, assign: allT0 },
            ];
            const sim = simulateMaterialChainSchedule(spec, phases, { overflowSingleDrain: true });
            const events = sim.events.map(e => ({ ...e }));
            let shiftSec = 0;
            if (events.length >= 2) {
                const shifted = events[1].sec;
                const snapped = Math.max(events[0].sec + 3600, Math.ceil(shifted / 3600) * 3600);
                shiftSec = snapped - events[1].sec;
                events[1].sec = snapped;
            }
            const finalDoneSec = sim.doneSec + shiftSec + (lSub < L ? 900 : 0);
            return { ...cand, sim: { ...sim, events, doneSec: finalDoneSec, doneDays: finalDoneSec / 86400 } };
        }
        // Identify where the final all-mSub end-of-stage cascade begins (mSub machines moving
        // monotonically up tiers 1 -> 2 -> ... -> lSub-1).
        let cascadeStart = rawEvents.length;
        for (let i = rawEvents.length - 1; i >= 0; i--) {
            const to = rawEvents[i].to;
            const singleTier = to.slice(0, lSub).findIndex(v => v === mSub);
            if (singleTier >= 1) cascadeStart = i;
            else break;
        }
        const snappedMidPhases = [];
        let curSec = 0;
        let curAssign = cand.sim.initAssign;
        for (let i = 0; i < cascadeStart; i++) {
            const ev = rawEvents[i];
            const prevSec = i === 0 ? 0 : rawEvents[i - 1].sec;
            const snapSec = (ev.sec - prevSec) >= 7200
                ? Math.max(curSec + 3600, Math.round(ev.sec / 3600) * 3600)
                : Math.max(curSec + 60, Math.ceil(ev.sec / 60) * 60);
            snappedMidPhases.push({ endSec: snapSec, assign: curAssign });
            curSec = snapSec;
            curAssign = ev.to;
        }
        const sim = simulateMaterialChainSchedule(spec, snappedMidPhases);
        const events = sim.events.map(e => ({ ...e }));
        let shiftSec = 0;
        for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            const isCascade = ev.to.slice(0, lSub).some((v, idx) => idx >= 1 && v === mSub);
            if (!isCascade) continue;
            const shifted = ev.sec + shiftSec;
            const prevEvSec = i > 0 ? events[i - 1].sec : 0;
            const durBefore = shifted - prevEvSec;
            const snapped = durBefore >= 7200
                ? Math.max(prevEvSec + 3600, Math.ceil(shifted / 3600) * 3600)
                : Math.max(prevEvSec + 60, Math.ceil(shifted / 60) * 60);
            shiftSec = snapped - ev.sec;
            ev.sec = snapped;
        }
        const finalDoneSec = sim.doneSec + shiftSec;
        return {
            ...cand,
            sim: {
                ...sim,
                events,
                doneSec: finalDoneSec,
                doneDays: finalDoneSec / 86400,
            },
        };
    };

    const minAllowedMidDays = Math.min(1.5, durationDays * 0.15);
    const targetDays = goalDays ?? durationDays;
    let best = cands[0];
    for (let i = 1; i < cands.length; i++) {
        const c = cands[i];
        if (c.dedicated || c.overflow) {
            const betterTime = c.sim.doneDays < best.sim.doneDays - 0.05;
            const fewerSwSameTime = c.sim.events.length < best.sim.events.length && c.sim.doneDays <= best.sim.doneDays + 0.05;
            if (betterTime || fewerSwSameTime) best = c;
            continue;
        }
        if (c.minMidDays < minAllowedMidDays) continue;
        if (best.sim.doneDays <= targetDays + 0.02) continue;
        const saveDays = best.sim.doneDays - c.sim.doneDays;
        if (saveDays >= 0.25 || (c.sim.doneDays <= targetDays + 0.02 && saveDays >= 0.10)) {
            best = c;
        }
    }
    const finalizedHead = finalizeCandidate(best);
    if (tailMergeCand) {
        const headEvents = finalizedHead?.sim?.events?.length ?? Infinity;
        const tailEvents = tailMergeCand.sim.events.length;
        const headDone = finalizedHead?.sim?.doneDays ?? Infinity;
        const tailDone = tailMergeCand.sim.doneDays;
        const headMixesModes = Boolean(spec.isElectric && lSub >= 2 && spec.isElectric[0] !== spec.isElectric[1]);
        const preferForPurity = headMixesModes && tailMergeCand.tailModePure && tailDone <= headDone + 0.50;
        const preferForFewerSwitches = tailEvents < headEvents && tailDone <= Math.max(headDone, targetDays) + 0.40;
        const preferForSpeed = tailDone < headDone - 0.05 && tailEvents <= headEvents;
        if (preferForPurity || preferForFewerSwitches || preferForSpeed) {
            return tailMergeCand;
        }
    }
    return finalizedHead;
}

/**
 * Compute the true causal completion time (in days) across all switched material-chain workshops
 * under rare-switch schedules. Returns `durationDays` when no switching is needed.
 */
export function evaluateWorkshopCausalDays(plan, durationDays, switchedFacilities = null, itemsByName = null, ownedFacilities = null) {
    if (!Number.isFinite(durationDays) || durationDays <= 1e-3) return durationDays;
    let maxDays = durationDays;
    for (const facility of Object.keys(materialChains)) {
        const spec = extractMaterialChainSpec(plan, facility, durationDays, switchedFacilities, itemsByName, ownedFacilities);
        if (!spec) continue;
        const chosen = planRareWorkshopSchedule(spec, durationDays);
        if (chosen?.sim?.doneDays > maxDays) maxDays = chosen.sim.doneDays;
    }
    return maxDays;
}

/**
 * Compute timed workshop recipe switches (Woodworking Bench & Chimney Kiln) for a stage.
 * For finite stages, uses a causally verified rare-switch schedule (dedicated tail machines where
 * possible, 2-switch overflow when a fast Fire/Artisanship worker covers almost all intake, or
 * a handful of multi-day mid-stage switches on machine #mSub plus an end-of-stage cascade drain).
 */
function computeStageSwitchesAndInitial(plan, durationDays, switchedFacilities = null, itemsByName = null, ownedFacilities = null) {
    const initialByFacility = new Map();
    const merged = new Map();
    const pushSwitch = (sw) => {
        const mins = Number.isFinite(sw.afterMinutes) ? sw.afterMinutes : (sw.afterHours || 0) * 60;
        const key = `${sw.recurringDaily ? 'd' : 'f'}:${mins}:${sw.facility}:${sw.buildingNum || 0}:${sw.fromItem}:${sw.toItem}`;
        const prev = merged.get(key);
        if (prev) prev.count += sw.count || 1;
        else merged.set(key, { ...sw, count: sw.count || 1 });
    };

    const handledMaterialFacs = new Set();
    if (Number.isFinite(durationDays) && durationDays > 1e-3) {
        const specs = [];
        let stageGoalDays = durationDays;
        for (const facility of Object.keys(materialChains)) {
            handledMaterialFacs.add(facility);
            const spec = extractMaterialChainSpec(plan, facility, durationDays, switchedFacilities, itemsByName, ownedFacilities);
            if (!spec) {
                // Even when 0 switches are needed (ceilSum <= M), populate initialByFacility
                // from the actual producing tiers so a solver's 24h recipe_schedule or
                // fallback packing never hides higher-tier dedicated units (#3, #4).
                const chain = materialChains[facility];
                const facSteps = (plan?.coin_items || []).filter(s => s.status === 'producing' && s.facility === facility && s.item_name);
                if (facSteps.length > 0) {
                    const hasTurns = facSteps.some(s => /takes turns with/i.test(s.reason || ''));
                    const hasSched = Boolean(plan?.recipe_schedule?.buildings?.some(b => b.facility === facility));
                    if (hasTurns || hasSched || (Array.isArray(switchedFacilities) && switchedFacilities.includes(facility))) {
                        const fm = new Map();
                        const byItem = new Map();
                        for (const s of facSteps) {
                            const b = s.busy_units ?? s.facility_count ?? s.units ?? 0;
                            if (b > 1e-4) byItem.set(s.item_name, (byItem.get(s.item_name) || 0) + b);
                        }
                        for (const item of chain) {
                            const b = byItem.get(item);
                            if (b > 1e-4) fm.set(item, Math.max(1, Math.ceil(b - 1e-4)));
                        }
                        if (fm.size) initialByFacility.set(facility, fm);
                    }
                }
                continue;
            }
            const probe = planRareWorkshopSchedule(spec, durationDays);
            if (probe?.sim?.doneDays > stageGoalDays) stageGoalDays = probe.sim.doneDays;
            specs.push(spec);
        }
        for (const spec of specs) {
            const chosen = planRareWorkshopSchedule(spec, stageGoalDays);
            const initAssign = chosen?.sim?.initAssign;
            if (initAssign?.length === spec.L) {
                const fm = new Map();
                for (let i = 0; i < spec.L; i++) {
                    if (initAssign[i] > 0) fm.set(spec.items[i], initAssign[i]);
                }
                if (fm.size) initialByFacility.set(spec.facility, fm);
            }
            const events = chosen?.sim?.events || [];
            for (const ev of events) {
                const fromTiers = [];
                const toTiers = [];
                for (let i = 0; i < spec.L; i++) {
                    const delta = ev.to[i] - ev.from[i];
                    if (delta < 0) fromTiers.push({ i, count: -delta });
                    else if (delta > 0) toTiers.push({ i, count: delta });
                }
                let fi = 0;
                let ti = 0;
                while (fi < fromTiers.length && ti < toTiers.length) {
                    const moved = Math.min(fromTiers[fi].count, toTiers[ti].count);
                    const afterDays = ev.sec / 86400;
                    const afterMinutes = Math.max(1, Math.round(ev.sec / 60));
                    const afterHours = Math.max(1, Math.round(ev.sec / 3600));
                    const slotNum = chosen.tailMerge ? chosen.tailSlotNum : (spec.mSub ?? spec.M);
                    pushSwitch({
                        afterDays,
                        afterHours,
                        afterMinutes,
                        facility: spec.facility,
                        buildingNum: moved === 1 ? slotNum : null,
                        count: moved,
                        fromItem: spec.items[fromTiers[fi].i],
                        toItem: spec.items[toTiers[ti].i],
                        recurringDaily: false,
                        causalDoneDays: chosen.sim.doneDays,
                    });
                    fromTiers[fi].count -= moved;
                    toTiers[ti].count -= moved;
                    if (fromTiers[fi].count === 0) fi++;
                    if (toTiers[ti].count === 0) ti++;
                }
            }
        }
    }

    if (plan?.recipe_schedule?.phases?.length > 1) {
        const schedule = plan.recipe_schedule;
        const jobById = new Map((schedule.jobs || []).map(j => [j.id, j]));
        const facCount = new Map();
        const bldgInfo = new Map();
        for (const b of schedule.buildings || []) {
            const num = (facCount.get(b.facility) || 0) + 1;
            facCount.set(b.facility, num);
            bldgInfo.set(b.id, { facility: b.facility, buildingNum: num });
        }
        const totalSec = schedule.phases.reduce((s, p) => s + (p.duration || 0), 0) || 86400;
        const horizonDays = (Number.isFinite(durationDays) && durationDays > 1e-3) ? durationDays : 30;
        const lastItemByBuilding = new Map();
        let elapsed = 0;
        for (const phase of schedule.phases) {
            for (const a of phase.assignments || []) {
                const job = jobById.get(a.job);
                const info = bldgInfo.get(a.building);
                if (!job?.item || !info?.facility) continue;
                if (handledMaterialFacs.has(info.facility)) continue;
                const prevItem = lastItemByBuilding.get(a.building);
                if (prevItem && prevItem !== job.item && elapsed > 0) {
                    const afterDays = (elapsed / totalSec) * horizonDays;
                    pushSwitch({
                        afterDays,
                        afterHours: Math.max(1, Math.round(afterDays * 24)),
                        facility: info.facility,
                        buildingNum: info.buildingNum,
                        count: 1,
                        fromItem: prevItem,
                        toItem: job.item,
                        recurringDaily: false,
                    });
                }
                lastItemByBuilding.set(a.building, job.item);
            }
            elapsed += phase.duration || 0;
        }
    }

    const switches = Array.from(merged.values()).map(({ _single, ...rest }) => rest).sort((a, b) =>
        (a.afterMinutes ?? a.afterHours * 60) - (b.afterMinutes ?? b.afterHours * 60)
        || a.facility.localeCompare(b.facility)
        || (a.buildingNum || 0) - (b.buildingNum || 0));
    return { switches, initialByFacility };
}

/**
 * Identify ONLY the E-mode bottleneck recipe(s) (typically Tier 0: Coarse Sifted Ore / Rough Lumber)
 * on material-chain facilities that currently need switching. Higher tiers (#2, #3, #4) stay in E-mode.
 */
function findSwitchingBottleneckRecipes(plan, durationDays, swFacs, itemsByName, ownedFacilities) {
    const byFac = new Map();
    const recipes = [];
    if (!plan?.coin_items?.length || !(Number.isFinite(durationDays) && durationDays > 1e-3)) {
        return { byFac, recipes };
    }
    const elecItems = new Set(
        plan.coin_items
            .filter(s => s.status === 'producing' && s.item_name && s.electric_level != null)
            .map(s => `${s.facility}|${s.item_name}`)
    );
    for (const facility of Object.keys(materialChains)) {
        const spec = extractMaterialChainSpec(plan, facility, durationDays, swFacs, itemsByName, ownedFacilities);
        if (!spec) continue;
        const planned = planRareWorkshopSchedule(spec, durationDays);
        if (!(planned?.sim?.events?.length > 0)) continue;
        const picked = [];
        for (let i = 0; i < spec.lSub; i++) {
            const item = spec.items[i];
            if (!elecItems.has(`${facility}|${item}`)) continue;
            if (i === 0 || spec.busy[i] > 1.0 - 1e-3) {
                picked.push(item);
            }
        }
        if (picked.length) {
            byFac.set(facility, picked);
            recipes.push(...picked);
        }
    }
    return { byFac, recipes };
}

function summarizeRareSwitches(plan, durationDays, swFacs, itemsByName, ownedFacilities) {
    const sw = computeStageSwitches(plan, durationDays, swFacs, itemsByName, ownedFacilities);
    const byFac = new Map();
    let maxCausalDays = durationDays;
    for (const s of sw) {
        const cur = byFac.get(s.facility) || { switches: 0, doneDays: durationDays };
        cur.switches += s.count || 1;
        if ((s.causalDoneDays || 0) > cur.doneDays) cur.doneDays = s.causalDoneDays;
        byFac.set(s.facility, cur);
        if ((s.causalDoneDays || 0) > maxCausalDays) maxCausalDays = s.causalDoneDays;
    }
    return {
        switches: sw,
        totalSwitches: sw.reduce((sum, s) => sum + (s.count || 1), 0),
        maxCausalDays,
        byFac,
    };
}

/**
 * Among bottleneck recipes forced manual, find those that STILL need > 1 machine (e.g. 1.08–1.30),
 * so machine #1 can run a fast manual worker while machine #2 uses E-mode overflow (<= 1 electric unit)
 * instead of hiring a second manual Aniimo.
 */
function splitOverflowForMaxElecOne(plan, recipesList) {
    const busyByItem = new Map();
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing' || !s.item_name) continue;
        const b = s.busy_units ?? s.facility_count ?? 0;
        if (b > 1e-4) busyByItem.set(s.item_name, (busyByItem.get(s.item_name) || 0) + b);
    }
    const keepNormal = [];
    const maxElecOne = [];
    for (const r of recipesList || []) {
        const b = busyByItem.get(r) || 0;
        if (b > 1.0 + 1e-3 && b <= 1.35) maxElecOne.push(r);
        else keepNormal.push(r);
    }
    return { keepNormal, maxElecOne };
}

export function computeStageSwitches(plan, durationDays, switchedFacilities = null, itemsByName = null, ownedFacilities = null) {
    return computeStageSwitchesAndInitial(plan, durationDays, switchedFacilities, itemsByName, ownedFacilities).switches;
}

const PROC_MAX_DAYS = 30;

async function solveJointMilpContinuous({
    pkg,
    highs,
    stageSpecs,
    finalInput,
    finalFloors,
    finalPlan,
    initialStock,
    includeProcessing,
    dailyCoinExpense,
    cleanBase,
    report,
    itemsByName = null,
    baselinePlans = null,
    finalLpCeiling = null,
    evalPoolBounds = null,
    evalLpProbe = null,
    evaluateCounts = null,
    solveJointMip = null,
}) {
    const finalCoinsPerSec = finalPlan.rate_per_second || 0;
    const isRoster = cleanBase.aniimo === 'roster' || Boolean(cleanBase.roster);
    const finalWorkshopRecipes = new Map();
    for (const step of finalPlan.coin_items || []) {
        if (step.status !== 'producing' || !step.item_name) continue;
        if (step.facility !== 'Woodworking Bench' && step.facility !== 'Chimney Kiln') continue;
        const count = Math.max(1, Math.round(step.facility_count ?? step.units ?? 1));
        const rate = (step.cycle_time > 0 && step.busy_units > 0) ? (step.busy_units / step.cycle_time) : 1e-5;
        const minRate = Math.min(1e-5, Math.max(1e-6, rate * 0.01));
        const prev = finalWorkshopRecipes.get(step.item_name);
        if (prev) {
            prev.count += count;
            prev.minRate = Math.max(prev.minRate, minRate);
        } else {
            finalWorkshopRecipes.set(step.item_name, { count, minRate });
        }
    }
    const jointStages = stageSpecs.map(s => ({
        input: withWorkshopSwitching({
            ...s.stageInput,
            always_running: cleanBase.always_running,
            compact_dispatch: true,
        }, cleanBase.always_running, s.rvCostItems, s.useWorkshopSwitching, s.useWorkshopSwitchingNormalRecipes, s.useWorkshopSwitchingMaxElecOne),
        floors: s.floors,
        duration_days: s.days,
        rv_cost: s.rvCostItems,
        rv_and_upgrade_coins: s.rvCoinCost + s.upgradeCoinCost,
    }));

    let hasProcStage = false;
    let tProc = 0;
    let lpProbeSol = null;
    let lpProbeProb = null;
    const lpColPrimal = (v) => lpProbeSol?.colPrimal ? (lpProbeSol.colPrimal[v] ?? 0) : (lpProbeSol?.Columns?.['x' + v]?.Primal ?? 0);
    const lpColDual = (v) => lpProbeSol?.colDual ? (lpProbeSol.colDual[v] ?? -1e9) : (lpProbeSol?.Columns?.['x' + v]?.Dual ?? -1e9);
    const lpRowDual = (r) => lpProbeSol?.rowDual ? (lpProbeSol.rowDual[r] ?? 0) : (lpProbeSol?.Rows?.[r]?.Dual ?? 0);
    let rLp0 = finalCoinsPerSec;
    let exactLpProbePromise = null;
    let tProcFast = NaN;
    if (includeProcessing || isRoster) {
        if (Number.isFinite(finalLpCeiling)) {
            rLp0 = Math.max(rLp0, finalLpCeiling);
        } else {
            try {
                const p0InpJson = JSON.stringify({
                    ...finalInput,
                    always_running_recipes: cleanBase.always_running ? [] : undefined,
                    compact_dispatch: true,
                });
                const p0StageJson = JSON.stringify({ floors: finalFloors });
                const p0 = typeof pkg?.exact_problem_csr === 'function'
                    ? decodeCsrProblem(pkg.exact_problem_csr(p0InpJson, p0StageJson))
                    : JSON.parse(pkg.exact_problem(p0InpJson, p0StageJson));
                const p0Target = p0?.csrLp || p0?.lp;
                if (p0Target) {
                    const r0 = solveLpRelax(highs, p0Target, { mode: 'obj' });
                    if (r0?.Status === 'Optimal' && Number.isFinite(r0.ObjectiveValue)) {
                        rLp0 = Math.max(rLp0, r0.ObjectiveValue);
                    }
                }
            } catch (_) { /* ignore */ }
        }

        const lpProbeInput = {
            stages: jointStages.map(s => ({
                ...s,
                input: {
                    ...s.input,
                    always_running: cleanBase.always_running,
                    always_running_recipes: cleanBase.always_running ? [] : undefined,
                },
            })),
            proc_stage: includeProcessing ? {
                input: {
                    ...finalInput,
                    always_running: cleanBase.always_running,
                    always_running_recipes: cleanBase.always_running ? [] : undefined,
                    compact_dispatch: true,
                },
                floors: finalFloors,
                final_coins_per_sec: Math.max(finalCoinsPerSec, rLp0 * 1.02),
                max_days: PROC_MAX_DAYS,
            } : null,
            initial_stock: stockToPairs(initialStock),
            ...(isRoster && (cleanBase.roster?.members?.length ?? 0) >= 30 ? { prune_dead_inventory: true } : {}),
        };
        if (isRoster && includeProcessing && evalLpProbe && typeof pkg?.exact_multi_stage_problem_csr === 'function') {
            exactLpProbePromise = evalLpProbe(lpProbeInput);
            try {
                const csrBytes = pkg.exact_multi_stage_problem_csr(JSON.stringify({ ...lpProbeInput, relax_work_posts: true }));
                const fastProb = decodeCsrProblem(csrBytes);
                if (fastProb?.csrLp) {
                    const fastSol = solveLpRelax(highs, fastProb.csrLp, { mode: 'primalNonzero', options: { simplex_strategy: 1 } });
                    if (fastSol?.Status === 'Optimal' && fastProb.proc_days_var != null) {
                        tProcFast = fastSol.Columns?.['x' + fastProb.proc_days_var]?.Primal ?? 0;
                        tProc = tProcFast;
                    }
                }
            } catch (_) { /* fall back to awaiting exactLpProbePromise */ }
            if (!Number.isFinite(tProcFast)) {
                const exactRes = await exactLpProbePromise;
                exactLpProbePromise = null;
                if (exactRes) {
                    lpProbeProb = exactRes.prob;
                    lpProbeSol = exactRes.sol;
                    if (lpProbeSol?.Status === 'Optimal' && lpProbeProb?.proc_days_var != null) {
                        tProc = lpColPrimal(lpProbeProb.proc_days_var);
                    }
                }
            }
        }
        if (!exactLpProbePromise && !lpProbeProb) {
            const lpProbeJson = JSON.stringify(lpProbeInput);
            const useCsr = typeof pkg?.exact_multi_stage_problem_csr === 'function';
            lpProbeProb = useCsr
                ? decodeCsrProblem(pkg.exact_multi_stage_problem_csr(lpProbeJson))
                : JSON.parse(pkg.exact_multi_stage_problem(lpProbeJson));
            const lpTarget = lpProbeProb?.csrLp || lpProbeProb?.lp;
            if (lpTarget) {
                lpProbeSol = solveLpRelax(highs, lpTarget, { mode: 'full', numVars: lpProbeProb.variables || 0, options: { simplex_strategy: 1 } });
                if (lpProbeSol?.Status === 'Optimal' && lpProbeProb.proc_days_var != null) {
                    tProc = lpColPrimal(lpProbeProb.proc_days_var);
                }
            }
        }
        if (includeProcessing && tProc > 1e-2) {
            hasProcStage = true;
            jointStages.push({
                input: {
                    ...finalInput,
                    always_running: cleanBase.always_running,
                    compact_dispatch: true,
                    level_up: null,
                    level_up_preview: null,
                },
                floors: finalFloors,
                duration_days: tProc,
                rv_cost: [],
                rv_and_upgrade_coins: 0,
            });
        }
    }
    let lpTProc = tProc;

    const byBaseItem = new Map();
    if (itemsByName) {
        for (const it of itemsByName.values()) {
            const base = it.name.replace(/^quick_/, '').split('#')[0];
            if (!byBaseItem.has(base)) byBaseItem.set(base, []);
            byBaseItem.get(base).push(it);
        }
    }
    const selectPrunedRecipes = (stageIdx, baselinePlan, extraCount, extraSeedNames = [], maxWorkersPerRecipe = 0, includeBaseline = !isRoster) => {
        const rVars = lpProbeProb?.stage_recipe_vars?.[stageIdx];
        if (!lpProbeSol || lpProbeSol.Status !== 'Optimal' || !rVars?.length) return undefined;
        const selected = new Set();
        const queue = [];
        const addRecipe = (rawName) => {
            const name = rawName ? rawName.replace(/(__by\d+|__electric\d*|__uncovered)+$/g, '').split('#')[0] : '';
            if (!name || selected.has(name)) return;
            selected.add(name);
            queue.push(name);
            if (name.startsWith('quick_')) {
                const baseName = name.slice(6);
                if (baseName && !selected.has(baseName)) {
                    selected.add(baseName);
                    queue.push(baseName);
                }
            }
        };
        for (const name of extraSeedNames) addRecipe(name);
        if (!isRoster) {
            for (const step of baselinePlan?.coin_items || []) {
                if (!step.status || step.status === 'producing') addRecipe(step.item_name);
            }
        }
        if (!isRoster || includeBaseline) {
            for (const prod of baselinePlan?.income_streams || []) addRecipe(prod.name);
        }
        if (stageIdx > 0) {
            for (const [name, vIdx] of lpProbeProb?.inventory_vars?.[stageIdx - 1] || []) {
                if (lpColPrimal(vIdx) > 1e-6) addRecipe(name);
            }
        }
        for (const [name, vIdx] of lpProbeProb?.inventory_vars?.[stageIdx] || []) {
            if (lpColPrimal(vIdx) > 1e-6) addRecipe(name);
        }
        const candidates = [];
        for (const [name, vIdx] of rVars) {
            const primal = lpColPrimal(vIdx);
            const dual = lpColDual(vIdx);
            if (primal > 1e-9) addRecipe(name);
            else if (isRoster || !name.includes('__uncovered')) candidates.push([name, dual]);
        }
        candidates.sort((a, b) => b[1] - a[1]);
        const seenExtraBases = new Set();
        for (let i = 0; i < candidates.length; i++) {
            const [candName, candDual] = candidates[i];
            const isDegenerateOpt = !isRoster && extraCount > 0 && candDual >= -1e-4;
            if (seenExtraBases.size >= extraCount && (!isDegenerateOpt || seenExtraBases.size >= extraCount + 24)) break;
            const base = candName.split('__')[0];
            if (seenExtraBases.has(base)) continue;
            seenExtraBases.add(base);
            addRecipe(candName);
        }
        while (queue.length > 0 && itemsByName) {
            const cur = queue.shift();
            if (!isRoster && extraCount > 20) {
                for (const alt of byBaseItem.get(cur.replace(/^quick_/, '').split('#')[0]) || []) addRecipe(alt.name);
            }
            const clean = cur.replace(/__by\d+$|__electric$|__uncovered$/g, '');
            const itemObj = itemsByName.get(cur) || itemsByName.get(clean);
            if (!itemObj?.raw_materials) continue;
            const mats = Array.isArray(itemObj.raw_materials) ? itemObj.raw_materials : Object.keys(itemObj.raw_materials);
            for (const mat of mats) {
                if (itemsByName.has(mat)) addRecipe(mat);
                if (!isRoster && extraCount > 20) {
                    for (const alt of byBaseItem.get(mat.replace(/^quick_/, '').split('#')[0]) || []) addRecipe(alt.name);
                }
            }
        }
        let variants;
        if (isRoster && maxWorkersPerRecipe >= 0) {
            const ownedCount = cleanBase.roster?.members?.length ?? Infinity;
            const selectedVariants = new Set();
            if (includeBaseline) {
                for (const rt of baselinePlan?.roster_routes || []) {
                    if (rt?.item && rt.member != null) {
                        selectedVariants.add(`${rt.item}__by${rt.member}`);
                    }
                }
            }
            const byBase = new Map();
            for (const [name, vIdx] of rVars) {
                const base = name.replace(/(__by\d+|__electric\d*|__uncovered)+$/g, '').split('#')[0];
                if (!selected.has(base)) continue;
                const primal = lpColPrimal(vIdx);
                const dual = lpColDual(vIdx);
                const mMatch = name.match(/__by(\d+)$/);
                const isReserve = Boolean(mMatch && Number(mMatch[1]) >= ownedCount);
                if (primal > 1e-9 || isReserve) {
                    selectedVariants.add(name);
                } else {
                    if (!byBase.has(base)) byBase.set(base, []);
                    byBase.get(base).push([name, dual]);
                }
            }
            const basesWithVariant = new Set();
            for (const name of selectedVariants) {
                basesWithVariant.add(name.replace(/(__by\d+|__electric\d*|__uncovered)+$/g, '').split('#')[0]);
            }
            for (const base of selected) {
                const list = byBase.get(base);
                if (!list?.length) continue;
                list.sort((a, b) => b[1] - a[1]);
                const take = maxWorkersPerRecipe > 0 ? maxWorkersPerRecipe : (!basesWithVariant.has(base) ? 1 : 0);
                for (let i = 0; i < Math.min(take, list.length); i++) {
                    selectedVariants.add(list[i][0]);
                }
            }
            variants = Array.from(selectedVariants);
        }
        return { recipes: Array.from(selected), variants };
    };

    const procTargetRate = Math.max(finalCoinsPerSec, rLp0 * 1.02);
    let zLpCoins = lpProbeSol?.Status === 'Optimal'
        ? (lpProbeSol.ObjectiveValue + (lpTProc > 1e-2 ? lpTProc * (procTargetRate - finalCoinsPerSec) : 0)) * 86400
        : Infinity;
    let procPenalty = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;

    const polishFixedIntLp = (lpStr, vals) => {
        const genIdx = lpStr.indexOf('\nGeneral\n');
        if (genIdx < 0) return null;
        const intVars = new Set(Array.from(lpStr.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
        const bndIdx = lpStr.indexOf('\nBounds\n');
        if (bndIdx < 0 || bndIdx > genIdx) return null;
        const bndLines = lpStr.slice(bndIdx + 8, genIdx).split('\n').map(line => {
            const m = line.match(/\bx(\d+)\b/);
            if (m && intVars.has(Number(m[1]))) {
                const v = Math.round(vals[Number(m[1])] ?? 0);
                return ` ${v} <= x${m[1]} <= ${v}`;
            }
            return line;
        });
        const fixedLp = lpStr.slice(0, bndIdx + 8) + bndLines.join('\n') + '\nEnd\n';
        const mdl = highs.createModel({ format: 'lp', data: fixedLp });
        try {
            mdl.options.set({ primal_feasibility_tolerance: 1e-9, dual_feasibility_tolerance: 1e-9 });
            mdl.run();
            if (mdl.getModelStatus() !== highs.constants.modelStatus.optimal) return null;
            const sol = mdl.getSolution();
            if (!sol?.colValue) return null;
            const out = vals.slice();
            for (let i = 0; i < sol.colValue.length; i++) {
                const name = mdl.getColName(i);
                const idx = Number(name.slice(1));
                if (Number.isInteger(idx) && idx >= 0 && idx < out.length) out[idx] = sol.colValue[i];
            }
            return { values: out, objective: mdl.getObjectiveValue() };
        } finally {
            mdl.dispose();
        }
    };

    const repairExactUnits = (exactTrialJson, relaxedProb, relaxedVals, ubFallback, stageCount, allowPolish = false, relaxedObj = NaN) => {
        if (!exactTrialJson || !relaxedProb?.variable_keys?.length || !relaxedVals?.length) return null;
        const solveExactTrial = (trialJson) => {
            const exactProb = JSON.parse(pkg.exact_multi_stage_problem(trialJson));
            if (!exactProb?.lp || exactProb.variable_keys?.length !== exactProb.variables) return null;
            const unitsByKey = new Map();
            for (let i = 0; i < relaxedProb.variable_keys.length; i++) {
                const k = relaxedProb.variable_keys[i];
                if (k && k.includes(':units:')) unitsByKey.set(k, Math.round(relaxedVals[i] ?? 0));
            }
            const genIdx = exactProb.lp.indexOf('\nGeneral\n');
            const bndIdx = exactProb.lp.indexOf('\nBounds\n');
            if (genIdx < 0 || bndIdx < 0 || bndIdx > genIdx) return null;
            const intSet = new Set(Array.from(exactProb.lp.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
            const bndLines = exactProb.lp.slice(bndIdx + 8, genIdx).split('\n').map(line => {
                const m = line.match(/\bx(\d+)\b/);
                if (!m) return line;
                const v = Number(m[1]);
                const k = exactProb.variable_keys[v];
                if (!intSet.has(v) || !k || !k.includes(':units:')) return line;
                const val = unitsByKey.get(k) ?? 0;
                return ` ${val} <= x${v} <= ${val}`;
            });
            const fixedExactProb = {
                ...exactProb,
                lp: exactProb.lp.slice(0, bndIdx + 8) + bndLines.join('\n') + exactProb.lp.slice(genIdx),
            };
            let sol = solveLp(highs, fixedExactProb, {
                mip_rel_gap: 0.0005,
                mip_max_nodes: 256,
                mip_heuristic_effort: 0.3,
                mipIterations: 60000,
                primal_feasibility_tolerance: 1e-9,
                mip_feasibility_tolerance: 1e-9,
            });
            let activeProb = fixedExactProb;
            if (!sol) {
                // Relaxed work_posts or pair_coverage can pick exact :units: that
                // are slightly infeasible under exact integer posts/pairs. Keep
                // inactive :units: at 0 (or fall back to free exactProb) and let
                // HiGHS adjust the active units with exact posts/pairs.
                const zeroOnlyLines = exactProb.lp.slice(bndIdx + 8, genIdx).split('\n').map(line => {
                    const m = line.match(/\bx(\d+)\b/);
                    if (!m) return line;
                    const v = Number(m[1]);
                    const k = exactProb.variable_keys[v];
                    if (!intSet.has(v) || !k || !k.includes(':units:')) return line;
                    const val = unitsByKey.get(k) ?? 0;
                    return val === 0 ? ` 0 <= x${v} <= 0` : line;
                });
                const zeroOnlyProb = {
                    ...exactProb,
                    lp: exactProb.lp.slice(0, bndIdx + 8) + zeroOnlyLines.join('\n') + exactProb.lp.slice(genIdx),
                };
                const relaxByKey = new Map();
                for (let i = 0; i < relaxedProb.variable_keys.length; i++) {
                    const k = relaxedProb.variable_keys[i];
                    if (k) relaxByKey.set(k, relaxedVals[i] ?? 0);
                }
                const warmVec = exactProb.variable_keys.map(k => relaxByKey.get(k) ?? 0);
                sol = solveLp(highs, zeroOnlyProb, {
                    mip_rel_gap: 0.001,
                    mip_max_nodes: 256,
                    mip_heuristic_effort: 0.4,
                    mipIterations: 120000,
                    primal_feasibility_tolerance: 1e-9,
                    mip_feasibility_tolerance: 1e-9,
                }, warmVec);
                if (sol) {
                    activeProb = zeroOnlyProb;
                }
                const lostWorkers = Boolean(sol && Number.isFinite(relaxedObj) && relaxedObj > 1 && sol.objective < relaxedObj * 0.999);
                if (!sol) {
                    const freeSol = solveLp(highs, exactProb, {
                        mip_rel_gap: 0.001,
                        mip_max_nodes: 256,
                        mip_heuristic_effort: 0.4,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mipIterations: 120000,
                        primal_feasibility_tolerance: 1e-9,
                        mip_feasibility_tolerance: 1e-9,
                    }, warmVec);
                    if (freeSol) {
                        sol = freeSol;
                        activeProb = exactProb;
                    }
                } else if (lostWorkers && exactProb.stage_var_ranges?.length >= 2) {
                    const exBoundLines = exactProb.lp.slice(bndIdx + 8, genIdx).split('\n');
                    const exBoundIdx = new Map();
                    for (let i = 0; i < exBoundLines.length; i++) {
                        const m = exBoundLines[i].match(/\bx(\d+)\b/);
                        if (m) exBoundIdx.set(Number(m[1]), i);
                    }
                    const exPrefix = exactProb.lp.slice(0, bndIdx + 8);
                    const exSuffix = exactProb.lp.slice(genIdx);
                    const M = exactProb.stage_var_ranges.length;
                    let curSol = sol;
                    for (let freeK = M - 1; freeK >= 0; freeK--) {
                        if (curSol.objective >= relaxedObj * 0.999) break;
                        const lines = exBoundLines.slice();
                        for (let s = 0; s < M; s++) {
                            if (s === freeK) continue;
                            const [lo, hi] = exactProb.stage_var_ranges[s];
                            for (let v = lo; v < hi; v++) {
                                if (!intSet.has(v)) continue;
                                const idx = exBoundIdx.get(v);
                                if (idx != null) {
                                    const val = Math.round(curSol.values[v] ?? 0);
                                    lines[idx] = ` ${val} <= x${v} <= ${val}`;
                                }
                            }
                        }
                        const stageProb = { ...exactProb, lp: exPrefix + lines.join('\n') + exSuffix };
                        const stageSol = solveLp(highs, stageProb, {
                            mip_rel_gap: 0.0005,
                            mip_max_nodes: 128,
                            mip_heuristic_effort: 0.25,
                            mip_pscost_minreliable: 2,
                            mip_heuristic_run_feasibility_jump: false,
                            mipIterations: 60000,
                            primal_feasibility_tolerance: 1e-9,
                            mip_feasibility_tolerance: 1e-9,
                        }, curSol.values);
                        if (stageSol && stageSol.objective > curSol.objective + 1e-4) {
                            curSol = stageSol;
                            activeProb = exactProb;
                        }
                    }
                    sol = curSol;
                }
            }
            if (!sol) return null;
            let dec = JSON.parse(pkg.exact_multi_stage_plans(trialJson, JSON.stringify({
                values: sol.values,
                proven: false,
                bound: Number.isFinite(ubFallback) ? ubFallback : sol.objective,
            })));
            if (allowPolish && !(dec?.success && dec.stages?.length === stageCount)) {
                try {
                    const polLp = polishFixedIntLp(activeProb.lp, sol.values);
                    if (polLp) {
                        dec = JSON.parse(pkg.exact_multi_stage_plans(trialJson, JSON.stringify({
                            values: polLp.values,
                            proven: false,
                            bound: Number.isFinite(ubFallback) ? ubFallback : polLp.objective,
                        })));
                        if (dec?.success && dec.stages?.length === stageCount) {
                            dec._warm = { keys: exactProb.variable_keys, values: polLp.values, objective: polLp.objective };
                            return dec;
                        }
                    }
                } catch (_) { /* ignore */ }
            }
            if (dec?.success && dec.stages?.length === stageCount) {
                dec._warm = { keys: exactProb.variable_keys, values: sol.values, objective: sol.objective };
                return dec;
            }
            return null;
        };
        if (relaxedProb.stage_var_ranges?.length === stageCount) {
            try {
                const obj = JSON.parse(exactTrialJson);
                for (let k = 0; k < stageCount; k++) {
                    const st = obj.stages?.[k];
                    if (!st) continue;
                    const recs = new Set();
                    const [lo, hi] = relaxedProb.stage_var_ranges[k];
                    for (let v = lo; v < hi; v++) {
                        if ((relaxedVals[v] ?? 0) <= 1e-8) continue;
                        const vk = relaxedProb.variable_keys[v];
                        const mKey = vk && /^s\d+:(?:units|rate):(.+)$/.exec(vk);
                        if (mKey) {
                            const base = mKey[1].replace(/#\d+$/, '').split('__')[0];
                            if (base) recs.add(base);
                        }
                    }
                    for (const [n] of st.rv_cost || []) recs.add(n.split('#')[0]);
                    for (const [n] of st.floors || []) recs.add(n.split('#')[0]);
                    for (const n of Object.keys(st.input?.season_crop_minimums || {})) recs.add(n.split('#')[0]);
                    const q = [...recs];
                    while (q.length) {
                        const cur = q.shift();
                        if (cur.startsWith('quick_')) {
                            const b = cur.slice(6);
                            if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                        }
                        const mats = itemsByName?.get(cur)?.raw_materials;
                        const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                        for (const m of matList) {
                            const b = m.split('#')[0];
                            if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                        }
                    }
                    if (recs.size > 0) st.input = { ...st.input, include_recipes: [...recs] };
                }
                const prunedDec = solveExactTrial(JSON.stringify(obj));
                if (prunedDec?.success && prunedDec.stages?.length === stageCount) return prunedDec;
            } catch (_) { /* fall back to full exactTrialJson */ }
        }
        return solveExactTrial(exactTrialJson);
    };

    let ercSeedsByStage = null;
    let ercCountsMap = null;
    let lastP2StagePrune = null;
    const buildJointTrialStages = (stagesList, extraCount, maxWorkersPerRecipe, includeBaseline) => stagesList.map((s, idx) => {
        const basePlan = idx < stageSpecs.length ? baselinePlans?.[idx] : finalPlan;
        const extraSeeds = [...(s.rv_cost || []).map(([n]) => n), ...(ercSeedsByStage?.[idx] || [])];
        if (idx === stageSpecs.length) {
            const lastBase = baselinePlans?.[stageSpecs.length - 1];
            for (const step of lastBase?.coin_items || []) {
                if (step.status === 'producing' && ['Woodworking Bench', 'Chimney Kiln', 'Woodland', 'Mine'].includes(step.facility)) {
                    extraSeeds.push(step.item_name);
                }
            }
            for (const baseItem of finalWorkshopRecipes.keys()) {
                extraSeeds.push(baseItem);
            }
        }
        const pruned = selectPrunedRecipes(idx, basePlan, extraCount, extraSeeds, maxWorkersPerRecipe, includeBaseline);
        return {
            ...s,
            input: {
                ...s.input,
                ...(cleanBase.always_running ? { always_running_recipes: [] } : {}),
                ...(pruned?.recipes ? { include_recipes: pruned.recipes } : {}),
                ...(pruned?.variants ? { include_variants: pruned.variants } : {}),
            },
        };
    });
    const computeP2StagePrune = (stagesList) => buildJointTrialStages(stagesList, 0, 0, true).map(s => ({
        recipes: s.input.include_recipes || [],
        variants: s.input.include_variants || [],
    }));
    const solveJointStages = async (stagesList, extraCount = 25, maxNodes = 1024, maxWorkersPerRecipe = 0, includeBaseline = !isRoster, iterBudget = 150000, warmSeed = null, initIncumbent = null) => {
        const trialInput = {
            stages: buildJointTrialStages(stagesList, extraCount, maxWorkersPerRecipe, includeBaseline),
            proc_stage: null,
            initial_stock: stockToPairs(initialStock),
            ...(isRoster && (cleanBase.roster?.members?.length ?? 0) >= 30 ? { prune_dead_inventory: true } : {}),
        };
        if (isRoster) {
            lastP2StagePrune = trialInput.stages.map(s => ({
                recipes: s.input.include_recipes || [],
                variants: s.input.include_variants || [],
            }));
        }
        const exactTrialJson = JSON.stringify(trialInput);
        const usePairRelax = isRoster || (!isRoster && extraCount > 12);
        const trialJson = usePairRelax
            ? JSON.stringify({
                ...trialInput,
                ...(isRoster ? { relax_work_posts: true } : {}),
                stages: trialInput.stages.map(s => ({
                    ...s,
                    input: {
                        ...s.input,
                        relax_pair_coverage: true,
                        ...(!isRoster ? { prune_slower_electric: true } : {}),
                    },
                })),
            })
            : exactTrialJson;
        const prob = JSON.parse(pkg.exact_multi_stage_problem(trialJson));
        if (!prob?.lp) return null;

        const appendLpConstraints = (lpStr, lines) => {
            if (!lines.length) return lpStr;
            const splitIdx = lpStr.indexOf('\nBounds\n');
            if (splitIdx < 0) return lpStr;
            return lpStr.slice(0, splitIdx) + '\n' + lines.join('\n') + lpStr.slice(splitIdx);
        };

        const origLp = prob.lp;
        let unitOnlyProb = prob;
        let rateProb = null;
        if (stagesList.length > stageSpecs.length && finalWorkshopRecipes.size > 0) {
            const procIdx = stageSpecs.length;
            const unitLines = [];
            const rateLines = [];
            const groupByKey = new Map((prob.integer_groups || []).map(g => [g[0], g[1]]));
            let wsIdx = 0;
            for (const [baseItem, { count, minRate }] of finalWorkshopRecipes.entries()) {
                const key = `s${procIdx}:${baseItem}`;
                const terms = groupByKey.get(key);
                if (terms?.length) {
                    const expr = terms.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
                    unitLines.push(` keep_ws_u_${wsIdx}: ${expr} >= ${count}`);
                }
                if (!isRoster) {
                    const rateVars = (prob.recipe_options || [])
                        .filter(opt => opt[1] === key)
                        .map(opt => opt[0]);
                    if (rateVars.length) {
                        const expr = rateVars.map(v => `+ 1 x${v}`).join(' ');
                        rateLines.push(` keep_ws_r_${wsIdx}: ${expr} >= ${minRate}`);
                    }
                }
                wsIdx++;
            }
            if (unitLines.length) {
                unitOnlyProb = { ...prob, lp: appendLpConstraints(prob.lp, unitLines) };
            }
            prob.lp = unitOnlyProb.lp;
            if (!isRoster && rateLines.length) {
                rateProb = { ...prob, lp: appendLpConstraints(unitOnlyProb.lp, rateLines) };
            }
        }

        let curVals;
        let bestObj;
        let bestUpper = Infinity;
        let bestProven = false;
        let hasExactIncumbent = true;

        if (warmSeed?.keys?.length && warmSeed?.values?.length && prob.variable_keys?.length === prob.variables) {
            const prevByKey = new Map();
            for (let i = 0; i < warmSeed.keys.length; i++) {
                const k = warmSeed.keys[i];
                if (k && !k.includes(':extra#')) prevByKey.set(k, warmSeed.values[i] ?? 0);
            }
            curVals = prob.variable_keys.map(k => (k && prevByKey.has(k) ? prevByKey.get(k) : 0));
            bestObj = warmSeed.objective;
            hasExactIncumbent = false;
        } else {
            const alignedIncumbent = (() => {
                if (!initIncumbent?.keys?.length || !initIncumbent?.values?.length || prob.variable_keys?.length !== prob.variables) return undefined;
                const byKey = new Map();
                for (let i = 0; i < initIncumbent.keys.length; i++) {
                    const k = initIncumbent.keys[i];
                    if (k) byKey.set(k, initIncumbent.values[i] ?? 0);
                }
                return prob.variable_keys.map(k => (k && byKey.has(k) ? byKey.get(k) : 0));
            })();
            const runMip = async (targetProb) => {
                if (isRoster) {
                    return solveLp(highs, targetProb, {
                        mip_rel_gap: hasProcStage ? 0.01 : 0.005,
                        mip_max_nodes: hasProcStage ? Math.min(maxNodes, 64) : maxNodes,
                        mip_heuristic_effort: hasProcStage ? 0.15 : 0.4,
                        mipIterations: Math.max(iterBudget, 600000),
                    });
                }
                if (extraCount > 0) {
                    const tol = extraCount > 12 ? 1e-7 : 1e-9;
                    const mipOpts = {
                        mip_rel_gap: 0.0001,
                        mip_max_nodes: maxNodes,
                        mip_heuristic_effort: 0.15,
                        mip_pscost_minreliable: 2,
                        mip_detect_symmetry: false,
                        mip_heuristic_run_feasibility_jump: false,
                        mipIterations: 400000,
                        primal_feasibility_tolerance: tol,
                    };
                    let ercDualPromise = null;
                    if (evaluateCounts && maxNodes >= 512 && targetProb?.lp) {
                        try {
                            ercDualPromise = evaluateCounts({ ...targetProb, production_only: true }, {
                                input: cleanBase,
                                maxNodes: 512,
                                multiStageTight: true,
                                allowContinuousWorkshops: true,
                                mipRelGap: 1e-5,
                                mipPscostMinReliable: 2,
                            });
                        } catch (_) { /* ignore */ }
                    }
                    let rateSolPromise = null;
                    if (solveJointMip && rateProb && targetProb === prob && maxNodes >= 512 && stagesList.length >= 4) {
                        try {
                            rateSolPromise = solveJointMip(rateProb, mipOpts, alignedIncumbent);
                        } catch (_) { /* ignore */ }
                    }
                    let mipSol = solveLp(highs, targetProb, mipOpts, alignedIncumbent);
                    if (rateSolPromise) {
                        try {
                            const rateSol = await rateSolPromise;
                            if (rateSol && (!mipSol || rateSol.objective > mipSol.objective + 1e-4)) {
                                const validUb = Number.isFinite(mipSol?.upper) ? mipSol.upper : rateSol.upper;
                                const validProven = Boolean(mipSol?.proven || (Number.isFinite(validUb) && validUb > 1 && (validUb - rateSol.objective) / validUb <= 0.001));
                                mipSol = { ...rateSol, upper: validUb, proven: validProven };
                            }
                        } catch (_) { /* ignore */ }
                    }
                    if (ercDualPromise) {
                        try {
                            const ercDual = await ercDualPromise;
                            if (mipSol && Number.isFinite(ercDual?.upper) && ercDual.upper < mipSol.upper) {
                                const tightUb = Math.max(mipSol.objective, ercDual.upper);
                                const tightProven = mipSol.proven || (tightUb > 1 && (tightUb - mipSol.objective) / tightUb <= 0.001);
                                return { ...mipSol, upper: tightUb, proven: tightProven };
                            }
                        } catch (_) { /* ignore */ }
                    }
                    return mipSol;
                }
                return solveLp(highs, targetProb, {
                    mip_rel_gap: 0.0008,
                    mip_max_nodes: maxNodes,
                    mip_heuristic_effort: 0.15,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: false,
                    incumbentIterations: maxNodes * 200,
                    primal_feasibility_tolerance: 1e-9,
                }, alignedIncumbent);
            };
            let sol = await runMip(prob);
            if (!sol && prob.lp !== origLp) {
                prob.lp = origLp;
                sol = await runMip(prob);
            }
            if (!sol) return null;

            curVals = sol.values;
            bestObj = sol.objective;
            bestUpper = sol.upper;
            bestProven = sol.proven;
        }

        const p2GapOuter = Number.isFinite(bestUpper) && bestUpper > 1 ? (bestUpper - bestObj) / bestUpper : 0;
        if (isRoster && (!hasProcStage || p2GapOuter > 0.02) && prob.stage_var_ranges?.length >= 3) {
            const intSet = new Set(Array.from((prob.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
            const lpParts = prob.lp.split('\nBounds\n');
            const genSplit = (lpParts[1] || '').split('\nGeneral\n');
            const boundLines = genSplit[0].split('\n');
            const lpTail = genSplit.length > 1 ? '\nGeneral\n' + genSplit.slice(1).join('\nGeneral\n') : '';
            const boundLineIdx = new Map();
            for (let i = 0; i < boundLines.length; i++) {
                const m = boundLines[i].match(/\bx(\d+)\b/);
                if (m) boundLineIdx.set(Number(m[1]), i);
            }
            const M = prob.stage_var_ranges.length;

            const fixStagesLp = (freeSet) => {
                const lines = boundLines.slice();
                for (let k = 0; k < M; k++) {
                    if (freeSet.has(k)) continue;
                    const [lo, hi] = prob.stage_var_ranges[k];
                    for (let v = lo; v < hi; v++) {
                        if (!intSet.has(v)) continue;
                        const vKey = prob.variable_keys?.[v];
                        if (vKey && (vKey.includes(':extra#') || vKey.endsWith(':extra'))) continue;
                        const idx = boundLineIdx.get(v);
                        if (idx != null) {
                            const val = Math.round(curVals[v]);
                            lines[idx] = ` ${val} <= x${v} <= ${val}`;
                        }
                    }
                }
                return { ...prob, lp: lpParts[0] + '\nBounds\n' + lines.join('\n') + lpTail };
            };

            const twoWindows = [];
            for (let k = 0; k + 1 < M; k++) twoWindows.push([k, k + 1]);

            const p2Gap = Number.isFinite(bestUpper) && bestUpper > 1 ? (bestUpper - bestObj) / bestUpper : 0;
            const maxLnsRounds = (!hasProcStage && p2Gap > 0.02) ? 2 : 1;
            const lnsIncIters = p2Gap > 0.02 ? 100000 : 40000;
            const lnsMipIters = p2Gap > 0.02 ? 160000 : 60000;
            for (let round = 0; round < maxLnsRounds; round++) {
                const roundStartObj = bestObj;
                let improved = false;
                for (const win of twoWindows) {
                    const subProb = fixStagesLp(new Set(win));
                    const r = solveWithIncumbent(
                        highs,
                        subProb,
                        planSearchOptions({ mip_rel_gap: 0.001, mip_max_nodes: 512, incumbentIterations: lnsIncIters, mipIterations: lnsMipIters }),
                        hasExactIncumbent ? curVals : null,
                        true,
                    );
                    if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                        if (r.ObjectiveValue > bestObj + 1e-4) {
                            bestObj = r.ObjectiveValue;
                            curVals = columnValues(prob, r);
                            hasExactIncumbent = true;
                            improved = true;
                        } else if (!hasExactIncumbent && r.ObjectiveValue >= bestObj - 1e-3) {
                            curVals = columnValues(prob, r);
                            hasExactIncumbent = true;
                        }
                    }
                }
                const lastRoundGain = (bestObj - roundStartObj) / Math.max(1, Math.abs(bestObj));
                if (!improved || lastRoundGain < (hasProcStage ? 0.0005 : 0.001)) break;
            }

            if (!hasProcStage) {
                const pol = solveWithIncumbent(
                    highs,
                    prob,
                    planSearchOptions({ mip_rel_gap: 0.002, mip_max_nodes: 1024, incumbentIterations: 60000, mipIterations: 100000 }),
                    hasExactIncumbent ? curVals : null,
                    true,
                );
                if (pol.Columns && Number.isFinite(pol.ObjectiveValue)) {
                    if (pol.ObjectiveValue > bestObj + 1e-4) {
                        bestObj = pol.ObjectiveValue;
                        curVals = columnValues(prob, pol);
                        hasExactIncumbent = true;
                    } else if (!hasExactIncumbent && pol.ObjectiveValue >= bestObj - 1e-3) {
                        curVals = columnValues(prob, pol);
                        hasExactIncumbent = true;
                    }
                }
                if (Number.isFinite(pol.UpperBound)) {
                    bestUpper = Number.isFinite(bestUpper) ? Math.min(bestUpper, pol.UpperBound) : pol.UpperBound;
                }
                if (pol.Status === 'Optimal') bestProven = true;
            }
        }

        if (!hasExactIncumbent) return null;

        const tryDecode = (vals, obj, ub, proven) => {
            if (isRoster || (!isRoster && extraCount > 12)) {
                const repaired = repairExactUnits(exactTrialJson, prob, vals, ub, stagesList.length, !isRoster, obj);
                if (repaired && (isRoster || repaired.objective_coins >= obj * 86400 * 0.999)) return repaired;
                if (usePairRelax) return null;
            }
            const d = JSON.parse(pkg.exact_multi_stage_plans(exactTrialJson, JSON.stringify({
                values: vals,
                proven,
                bound: Number.isFinite(ub) ? ub : obj,
            })));
            if (d?.success && d.stages?.length === stagesList.length) {
                if (prob.variable_keys?.length === prob.variables) {
                    d._warm = { keys: prob.variable_keys, values: vals, objective: obj };
                }
                return d;
            }
            return null;
        };

        let dec = tryDecode(curVals, bestObj, bestUpper, bestProven);
        if (!dec) {
            try {
                const polLp = polishFixedIntLp(prob.lp, curVals);
                if (polLp) dec = tryDecode(polLp.values, polLp.objective + tiebreakOf(prob, polLp.values), bestUpper, bestProven);
            } catch (_) { /* ignore */ }
        }
        if (!dec && prob.lp !== origLp) {
            const origProb = { ...prob, lp: origLp };
            const origSol = isRoster
                ? solveLp(highs, origProb, {
                    mip_rel_gap: hasProcStage ? 0.01 : 0.005,
                    mip_max_nodes: hasProcStage ? Math.min(maxNodes, 64) : maxNodes,
                    mip_heuristic_effort: hasProcStage ? 0.15 : 0.4,
                    mipIterations: Math.max(iterBudget, 600000),
                    primal_feasibility_tolerance: 1e-9,
                })
                : solveLp(highs, origProb, {
                    mip_rel_gap: 0.0008,
                    mip_max_nodes: maxNodes,
                    ...(extraCount > 0 ? { mip_heuristic_effort: 0.4, mipIterations: 400000 } : { incumbentIterations: maxNodes * 200 }),
                    primal_feasibility_tolerance: 1e-9,
                });
            if (origSol) {
                dec = tryDecode(origSol.values, origSol.objective, origSol.upper, origSol.proven);
            }
        }
        if (!dec && !isRoster && extraCount > 12 && usePairRelax) {
            try {
                const exactProb = JSON.parse(pkg.exact_multi_stage_problem(exactTrialJson));
                if (exactProb?.lp) {
                    const exactSol = solveLp(highs, exactProb, {
                        mip_rel_gap: 0.0008,
                        mip_max_nodes: maxNodes,
                        mip_heuristic_effort: 0.4,
                        mipIterations: 400000,
                        primal_feasibility_tolerance: 1e-9,
                    });
                    if (exactSol) {
                        const d = JSON.parse(pkg.exact_multi_stage_plans(exactTrialJson, JSON.stringify({
                            values: exactSol.values,
                            proven: exactSol.proven,
                            bound: Number.isFinite(exactSol.upper) ? exactSol.upper : exactSol.objective,
                        })));
                        if (d?.success && d.stages?.length === stagesList.length) {
                            if (exactProb.variable_keys?.length === exactProb.variables) {
                                d._warm = { keys: exactProb.variable_keys, values: exactSol.values, objective: exactSol.objective };
                            }
                            dec = d;
                        }
                    }
                }
            } catch (_) { /* ignore */ }
        }
        return dec;
    };

    let rosterLagUb = null;
    let fullJointProb = null;
    let fullExactTrialJson = null;
    let ercJointHitNodeLimit = false;
    let ercFastPromise = null;
    let ercBgPromise = null;
    let ercBgDone = false;
    let ercBgResult = null;
    let ercPrimalPromise = null;
    let ercPrimalDone = false;
    let ercPrimalResult = null;
    let ercInfraOpts = null;
    const rushDaysTotalForPath = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
    const rosterMembersList = cleanBase.roster?.members;
    const hasSuggestedReserves = Boolean(Array.isArray(rosterMembersList) && rosterMembersList.some(m => m?.suggested));
    const useParallelInfraErc = Boolean(
        isRoster && hasProcStage && jointStages.length >= 3 && evaluateCounts
        && (rosterMembersList?.length ?? 0) >= 30 && rushDaysTotalForPath > 60,
    );
    if (isRoster) {
        const buildFullJointProb = () => {
            const fullExactObj = {
                stages: jointStages.map(s => ({
                    ...s,
                    input: {
                        ...s.input,
                        ...(cleanBase.always_running ? { always_running_recipes: [] } : {}),
                    },
                })),
                proc_stage: null,
                initial_stock: stockToPairs(initialStock),
            };
            fullExactTrialJson = JSON.stringify(fullExactObj);
            const fullTrialJson = JSON.stringify({
                ...fullExactObj,
                relax_work_posts: true,
                ...(useParallelInfraErc ? { prune_dead_inventory: true } : {}),
                stages: fullExactObj.stages.map(s => ({
                    ...s,
                    input: {
                        ...s.input,
                        relax_pair_coverage: true,
                        ...(useParallelInfraErc ? { relax_env_coverage: true } : {}),
                        ...(!isRoster ? { prune_slower_electric: true } : {}),
                    },
                })),
            });
            fullJointProb = JSON.parse(pkg.exact_multi_stage_problem(fullTrialJson));
        };
        const buildAndRunErcJoint = async () => {
            buildFullJointProb();
            const rushDaysTotal = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
            const skipLastOnly = hasProcStage && rushDaysTotal > LONG_HORIZON_DAYS;
            if (useParallelInfraErc) {
                ercInfraOpts = {
                    input: cleanBase,
                    maxNodes: 128,
                    multiStageTight: true,
                    includeInfra: true,
                    lastStageOnly: false,
                    lastStagesCount: jointStages.length,
                    mipHeuristicEffort: 0.02,
                    mipRelGap: 0.004,
                    mipPscostMinReliable: 2,
                    mipHeuristicRunFeasibilityJump: false,
                    mipIterations: 120000,
                    allowContinuousWorkshops: true,
                };
                return { ercJoint: null, skipLastOnly };
            }
            const ercBaseOpts = {
                input: cleanBase,
                maxNodes: 256,
                multiStageTight: true,
                lastStageOnly: false,
                lastStagesCount: skipLastOnly ? 2 : jointStages.length,
                mipHeuristicEffort: skipLastOnly ? 0 : 0.4,
                mipRelGap: jointStages.length === 2 ? 5e-4 : 1e-5,
                mipHeuristicRunFeasibilityJump: false,
                mipPscostMinReliable: 2,
                mipDetectSymmetry: false,
                randomSeed: 1,
                mipMaxStartNodes: 25,
                allowContinuousWorkshops: true,
                evalPoolBounds,
            };
            let ercJoint = fullJointProb?.lp
                ? await economicRecipeCountsAsync(highs, { ...fullJointProb, production_only: true }, ercBaseOpts)
                : null;
            if (fullJointProb?.lp && !ercJoint?.size) {
                const ercRetry = await economicRecipeCountsAsync(highs, { ...fullJointProb, production_only: true }, {
                    ...ercBaseOpts,
                    evalPoolBounds: null,
                    lastStagesCount: jointStages.length,
                    mipHeuristicEffort: 0.4,
                    mipHeuristicRunFeasibilityJump: true,
                    mipMaxStartNodes: 0,
                    randomSeed: 2,
                });
                if (ercRetry) {
                    if (Number.isFinite(ercJoint?.upper) && (!Number.isFinite(ercRetry.upper) || ercJoint.upper < ercRetry.upper)) {
                        ercRetry.upper = ercJoint.upper;
                    }
                    ercJoint = ercRetry;
                }
                if (!ercJoint?.size && jointStages.length > 2) {
                    const ercRetry2 = await economicRecipeCountsAsync(highs, { ...fullJointProb, production_only: true }, {
                        ...ercBaseOpts,
                        lastStagesCount: 2,
                        mipHeuristicEffort: 0.4,
                        mipHeuristicRunFeasibilityJump: true,
                        mipMaxStartNodes: 0,
                        randomSeed: 2,
                    });
                    if (ercRetry2) {
                        if (Number.isFinite(ercJoint?.upper) && (!Number.isFinite(ercRetry2.upper) || ercJoint.upper < ercRetry2.upper)) {
                            ercRetry2.upper = ercJoint.upper;
                        }
                        ercJoint = ercRetry2;
                    }
                }
            }
            return { ercJoint, skipLastOnly };
        };
        try {
            let { ercJoint, skipLastOnly } = await buildAndRunErcJoint();
            if (exactLpProbePromise) {
                const exactRes = await exactLpProbePromise;
                exactLpProbePromise = null;
                if (exactRes) {
                    lpProbeProb = exactRes.prob;
                    lpProbeSol = exactRes.sol;
                    const tProcExact = (lpProbeSol?.Status === 'Optimal' && lpProbeProb?.proc_days_var != null)
                        ? lpColPrimal(lpProbeProb.proc_days_var)
                        : 0;
                    if (Math.abs(tProcExact - tProcFast) > 1e-3) {
                        tProc = tProcExact;
                        lpTProc = tProcExact;
                        if (hasProcStage) {
                            if (tProcExact > 1e-2) {
                                jointStages[jointStages.length - 1].duration_days = tProcExact;
                            } else {
                                hasProcStage = false;
                                jointStages.pop();
                            }
                        } else if (includeProcessing && tProcExact > 1e-2) {
                            hasProcStage = true;
                            jointStages.push({
                                input: {
                                    ...finalInput,
                                    always_running: cleanBase.always_running,
                                    compact_dispatch: true,
                                    level_up: null,
                                    level_up_preview: null,
                                },
                                floors: finalFloors,
                                duration_days: tProcExact,
                                rv_cost: [],
                                rv_and_upgrade_coins: 0,
                            });
                        }
                        procPenalty = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;
                        ({ ercJoint, skipLastOnly } = await buildAndRunErcJoint());
                    }
                    zLpCoins = lpProbeSol?.Status === 'Optimal'
                        ? (lpProbeSol.ObjectiveValue + (lpTProc > 1e-2 ? lpTProc * (procTargetRate - finalCoinsPerSec) : 0)) * 86400
                        : Infinity;
                }
            }
            if (useParallelInfraErc && fullJointProb?.lp && ercInfraOpts) {
                if (evaluateCounts) {
                    const ercFastOpts = {
                        ...ercInfraOpts,
                        speedSplit: false,
                        includeInfra: true,
                        includePower: false,
                        maxNodes: 12,
                        mipHeuristicEffort: 0.05,
                        mipRelGap: 0.01,
                        mipIterations: 45000,
                    };
                    const ercProbSnap = { ...fullJointProb, production_only: true };
                    ercFastPromise = evaluateCounts(ercProbSnap, ercFastOpts)
                        .catch(() => null);
                    ercBgDone = false;
                    ercBgResult = null;
                    const ercInfraSnap = {
                        ...ercInfraOpts,
                        speedSplit: true,
                        includeInfra: true,
                        includePower: false,
                        maxNodes: jointStages.length >= 5 ? 256 : 384,
                        mipHeuristicEffort: 0,
                        mipRelGap: 0.0005,
                        mipIterations: 150000,
                    };
                    const ercNoInfraSnap = {
                        ...ercInfraOpts,
                        speedSplit: true,
                        includeInfra: false,
                        includePower: true,
                        maxNodes: 512,
                        mipHeuristicEffort: 0,
                        mipRelGap: 0.0005,
                        mipIterations: 180000,
                    };
                    const ercPrimalPowerSnap = {
                        ...ercInfraOpts,
                        speedSplit: false,
                        includeInfra: false,
                        includePower: true,
                        maxNodes: 128,
                        mipHeuristicEffort: 0.15,
                        mipRelGap: 0.0005,
                        mipIterations: 60000,
                    };
                    const pInfra = evaluateCounts(ercProbSnap, ercInfraSnap).catch(() => null);
                    const pNoInfra = evaluateCounts(ercProbSnap, ercNoInfraSnap).catch(() => null);
                    ercPrimalDone = false;
                    ercPrimalResult = null;
                    ercPrimalPromise = (jointStages.length >= 5
                        ? evaluateCounts(ercProbSnap, ercPrimalPowerSnap).catch(() => null)
                        : ercFastPromise.then(() =>
                            evaluateCounts(ercProbSnap, ercPrimalPowerSnap).catch(() => null)
                        )
                    ).then(r => {
                        ercPrimalDone = true;
                        ercPrimalResult = r;
                        return r;
                    });
                    ercBgPromise = Promise.all([pInfra, pNoInfra]).then(([r1, r2]) => {
                        const u1 = Number.isFinite(r1?.upper) ? r1.upper : Infinity;
                        const u2 = Number.isFinite(r2?.upper) ? r2.upper : Infinity;
                        let best = u2 < u1 ? r2 : r1;
                        if (!best) best = r1 || r2 || null;
                        if (best && Number.isFinite(Math.min(u1, u2))) best.upper = Math.min(u1, u2);
                        if (best) best.candidates = [r1, r2].filter(r => r?.size > 0 && Number.isFinite(r.objective));
                        ercBgDone = true;
                        ercBgResult = best;
                        return best;
                    });
                } else {
                    ercJoint = await economicRecipeCountsAsync(
                        highs,
                        { ...fullJointProb, production_only: true },
                        { ...ercInfraOpts, evalPoolBounds },
                    );
                }
            }
            const ercInternalGap = (Number.isFinite(ercJoint?.upper) && Number.isFinite(ercJoint?.objective) && ercJoint.upper > 1)
                ? (ercJoint.upper - ercJoint.objective) / ercJoint.upper
                : 1;
            ercJointHitNodeLimit = Boolean(skipLastOnly && ercJoint && !ercJoint.proven && ercInternalGap >= 0.002);
            if (ercJoint?.size) {
                ercCountsMap = new Map(ercJoint);
                ercSeedsByStage = Array.from({ length: jointStages.length }, () => []);
                for (const [name, cnt] of ercJoint) {
                    if (!(cnt > 0)) continue;
                    const m = /^s(\d+):(.+)$/.exec(name);
                    if (m && ercSeedsByStage[Number(m[1])]) {
                        ercSeedsByStage[Number(m[1])].push(m[2]);
                    }
                }
            }
            if (Number.isFinite(ercJoint?.upper)) {
                const ercUbCoins = ercJoint.upper * 86400 - (hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0);
                rosterLagUb = Math.min(zLpCoins, ercUbCoins);
            }
        } catch (_) { /* fall back to computeRosterLagUb */ }
    }

    const rushDaysTotalForBwd = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
    const useBackwardRelax = Boolean(
        isRoster && hasProcStage && fullJointProb?.lp
        && (fullJointProb.stage_var_ranges?.length >= 3
            || (fullJointProb.stage_var_ranges?.length === 2 && ercCountsMap?.size > 0)),
    );
    if (useBackwardRelax) {
        lastP2StagePrune = computeP2StagePrune(jointStages);
    }
    let decoded = useBackwardRelax
        ? null
        : isRoster
            ? await solveJointStages(jointStages, 0, 1024, 0, true, 250000)
            : await solveJointStages(jointStages, 0, 64, 0, true);
    const checkGapOpen = (dec) => {
        if (!dec) return true;
        const realized = dec.objective_coins - procPenalty;
        const ub = dec.upper_bound_coins - procPenalty;
        if (ub > 1 && (ub - realized) / ub >= 0.001) return true;
        if (Number.isFinite(zLpCoins) && zLpCoins > 1 && (zLpCoins - realized) / zLpCoins >= 0.005) return true;
        return false;
    };
    if (!isRoster && checkGapOpen(decoded)) {
        const dec3 = await solveJointStages(jointStages, 24, 2048, 0, true, 250000, null, decoded?._warm || null);
        if (dec3 && (!decoded
            || dec3.objective_coins > decoded.objective_coins + 1e-3
            || (Math.abs(dec3.objective_coins - decoded.objective_coins) <= 1e-3 && dec3.upper_bound_coins < decoded.upper_bound_coins))) {
            decoded = dec3;
        }
    }
    if (!useBackwardRelax && isRoster && hasProcStage && jointStages[jointStages.length - 1].rv_cost?.length > 0) {
        const baselineRushCoins = (baselinePlans || []).reduce((s, p, i) => s + (p?.rate_per_second || 0) * 86400 * stageSpecs[i].days, 0);
        if (!decoded || (decoded.objective_coins - procPenalty) < baselineRushCoins) {
            const prevCost = jointStages[jointStages.length - 1].rv_cost;
            jointStages[jointStages.length - 1].rv_cost = [];
            const decNoProcRv = await solveJointStages(jointStages, 0, 1024, 0, false, 150000);
            if (decNoProcRv && (!decoded || decNoProcRv.objective_coins > decoded.objective_coins)) {
                decoded = decNoProcRv;
            } else {
                jointStages[jointStages.length - 1].rv_cost = prevCost;
            }
        }
    }
    if (!useBackwardRelax && !decoded && hasProcStage) {
        jointStages[jointStages.length - 1].rv_cost = [];
        decoded = await solveJointStages(jointStages, isRoster ? 0 : 25, isRoster ? 512 : 1024, isRoster ? 1 : 0, true, 150000);
        if (!decoded) {
            hasProcStage = false;
            tProc = 0;
            jointStages.pop();
            decoded = await solveJointStages(jointStages, isRoster ? 0 : 20, isRoster ? 512 : 1024, isRoster ? 1 : 0, true, 150000);
        }
    }

    const computeRosterLagUb = (decodedRealizedCoins = 0) => {
        let bestLagUb = zLpCoins;
        if (!lpProbeSol || lpProbeSol.Status !== 'Optimal') return bestLagUb;
        const S = stageSpecs.length;
        const coinRowsOk = (lpProbeProb.coin_rows || []).every(
            r => Math.abs(lpRowDual(r)) < 1e-5
        );
        if (!coinRowsOk) return bestLagUb;

        const initEntries = Object.entries(initialStock).filter(([n, q]) => n !== 'coins' && q >= 1);
        const initNames = initEntries.map(([name]) => name);
        const initMap = new Map(initEntries);

        const lambda = Array.from({ length: S }, (_, k) => {
            const m = new Map();
            for (const [name, rowIdx] of lpProbeProb.inventory_rows?.[k] || []) {
                const dual = Math.max(0, -lpRowDual(rowIdx));
                if (dual > 1e-6) m.set(name, dual);
            }
            return m;
        });

        const procRvItems = hasProcStage ? (jointStages[S]?.rv_cost || []) : [];
        const procRvDeduct = procRvItems.reduce((acc, [n, q]) => acc + (lambda[S - 1].get(n) || 0) * q, 0);
        let procUbAdjust = 0;
        if (hasProcStage && lpTProc > 1e-2) {
            let procUb = procTargetRate;
            try {
                const lastPrices = [];
                for (const [name, val] of lambda[S - 1].entries()) {
                    if (val > 1e-6) lastPrices.push([name, val]);
                }
                const procPayload = JSON.stringify({
                    input: {
                        ...finalInput,
                        always_running: cleanBase.always_running,
                        always_running_recipes: cleanBase.always_running ? [] : undefined,
                        relax_min_reasons: true,
                        compact_dispatch: true,
                        level_up: null,
                        level_up_preview: null,
                    },
                    floors: finalFloors,
                    coin_weight: 1.0,
                    item_prices: lastPrices,
                    item_caps: [],
                    importable_items: (lpProbeProb.inventory_rows?.[S - 1] || []).map(([n]) => n),
                    min_net_rates: [],
                });
                const procProb = JSON.parse(pkg.exact_priced_stage_problem(procPayload));
                const ercProc = procProb?.lp
                    ? economicRecipeCounts(highs, { ...procProb, production_only: true }, { input: finalInput })
                    : null;
                const solProc = procProb?.lp
                    ? solveLp(highs, procProb, {
                        mip_rel_gap: 0.001,
                        mip_max_nodes: 256,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                    })
                    : null;
                const solProcUb = Number.isFinite(solProc?.upper) ? solProc.upper : solProc?.objective;
                if (Number.isFinite(ercProc?.upper)) {
                    procUb = Math.min(procUb, ercProc.upper);
                }
                if (Number.isFinite(solProcUb)) {
                    procUb = Math.min(procUb, solProcUb);
                }
            } catch (_) { /* keep procTargetRate */ }
            procUbAdjust = lpTProc * Math.max(0, procUb - finalCoinsPerSec) * 86400 - procRvDeduct;
        }

        for (let it = 0; it < 3; it++) {
            const initBonus = initEntries.reduce((acc, [n, q]) => acc + (lambda[0].get(n) || 0) * q, 0);
            let lagUb = procUbAdjust + initBonus;
            let lagOk = true;
            const stageRates = [];

            for (let k = 0; k < S; k++) {
                const spec = stageSpecs[k];
                const priceMap = lambda[k];
                const prices = [];
                for (const [name, val] of priceMap.entries()) {
                    if (val > 1e-6) prices.push([name, val]);
                }
                const imp = k > 0
                    ? (lpProbeProb.inventory_rows?.[k - 1] || []).map(([name]) => name)
                    : initNames;
                const minNet = k === 0 && spec.days > 1e-6
                    ? initEntries.map(([name, q]) => [name, -q / (spec.days * 86400)])
                    : [];
                const payload = JSON.stringify({
                    input: {
                        ...(jointStages[k]?.input || spec.stageInput),
                        always_running: cleanBase.always_running,
                        always_running_recipes: cleanBase.always_running ? [] : undefined,
                        relax_min_reasons: true,
                        compact_dispatch: true,
                        level_up: null,
                        level_up_preview: null,
                    },
                    floors: spec.floors,
                    coin_weight: 1.0,
                    item_prices: prices,
                    item_caps: [],
                    importable_items: imp,
                    min_net_rates: minNet,
                });
                const prob = JSON.parse(pkg.exact_priced_stage_problem(payload));
                const erc = prob?.lp
                    ? economicRecipeCounts(highs, { ...prob, production_only: true }, { input: spec.stageInput })
                    : null;
                const sol = prob?.lp && (it < 2 || !Number.isFinite(erc?.upper))
                    ? solveLp(highs, prob, {
                        mip_rel_gap: 0.001,
                        mip_max_nodes: it === 0 ? 256 : 128,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                    })
                    : null;
                const solUb = Number.isFinite(sol?.upper) ? sol.upper : sol?.objective;
                const ub = Number.isFinite(erc?.upper)
                    ? (Number.isFinite(solUb) ? Math.min(solUb, erc.upper) : erc.upper)
                    : solUb;
                if (!Number.isFinite(ub)) {
                    lagOk = false;
                    break;
                }
                const rvDeduct = spec.rvCostItems.reduce((acc, [n, q]) => acc + (priceMap.get(n) || 0) * q, 0);
                lagUb += spec.days * 86400 * ub - rvDeduct;

                if (it < 2 && sol?.values) {
                    const dec = JSON.parse(pkg.exact_priced_stage_plan(payload, JSON.stringify({
                        values: sol.values,
                        proven: sol.proven,
                        bound: ub,
                    })));
                    stageRates.push(new Map(dec?.net_rates || []));
                } else {
                    stageRates.push(null);
                }
            }

            if (!lagOk || !Number.isFinite(lagUb) || lagUb <= 0) break;
            if (lagUb < bestLagUb) bestLagUb = lagUb;
            if ((it === 0 && lagUb >= zLpCoins * 0.999) || it === 2 || stageRates.some(r => !r)) break;

            const gList = [];
            let sumSqG = 0;
            const cumStock = new Map(initMap);
            for (let k = 0; k < S; k++) {
                const spec = stageSpecs[k];
                const rateMap = stageRates[k];
                for (const [name, rate] of rateMap.entries()) {
                    cumStock.set(name, (cumStock.get(name) || 0) + spec.days * 86400 * rate);
                }
                for (const [name, q] of spec.rvCostItems) {
                    cumStock.set(name, (cumStock.get(name) || 0) - q);
                }
                const gk = new Map();
                for (const [name] of lpProbeProb.inventory_rows?.[k] || []) {
                    const gVal = cumStock.get(name) || 0;
                    gk.set(name, gVal);
                    if (k < S - 1) sumSqG += gVal * gVal;
                }
                gList.push(gk);
            }
            if (sumSqG < 1e-6) break;

            const step = (0.3 / (it + 1)) * Math.max(1e6, lagUb - decodedRealizedCoins) / Math.max(1, sumSqG);
            for (let k = 0; k < S - 1; k++) {
                for (const [name] of lpProbeProb.inventory_rows?.[k] || []) {
                    const cur = lambda[k].get(name) || 0;
                    const gVal = gList[k].get(name) || 0;
                    lambda[k].set(name, Math.max(0, cur - step * gVal));
                }
            }
            for (let k = S - 2; k >= 0; k--) {
                for (const [name] of lpProbeProb.inventory_rows?.[k] || []) {
                    const nextVal = lambda[k + 1].get(name) || 0;
                    if ((lambda[k].get(name) || 0) < nextVal) {
                        lambda[k].set(name, nextVal);
                    }
                }
            }
        }
        return bestLagUb;
    };

    if (isRoster && rosterLagUb == null && !ercBgPromise && lpProbeSol?.Status === 'Optimal') {
        try {
            rosterLagUb = computeRosterLagUb(decoded ? decoded.objective_coins - procPenalty : 0);
        } catch (_) { /* ignore */ }
    }

    if (isRoster && fullJointProb?.lp && fullJointProb.stage_var_ranges?.length >= 2 && (useBackwardRelax || decoded?._warm?.keys?.length)) {
        const penalty = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;
        const curRealized = decoded ? (decoded.objective_coins - penalty) : 0;
        let curUb = rosterLagUb != null ? Math.max(curRealized, rosterLagUb) : (decoded ? (decoded.upper_bound_coins - penalty) : Infinity);
        const curGap = !decoded ? 1 : (curUb > 1 ? Math.max(0, (curUb - curRealized) / curUb) : 0);
        if (curGap > 0.01) {
            const warmByKey = new Map();
            if (decoded?._warm?.keys?.length) {
                for (let i = 0; i < decoded._warm.keys.length; i++) {
                    const k = decoded._warm.keys[i];
                    if (k) warmByKey.set(k, decoded._warm.values[i] ?? 0);
                }
            }
            let fullVals = (fullJointProb.variable_keys || []).map(k => (k && warmByKey.has(k) ? warmByKey.get(k) : 0));
            let fullBestObj = decoded ? (decoded.objective_coins / 86400) : 0;
            let hasFullIncumbent = false;

            const fullIntSet = new Set(Array.from((fullJointProb.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
            const fullLpParts = fullJointProb.lp.split('\nBounds\n');
            const fullGenSplit = (fullLpParts[1] || '').split('\nGeneral\n');
            const fullBoundLines = fullGenSplit[0].split('\n');
            const fullLpTail = fullGenSplit.length > 1 ? '\nGeneral\n' + fullGenSplit.slice(1).join('\nGeneral\n') : '';
            const fullBoundLineIdx = new Map();
            for (let i = 0; i < fullBoundLines.length; i++) {
                const m = fullBoundLines[i].match(/\bx(\d+)\b/);
                if (m) fullBoundLineIdx.set(Number(m[1]), i);
            }
            const fullM = fullJointProb.stage_var_ranges.length;
            const fixFullUnits = (freeStage, relaxSet = null) => {
                const freeSet = freeStage instanceof Set ? freeStage : new Set([freeStage]);
                const lines = fullBoundLines.slice();
                const relaxedVars = new Set();
                for (let k = 0; k < fullM; k++) {
                    if (freeSet.has(k)) continue;
                    const [lo, hi] = fullJointProb.stage_var_ranges[k];
                    if (relaxSet?.has(k)) {
                        for (let v = lo; v < hi; v++) {
                            if (fullIntSet.has(v)) relaxedVars.add(v);
                        }
                        continue;
                    }
                    for (let v = lo; v < hi; v++) {
                        if (!fullIntSet.has(v)) continue;
                        const vKey = fullJointProb.variable_keys?.[v];
                        if (hasFullIncumbent) {
                            if (vKey && (vKey.includes(':extra#') || vKey.endsWith(':extra'))) continue;
                        } else if (!vKey || !vKey.includes(':units:')) {
                            continue;
                        }
                        const idx = fullBoundLineIdx.get(v);
                        if (idx != null) {
                            const val = Math.round(fullVals[v]);
                            lines[idx] = ` ${val} <= x${v} <= ${val}`;
                        }
                    }
                }
                let tail = fullLpTail;
                if (relaxedVars.size > 0 && fullLpTail) {
                    const kept = [...fullIntSet].filter(v => !relaxedVars.has(v));
                    tail = kept.length > 0 ? '\nGeneral\n ' + kept.map(v => 'x' + v).join(' ') + '\nEnd\n' : '\nEnd\n';
                }
                return { ...fullJointProb, lp: fullLpParts[0] + '\nBounds\n' + lines.join('\n') + tail };
            };

            const buildPrunedFullSubProb = (freeStage, relaxSet = null, topKOverride = null) => {
                if (!fullExactTrialJson) return null;
                try {
                    const freeSet = freeStage instanceof Set ? freeStage : new Set([freeStage]);
                    const relaxedStages = relaxSet instanceof Set ? relaxSet : new Set();
                    const fullValByKey = new Map();
                    for (let i = 0; i < (fullJointProb.variable_keys?.length || 0); i++) {
                        const k = fullJointProb.variable_keys[i];
                        if (k) fullValByKey.set(k, fullVals[i] ?? 0);
                    }
                    const subObj = JSON.parse(fullExactTrialJson);
                    subObj.relax_work_posts = true;
                    for (let k = 0; k < fullM; k++) {
                        const st = subObj.stages[k];
                        if (!st) continue;
                        st.input = { ...st.input, relax_pair_coverage: true };
                        const isRelaxedFuture = relaxedStages.has(k);
                        if (freeSet.has(k) || isRelaxedFuture) {
                            const isLns = freeSet.size > 1 && !isRelaxedFuture;
                            const topK = topKOverride?.has(k) ? topKOverride.get(k) : (isRelaxedFuture ? 10 : (isLns ? 0 : 18));
                            const recs = new Set(lastP2StagePrune?.[k]?.recipes || []);
                            for (const name of ercSeedsByStage?.[k] || []) recs.add(name.split('#')[0]);
                            const basePlan = k < stageSpecs.length ? baselinePlans?.[k] : finalPlan;
                            for (const step of basePlan?.coin_items || []) {
                                if (!step.status || step.status === 'producing') {
                                    const b = step.item_name?.split('#')[0];
                                    if (b) recs.add(b);
                                }
                            }
                            for (const prod of basePlan?.income_streams || []) {
                                const b = prod.name?.split('#')[0];
                                if (b) recs.add(b);
                            }
                            const [lo, hi] = fullJointProb.stage_var_ranges[k];
                            for (let v = lo; v < hi; v++) {
                                const vk = fullJointProb.variable_keys?.[v];
                                if (!vk || (fullVals[v] ?? 0) <= 1e-8) continue;
                                const mKey = /^s\d+:(?:units|rate):(.+)$/.exec(vk);
                                if (!mKey) continue;
                                const base = mKey[1].replace(/#\d+$/, '').split('__')[0];
                                if (base) recs.add(base);
                            }
                            for (const [n] of st.rv_cost || []) recs.add(n.split('#')[0]);
                            for (const [n] of st.floors || []) recs.add(n.split('#')[0]);
                            for (const n of Object.keys(st.input?.season_crop_minimums || {})) recs.add(n.split('#')[0]);
                            if (k > 0) {
                                for (const [n, vIdx] of lpProbeProb?.inventory_vars?.[k - 1] || []) {
                                    if (lpColPrimal(vIdx) > 1e-6) recs.add(n.split('#')[0]);
                                }
                            }
                            for (const [n, vIdx] of lpProbeProb?.inventory_vars?.[k] || []) {
                                if (lpColPrimal(vIdx) > 1e-6) recs.add(n.split('#')[0]);
                            }
                            const rVars = lpProbeProb?.stage_recipe_vars?.[k] || [];
                            const cands = [];
                            for (const [name, vIdx] of rVars) {
                                const primal = lpColPrimal(vIdx);
                                const base = name.replace(/(__by\d+|__electric\d*|__uncovered)+$/g, '').split('#')[0];
                                if (primal > 1e-9) recs.add(base);
                                else cands.push([base, lpColDual(vIdx)]);
                            }
                            cands.sort((a, b) => b[1] - a[1]);
                            const addedExtra = new Set();
                            for (let i = 0; i < cands.length && addedExtra.size < topK; i++) {
                                const base = cands[i][0];
                                if (!base || recs.has(base) || addedExtra.has(base)) continue;
                                addedExtra.add(base);
                                recs.add(base);
                            }
                            const q = [...recs];
                            while (q.length) {
                                const cur = q.shift();
                                if (cur.startsWith('quick_')) {
                                    const b = cur.slice(6);
                                    if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                }
                                const mats = itemsByName?.get(cur)?.raw_materials;
                                const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                                for (const m of matList) {
                                    const b = m.split('#')[0];
                                    if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                }
                            }
                            if (recs.size > 0) st.input.include_recipes = [...recs];
                            continue;
                        }
                        const recs = new Set(lastP2StagePrune?.[k]?.recipes || []);
                        const vars = new Set(lastP2StagePrune?.[k]?.variants || []);
                        const [lo, hi] = fullJointProb.stage_var_ranges[k];
                        for (let v = lo; v < hi; v++) {
                            const vk = fullJointProb.variable_keys?.[v];
                            if (!vk || (fullVals[v] ?? 0) <= 1e-8) continue;
                            const mKey = /^s\d+:(?:units|rate):(.+)$/.exec(vk);
                            if (!mKey) continue;
                            const raw = mKey[1].replace(/#\d+$/, '');
                            const base = raw.split('__')[0];
                            const cleanVar = raw.replace(/__byowned:/g, '__by');
                            if (base) recs.add(base);
                            if (cleanVar && !cleanVar.includes('__byreserve:')) vars.add(cleanVar);
                        }
                        for (const [n] of st.rv_cost || []) recs.add(n.split('#')[0]);
                        const q = [...recs];
                        while (q.length) {
                            const cur = q.shift();
                            const mats = itemsByName?.get(cur)?.raw_materials;
                            const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                            for (const m of matList) {
                                const b = m.split('#')[0];
                                if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                            }
                        }
                        if (recs.size > 0) st.input.include_recipes = [...recs];
                        if (vars.size > 0) st.input.include_variants = [...vars];
                    }
                    const subProb = JSON.parse(pkg.exact_multi_stage_problem(JSON.stringify(subObj)));
                    if (!subProb?.lp || subProb.variable_keys?.length !== subProb.variables) return null;
                    const subIntSet = new Set(Array.from((subProb.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                    const subParts = subProb.lp.split('\nBounds\n');
                    const subGen = (subParts[1] || '').split('\nGeneral\n');
                    const subBnd = subGen[0].split('\n');
                    const subTail = subGen.length > 1 ? '\nGeneral\n' + subGen.slice(1).join('\nGeneral\n') : '';
                    const subBndIdx = new Map();
                    for (let i = 0; i < subBnd.length; i++) {
                        const m = subBnd[i].match(/\bx(\d+)\b/);
                        if (m) subBndIdx.set(Number(m[1]), i);
                    }
                    for (let k = 0; k < fullM; k++) {
                        if (freeSet.has(k) || relaxedStages.has(k)) continue;
                        const [lo, hi] = subProb.stage_var_ranges[k];
                        for (let v = lo; v < hi; v++) {
                            if (!subIntSet.has(v)) continue;
                            const vKey = subProb.variable_keys[v];
                            if (!vKey || !vKey.includes(':units:')) continue;
                            const idx = subBndIdx.get(v);
                            if (idx != null) {
                                const val = Math.round(fullValByKey.get(vKey) ?? 0);
                                subBnd[idx] = ` ${val} <= x${v} <= ${val}`;
                            }
                        }
                    }
                    let finalTail = subTail;
                    if (relaxedStages.size > 0) {
                        const relaxRanges = [];
                        for (const k of relaxedStages) {
                            if (subProb.stage_var_ranges[k]) relaxRanges.push(subProb.stage_var_ranges[k]);
                        }
                        const keepInts = [...subIntSet].filter(v => !relaxRanges.some(([lo, hi]) => v >= lo && v < hi));
                        finalTail = keepInts.length ? '\nGeneral\n ' + keepInts.map(v => 'x' + v).join(' ') + '\nEnd\n' : '\nEnd\n';
                    }
                    subProb.lp = subParts[0] + '\nBounds\n' + subBnd.join('\n') + finalTail;
                    const warmSub = subProb.variable_keys.map(k => (k && fullValByKey.has(k) ? fullValByKey.get(k) : 0));
                    return { subProb, warmSub };
                } catch (_) { return null; }
            };
            const mapSubToFullVals = (subProb, r) => {
                const subVals = columnValues(subProb, r);
                if (subProb === fullJointProb) return subVals;
                const byKey = new Map();
                for (let i = 0; i < subProb.variable_keys.length; i++) {
                    const k = subProb.variable_keys[i];
                    if (k) byKey.set(k, subVals[i] ?? 0);
                }
                return (fullJointProb.variable_keys || []).map(k => (k && byKey.has(k) ? byKey.get(k) : 0));
            };

            const runFullStage = (freeStage, useIncumbent = false, isSweep2 = false) => {
                const built = buildPrunedFullSubProb(freeStage, null, isSweep2 && typeof freeStage === 'number' ? new Map([[freeStage, 10]]) : null);
                let subProb = built ? built.subProb : fixFullUnits(freeStage);
                const warmVec = built ? built.warmSub : fullVals;
                const opts = !hasFullIncumbent
                    ? {
                        mip_rel_gap: 0.001,
                        mip_max_nodes: built ? 256 : 64,
                        mip_heuristic_effort: 0.3,
                        mipIterations: built ? 120000 : 60000,
                    }
                    : isSweep2
                        ? {
                            mip_rel_gap: 0.001,
                            mip_max_nodes: 128,
                            mip_heuristic_effort: (curUb > 1 && (curUb - (fullBestObj * 86400 - penalty)) / curUb > 0.005) ? 0.15 : 0.0,
                            mip_allow_cut_separation_at_nodes: false,
                            mip_pscost_minreliable: 2,
                            mipIterations: 80000,
                        }
                        : {
                            mip_rel_gap: 0.001,
                            mip_max_nodes: (!useBackwardRelax || freeStage === fullM - 1) ? 512 : 128,
                            mip_heuristic_effort: 0.3,
                            mipIterations: !useBackwardRelax ? 200000 : (freeStage === fullM - 1 ? 150000 : 80000),
                        };
                let r = solveWithIncumbent(highs, subProb, opts, useIncumbent && hasFullIncumbent ? warmVec : null, true);
                if (built && (!r.Columns || !Number.isFinite(r.ObjectiveValue))) {
                    subProb = fixFullUnits(freeStage);
                    r = solveWithIncumbent(highs, subProb, opts, useIncumbent && hasFullIncumbent ? fullVals : null, true);
                }
                let improved = false;
                if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                    if (r.ObjectiveValue > fullBestObj + 1e-4) {
                        fullBestObj = r.ObjectiveValue;
                        fullVals = mapSubToFullVals(subProb, r);
                        hasFullIncumbent = true;
                        improved = true;
                    } else if (!hasFullIncumbent && r.ObjectiveValue >= fullBestObj - 1e-3) {
                        fullVals = mapSubToFullVals(subProb, r);
                        hasFullIncumbent = true;
                        improved = true;
                    }
                }
                return {
                    done: hasFullIncumbent && curUb > 1 && (curUb - (fullBestObj * 86400 - penalty)) / curUb < 0.0015,
                    improved,
                };
            };
            const sweep1Order = [];
            for (let s = fullM >= 2 ? fullM - 2 : fullM - 1; s >= 0; s--) sweep1Order.push(s);
            if (fullM >= 2) sweep1Order.push(fullM - 1);
            let stoppedEarly = false;
            let usedPooledSeed = false;
            let earlySolvedSet = null, earlySolvedGap = Infinity;
            let usedBand0 = false, band0Obj = NaN;
            // Fast high-quality primal + parallel ERC (infrastructure-aware global UB) path
            // for 3+ stage custom rosters: solves the LP+baseline-pruned joint MIP with
            // inactive suggested reserves zeroed (preserving member indices) and sequential
            // 2-stage LNS while ERC(includeInfra) proves a tight global upper bound in parallel.
            if (useParallelInfraErc && fullM >= 3 && fullExactTrialJson && lpProbeProb?.stage_recipe_vars) {
                try {
                    const origMembers = cleanBase.roster?.members;
                    const inactiveSuggested = new Set();
                    if (Array.isArray(origMembers) && origMembers.some(m => m?.suggested)) {
                        const activeMembers = new Set();
                        const markFromKey = (k) => {
                            let m;
                            if ((m = /(?:^|:)owned:(\d+)$/.exec(k))) activeMembers.add(Number(m[1]));
                            if ((m = /__byowned:(\d+)#/.exec(k))) activeMembers.add(Number(m[1]));
                            if ((m = /:post:[^:]+:(\d+)$/.exec(k))) activeMembers.add(Number(m[1]));
                            if ((m = /:route:.*:(\d+)$/.exec(k))) activeMembers.add(Number(m[1]));
                            if ((m = /(?:^|:)active:(\d+)$/.exec(k))) activeMembers.add(Number(m[1]));
                        };
                        for (let v = 0; v < (lpProbeProb.variable_keys?.length || 0); v++) {
                            if (lpColPrimal(v) > 1e-8) markFromKey(lpProbeProb.variable_keys[v] || '');
                        }
                        let allSeedsHaveKeys = true;
                        for (const p of [...(baselinePlans || []), finalPlan]) {
                            if (!p) continue;
                            if (p.comparison_seed?.keys?.length && p.comparison_seed?.values?.length) {
                                for (let i = 0; i < p.comparison_seed.keys.length; i++) {
                                    if ((p.comparison_seed.values[i] ?? 0) > 1e-8) markFromKey(p.comparison_seed.keys[i] || '');
                                }
                            } else {
                                allSeedsHaveKeys = false;
                            }
                        }
                        if (allSeedsHaveKeys && activeMembers.size > 0) {
                            for (let i = 0; i < origMembers.length; i++) {
                                if (origMembers[i]?.suggested && !activeMembers.has(i)) inactiveSuggested.add(i);
                            }
                        }
                    }

                    const zeroInactiveRoster = (inp) => {
                        if (!inactiveSuggested.size || !Array.isArray(inp?.roster?.members)) return inp;
                        return {
                            ...inp,
                            roster: {
                                ...inp.roster,
                                members: inp.roster.members.map((m, idx) => (inactiveSuggested.has(idx) ? { ...m, count: 0 } : m)),
                            },
                        };
                    };

                    const extractStageRecipes = (prob, vals) => {
                        if (!prob?.stage_var_ranges?.length || !vals?.length) return null;
                        return prob.stage_var_ranges.map(([lo, hi]) => {
                            const s = new Set();
                            for (let v = lo; v < hi; v++) {
                                if ((vals[v] ?? 0) <= 1e-8) continue;
                                const vk = prob.variable_keys?.[v];
                                if (!vk) continue;
                                const m = /^s\d+:(?:units|rate):(.+)$/.exec(vk);
                                if (!m) continue;
                                const base = m[1].replace(/#\d+$/, '').split('__')[0];
                                if (base) s.add(base);
                            }
                            return s;
                        });
                    };

                    const mapValsByKey = (srcProb, srcVals, dstProb) => {
                        const byKey = new Map();
                        for (let i = 0; i < (srcProb?.variable_keys?.length || 0); i++) {
                            const k = srcProb.variable_keys[i];
                            if (k) byKey.set(k, srcVals[i] ?? 0);
                        }
                        return (dstProb?.variable_keys || []).map(k => (k && byKey.has(k) ? byKey.get(k) : 0));
                    };

                    const buildPrunedJointProb = (extra = 16, extraStageRecipes = null) => {
                        const stages = buildJointTrialStages(jointStages, extra, 0, true);
                        if (extraStageRecipes?.length) {
                            for (let k = 0; k < stages.length; k++) {
                                const addSet = extraStageRecipes[k];
                                if (!addSet?.size) continue;
                                const recs = new Set(stages[k].input.include_recipes || []);
                                for (const r of addSet) recs.add(r);
                                const q = [...recs];
                                while (q.length && itemsByName) {
                                    const cur = q.shift();
                                    if (cur.startsWith('quick_')) {
                                        const b = cur.slice(6);
                                        if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                    }
                                    const mats = itemsByName.get(cur)?.raw_materials;
                                    const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                                    for (const m of matList) {
                                        const b = m.split('#')[0];
                                        if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                    }
                                }
                                stages[k] = { ...stages[k], input: { ...stages[k].input, include_recipes: [...recs] } };
                            }
                        }
                        const trialInput = {
                            stages,
                            proc_stage: null,
                            initial_stock: stockToPairs(initialStock),
                            prune_dead_inventory: true,
                        };
                        const exactTrialJson = JSON.stringify(trialInput);
                        const relaxedTrialJson = JSON.stringify({
                            ...trialInput,
                            relax_work_posts: true,
                            stages: trialInput.stages.map(s => ({
                                ...s,
                                input: {
                                    ...zeroInactiveRoster(s.input),
                                    relax_pair_coverage: true,
                                    relax_env_coverage: true,
                                },
                            })),
                        });
                        const prob = JSON.parse(pkg.exact_multi_stage_problem(relaxedTrialJson));
                        if (!prob?.lp || prob.variable_keys?.length !== prob.variables) return null;
                        const origLp = prob.lp;
                        if (hasProcStage && finalWorkshopRecipes.size > 0) {
                            const procIdx = stageSpecs.length;
                            const groupByKey = new Map((prob.integer_groups || []).map(g => [g[0], g[1]]));
                            const unitLines = [];
                            let wsIdx = 0;
                            for (const [baseItem, { count }] of finalWorkshopRecipes.entries()) {
                                const terms = groupByKey.get(`s${procIdx}:${baseItem}`);
                                if (terms?.length) {
                                    const expr = terms.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
                                    unitLines.push(` keep_ws_u_${wsIdx}: ${expr} >= ${count}`);
                                    wsIdx++;
                                }
                            }
                            if (unitLines.length) {
                                const splitIdx = prob.lp.indexOf('\nBounds\n');
                                if (splitIdx >= 0) {
                                    prob.lp = prob.lp.slice(0, splitIdx) + '\n' + unitLines.join('\n') + prob.lp.slice(splitIdx);
                                }
                            }
                        }
                        return { prob, origLp, exactTrialJson, stageRecipes: trialInput.stages.map(s => new Set(s.input.include_recipes || [])) };
                    };

                    const runLns = async (prob, curVals, bestObj, maxRounds, ubCoins, nodesCap = 48, iterCap = 35000) => {
                        const intSet = new Set(Array.from((prob.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                        const lpParts = prob.lp.split('\nBounds\n');
                        const genSplit = (lpParts[1] || '').split('\nGeneral\n');
                        const boundLines = genSplit[0].split('\n');
                        const lpTail = genSplit.length > 1 ? '\nGeneral\n' + genSplit.slice(1).join('\nGeneral\n') : '';
                        const boundLineIdx = new Map();
                        for (let i = 0; i < boundLines.length; i++) {
                            const m = boundLines[i].match(/\bx(\d+)\b/);
                            if (m) boundLineIdx.set(Number(m[1]), i);
                        }
                        const M = prob.stage_var_ranges.length;
                        const windows = [];
                        for (let k = M - 2; k >= 0; k--) windows.push([k, k + 1]);
                        const fixStagesLp = (freeSet, vals) => {
                            const lines = boundLines.slice();
                            for (let k = 0; k < M; k++) {
                                if (freeSet.has(k)) continue;
                                const [lo, hi] = prob.stage_var_ranges[k];
                                for (let v = lo; v < hi; v++) {
                                    if (!intSet.has(v)) continue;
                                    const vKey = prob.variable_keys?.[v];
                                    if (vKey && (vKey.includes(':extra#') || vKey.endsWith(':extra'))) continue;
                                    const idx = boundLineIdx.get(v);
                                    if (idx != null) {
                                        const val = Math.round(vals[v] ?? 0);
                                        lines[idx] = ` ${val} <= x${v} <= ${val}`;
                                    }
                                }
                            }
                            return { ...prob, lp: lpParts[0] + '\nBounds\n' + lines.join('\n') + lpTail };
                        };
                        const tryMergeDisjoint = (improvingCands) => {
                            if (improvingCands.length < 2) return null;
                            const lines = boundLines.slice();
                            const mergedInts = new Map();
                            for (const { win, cand } of improvingCands) {
                                for (const k of win) {
                                    const [lo, hi] = prob.stage_var_ranges[k];
                                    for (let v = lo; v < hi; v++) {
                                        if (intSet.has(v)) mergedInts.set(v, Math.round(cand.values[v] ?? 0));
                                    }
                                }
                            }
                            const freeExtra = [];
                            for (const v of intSet) {
                                const vKey = prob.variable_keys?.[v];
                                if (vKey && (vKey.includes(':extra#') || vKey.endsWith(':extra'))) {
                                    freeExtra.push(v);
                                    continue;
                                }
                                const idx = boundLineIdx.get(v);
                                if (idx != null) {
                                    const val = mergedInts.has(v) ? mergedInts.get(v) : Math.round(curVals[v] ?? 0);
                                    lines[idx] = ` ${val} <= x${v} <= ${val}`;
                                }
                            }
                            const mergeTail = freeExtra.length
                                ? '\nGeneral\n ' + freeExtra.map(v => 'x' + v).join(' ') + '\nEnd\n'
                                : '\nEnd\n';
                            const mergeProb = { ...prob, lp: lpParts[0] + '\nBounds\n' + lines.join('\n') + mergeTail };
                            const r = solveWithIncumbent(highs, mergeProb, {
                                mip_rel_gap: 0.001,
                                mip_max_nodes: 8,
                                mip_heuristic_effort: 0.05,
                                mipIterations: 4000,
                            }, null, false);
                            if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                                return { objective: r.ObjectiveValue, values: columnValues(prob, r) };
                            }
                            return null;
                        };
                        const lnsOpts = {
                            mip_rel_gap: 0.001,
                            mip_max_nodes: nodesCap,
                            mip_heuristic_effort: 0.2,
                            mip_pscost_minreliable: 2,
                            mip_heuristic_run_feasibility_jump: false,
                            mipIterations: iterCap,
                        };
                        // Partition windows into 2 disjoint-stage parity batches so parallel solves
                        // both run concurrently AND chain improvements across overlapping bridges.
                        const evenWins = windows.filter((_, idx) => idx % 2 === 0);
                        const oddWins = windows.filter((_, idx) => idx % 2 === 1);
                        const batches = oddWins.length ? [evenWins, oddWins] : [evenWins];
                        for (let round = 0; round < maxRounds; round++) {
                            const roundStartObj = bestObj;
                            let improved = false;
                            if (solveJointMip && windows.length >= 2) {
                                for (const batch of batches) {
                                    if (!batch.length) continue;
                                    const subProbs = batch.map(win => fixStagesLp(new Set(win), curVals));
                                    const workerPromises = subProbs.slice(1).map(sp => solveJointMip(sp, lnsOpts, curVals).catch(() => null));
                                    const r0 = solveWithIncumbent(highs, subProbs[0], lnsOpts, curVals, false);
                                    const cand0 = (r0.Columns && Number.isFinite(r0.ObjectiveValue))
                                        ? { objective: r0.ObjectiveValue, values: columnValues(prob, r0) }
                                        : null;
                                    const workerRes = await Promise.all(workerPromises);
                                    const allCands = [cand0, ...workerRes];
                                    const improving = [];
                                    let winner = null;
                                    for (let ci = 0; ci < allCands.length; ci++) {
                                        const cand = allCands[ci];
                                        if (cand?.values?.length === prob.variables && Number.isFinite(cand.objective)
                                            && cand.objective > bestObj + 1e-4) {
                                            improving.push({ win: batch[ci], cand });
                                            if (!winner || cand.objective > winner.objective + 1e-4) winner = cand;
                                        }
                                    }
                                    if (improving.length >= 2) {
                                        const merged = tryMergeDisjoint(improving);
                                        if (merged && merged.objective > (winner?.objective ?? bestObj) + 1e-4) {
                                            winner = merged;
                                        }
                                    }
                                    if (winner) {
                                        bestObj = winner.objective;
                                        curVals = winner.values;
                                        improved = true;
                                        if (Number.isFinite(ubCoins) && ubCoins > 1 && (ubCoins - (bestObj * 86400 - penalty)) / ubCoins <= 0.0095) {
                                            return { curVals, bestObj };
                                        }
                                    }
                                }
                            } else {
                                for (const win of windows) {
                                    const subProb = fixStagesLp(new Set(win), curVals);
                                    const r = solveWithIncumbent(highs, subProb, lnsOpts, curVals, false);
                                    if (r.Columns && Number.isFinite(r.ObjectiveValue) && r.ObjectiveValue > bestObj + 1e-4) {
                                        bestObj = r.ObjectiveValue;
                                        curVals = columnValues(prob, r);
                                        improved = true;
                                        if (Number.isFinite(ubCoins) && ubCoins > 1 && (ubCoins - (bestObj * 86400 - penalty)) / ubCoins <= 0.0095) {
                                            return { curVals, bestObj };
                                        }
                                    }
                                }
                            }
                            const gain = (bestObj - roundStartObj) / Math.max(1, Math.abs(bestObj));
                            if (!improved || gain < 0.0005) break;
                        }
                        return { curVals, bestObj };
                    };

                    const ercPrimalCandidates = [];
                    const absorbErc = (ercRes) => {
                        if (ercRes?.candidates?.length) {
                            for (const c of ercRes.candidates) ercPrimalCandidates.push(c);
                        } else if (ercRes?.size > 0 && Number.isFinite(ercRes.objective)) {
                            ercPrimalCandidates.push(ercRes);
                        }
                        if (ercRes?.size) {
                            ercCountsMap = new Map(ercRes);
                            if (!ercSeedsByStage) {
                                ercSeedsByStage = Array.from({ length: jointStages.length }, () => []);
                            }
                            for (const [name, cnt] of ercRes) {
                                if (!(cnt > 0)) continue;
                                const m = /^s(\d+):(.+)$/.exec(name);
                                if (m && ercSeedsByStage[Number(m[1])] && !ercSeedsByStage[Number(m[1])].includes(m[2])) {
                                    ercSeedsByStage[Number(m[1])].push(m[2]);
                                }
                            }
                        }
                        if (Number.isFinite(ercRes?.upper)) {
                            const ercUbCoins = ercRes.upper * 86400 - penalty;
                            rosterLagUb = Math.min(rosterLagUb ?? Infinity, zLpCoins, ercUbCoins);
                            curUb = Math.min(curUb, rosterLagUb);
                        }
                    };

                    const runStarGlobalLns = async (prob, curVals, bestObj, nodesCap = 28, iterCap = 20000) => {
                        const ranges = prob.stage_var_ranges || [];
                        const M = ranges.length;
                        if (M < 3 || !solveJointMip) return { curVals, bestObj };
                        const intSet = new Set(Array.from((prob.lp.split('\nGeneral\n')[1] || '').matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
                        const lpParts = prob.lp.split('\nBounds\n');
                        const genIdx = lpParts[1].indexOf('\nGeneral\n');
                        const boundLines = (genIdx >= 0 ? lpParts[1].slice(0, genIdx) : lpParts[1].replace(/\nEnd[\s\S]*$/, '')).split('\n');
                        const boundLineIdx = new Map();
                        for (let li = 0; li < boundLines.length; li++) {
                            const m = /\bx(\d+)\b/.exec(boundLines[li]);
                            if (m) boundLineIdx.set(Number(m[1]), li);
                        }
                        const fixStagesLp = (freeStages, vals) => {
                            const lines = boundLines.slice();
                            const fixedInts = new Set();
                            for (let sk = 0; sk < M; sk++) {
                                if (freeStages.has(sk)) continue;
                                const [lo, hi] = ranges[sk];
                                for (let v = lo; v < hi; v++) {
                                    if (!intSet.has(v)) continue;
                                    const idx = boundLineIdx.get(v);
                                    if (idx != null) {
                                        const val = Math.round(vals[v] ?? 0);
                                        lines[idx] = ` ${val} <= x${v} <= ${val}`;
                                        fixedInts.add(v);
                                    }
                                }
                            }
                            const remInts = [...intSet].filter(v => !fixedInts.has(v));
                            const tail = remInts.length ? '\nGeneral\n ' + remInts.map(v => 'x' + v).join(' ') + '\nEnd\n' : '\nEnd\n';
                            return { ...prob, lp: lpParts[0] + '\nBounds\n' + lines.join('\n') + tail };
                        };
                        const fixInfraOnlyLp = (vals) => {
                            const lines = boundLines.slice();
                            const fixedInts = new Set();
                            for (const v of intSet) {
                                const vKey = prob.variable_keys?.[v];
                                if (!vKey || vKey.includes(':units:') || vKey.includes(':active:') || vKey.includes(':extra#') || vKey.endsWith(':extra')) {
                                    continue;
                                }
                                const idx = boundLineIdx.get(v);
                                if (idx != null) {
                                    const val = Math.round(vals[v] ?? 0);
                                    lines[idx] = ` ${val} <= x${v} <= ${val}`;
                                    fixedInts.add(v);
                                }
                            }
                            const remInts = [...intSet].filter(v => !fixedInts.has(v));
                            const tail = remInts.length ? '\nGeneral\n ' + remInts.map(v => 'x' + v).join(' ') + '\nEnd\n' : '\nEnd\n';
                            return { ...prob, lp: lpParts[0] + '\nBounds\n' + lines.join('\n') + tail };
                        };
                        const crossOpts = {
                            mip_rel_gap: 0.001,
                            mip_max_nodes: nodesCap,
                            mip_heuristic_effort: 0.15,
                            mip_pscost_minreliable: 2,
                            mip_heuristic_run_feasibility_jump: false,
                            mipIterations: iterCap,
                        };
                        const starWins = [];
                        for (let k = M - 3; k >= 0; k--) starWins.push([k, M - 1]);
                        const starPromises = starWins.map(win => solveJointMip(fixStagesLp(new Set(win), curVals), crossOpts, curVals).catch(() => null));
                        const rInf = solveWithIncumbent(highs, fixInfraOnlyLp(curVals), crossOpts, curVals, false);
                        const candInf = (rInf.Columns && Number.isFinite(rInf.ObjectiveValue))
                            ? { objective: rInf.ObjectiveValue, values: columnValues(prob, rInf) }
                            : null;
                        const starRes = await Promise.all(starPromises);
                        let winner = null;
                        for (const cand of [candInf, ...starRes]) {
                            if (cand?.values?.length === prob.variables && Number.isFinite(cand.objective)
                                && cand.objective > bestObj + 1e-4
                                && (!winner || cand.objective > winner.objective + 1e-4)) {
                                winner = cand;
                            }
                        }
                        if (winner) return { curVals: winner.values, bestObj: winner.objective };
                        return { curVals, bestObj };
                    };

                    const initOpts = {
                        mip_rel_gap: 0.004,
                        mip_max_nodes: 32,
                        mip_heuristic_effort: 0.15,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mipIterations: 28000,
                    };
                    const solveCold = (b) => {
                        let r = solveWithIncumbent(highs, b.prob, initOpts, null, false);
                        if ((!r.Columns || !Number.isFinite(r.ObjectiveValue)) && b.prob.lp !== b.origLp) {
                            b.prob.lp = b.origLp;
                            r = solveWithIncumbent(highs, b.prob, initOpts, null, false);
                        }
                        return (r.Columns && Number.isFinite(r.ObjectiveValue))
                            ? { vals: columnValues(b.prob, r), obj: r.ObjectiveValue }
                            : null;
                    };

                    let built1 = buildPrunedJointProb(16);
                    let built0 = solveJointMip ? buildPrunedJointProb(0) : null;
                    const built0Promise = (built0 && solveJointMip)
                        ? solveJointMip(built0.prob, initOpts, null).catch(() => null)
                        : null;
                    const cold1 = built1 ? solveCold(built1) : null;
                    const cold0Raw = built0Promise ? await built0Promise : null;
                    const cold0 = (cold0Raw?.values?.length === built0?.prob?.variables && Number.isFinite(cold0Raw.objective))
                        ? { vals: cold0Raw.values, obj: cold0Raw.objective }
                        : null;

                    if (ercFastPromise) {
                        absorbErc(await ercFastPromise);
                        ercFastPromise = null;
                    }
                    if (ercPrimalPromise && (ercPrimalDone || jointStages.length >= 5)) {
                        absorbErc(await ercPrimalPromise);
                        ercPrimalPromise = null;
                    }
                    if (ercBgPromise && ercBgDone) {
                        absorbErc(ercBgResult);
                        ercBgPromise = null;
                    }

                    let bestBuilt = null, bestVals = null, bestObj = -Infinity;
                    if (cold1 && cold1.obj > bestObj) { bestBuilt = built1; bestVals = cold1.vals; bestObj = cold1.obj; }
                    if (cold0 && cold0.obj > bestObj) { bestBuilt = built0; bestVals = cold0.vals; bestObj = cold0.obj; }

                    const hasNewErcRecipes = Boolean(ercSeedsByStage?.some((seeds, k) =>
                        seeds.some(name => !bestBuilt?.stageRecipes?.[k]?.has(name.split('#')[0]))
                    ));
                    if (hasNewErcRecipes || !bestBuilt || bestBuilt === built0) {
                        const activeRecs = bestBuilt && bestVals ? extractStageRecipes(bestBuilt.prob, bestVals) : null;
                        const builtUnion = buildPrunedJointProb(10, activeRecs);
                        if (builtUnion) {
                            const unionSeedVals = (bestBuilt && bestVals)
                                ? mapValsByKey(bestBuilt.prob, bestVals, builtUnion.prob)
                                : null;
                            if (unionSeedVals) {
                                bestBuilt = builtUnion;
                                bestVals = unionSeedVals;
                            }
                            const b2WarmOpts = { ...initOpts, mip_max_nodes: 36, mipIterations: 32000 };
                            if (bestBuilt === builtUnion && bestVals && solveJointMip) {
                                const b2WarmPromise = solveJointMip(builtUnion.prob, b2WarmOpts, bestVals).catch(() => null);
                                const [starRes, b2WarmRaw] = await Promise.all([
                                    runStarGlobalLns(builtUnion.prob, bestVals, bestObj, 28, 20000),
                                    b2WarmPromise,
                                ]);
                                if (starRes.bestObj > bestObj + 1e-4) {
                                    bestVals = starRes.curVals;
                                    bestObj = starRes.bestObj;
                                }
                                if (b2WarmRaw?.values?.length === builtUnion.prob.variables && Number.isFinite(b2WarmRaw.objective)
                                    && b2WarmRaw.objective > bestObj + 1e-4) {
                                    bestVals = b2WarmRaw.values;
                                    bestObj = b2WarmRaw.objective;
                                }
                            } else {
                                const cold2 = solveCold(builtUnion);
                                if (cold2 && cold2.obj > bestObj + 1e-4) {
                                    bestBuilt = builtUnion;
                                    bestVals = cold2.vals;
                                    bestObj = cold2.obj;
                                }
                            }
                        }
                    } else if (bestBuilt && bestVals && solveJointMip) {
                        ({ curVals: bestVals, bestObj } = await runStarGlobalLns(bestBuilt.prob, bestVals, bestObj, 28, 20000));
                    }

                    if (bestBuilt && bestVals) {
                        if (ercBgPromise && ercBgDone) {
                            absorbErc(ercBgResult);
                            ercBgPromise = null;
                        }
                        const effUb0 = Number.isFinite(rosterLagUb)
                            ? Math.min(curUb, rosterLagUb)
                            : (Number.isFinite(curUb) ? curUb : zLpCoins);
                        ({ curVals: bestVals, bestObj } = await runLns(bestBuilt.prob, bestVals, bestObj, 2, effUb0, 28, 20000));

                        if (ercBgPromise && ercBgDone) {
                            absorbErc(ercBgResult);
                            ercBgPromise = null;
                        }
                        let effUbNow = Number.isFinite(rosterLagUb)
                            ? Math.min(curUb, rosterLagUb)
                            : (Number.isFinite(curUb) ? curUb : zLpCoins);
                        const causalLuDaysOf = (decPlan) => {
                            if (!decPlan?.stages?.length) return Infinity;
                            let tot = 0;
                            for (let k = 0; k < stageSpecs.length; k++) {
                                const spec = stageSpecs[k];
                                const stPlan = decPlan.stages[k];
                                if (!stPlan) return Infinity;
                                const { switches } = computeStageSwitchesAndInitial(
                                    stPlan, spec.days, spec.useWorkshopSwitching, itemsByName, spec.stageInput?.facilities,
                                );
                                const maxC = switches.reduce((m, sw) => Math.max(m, sw.causalDoneDays || 0), spec.days);
                                tot += Math.max(spec.days, maxC);
                            }
                            return tot;
                        };
                        const realizeErcCounts = (ercMap, ubForRepair, minObjSec) => {
                            if (!ercMap?.size) return null;
                            const stageRecs = Array.from({ length: jointStages.length }, () => new Set());
                            const requiredByStage = Array.from({ length: jointStages.length }, () => new Set());
                            for (const [key, cnt] of ercMap) {
                                if (!(cnt > 0)) continue;
                                const m = /^s(\d+):(.+)$/.exec(key);
                                if (m && stageRecs[Number(m[1])]) stageRecs[Number(m[1])].add(m[2].split('#')[0]);
                            }
                            for (let k = 0; k < jointStages.length; k++) {
                                const st = jointStages[k];
                                const recs = stageRecs[k];
                                const req = requiredByStage[k];
                                for (const [it] of st.rv_cost || []) { const b = it.split('#')[0]; recs.add(b); req.add(b); }
                                for (const [it] of st.floors || []) { const b = it.split('#')[0]; recs.add(b); req.add(b); }
                                for (const it of Object.keys(st.input?.season_crop_minimums || {})) { const b = it.split('#')[0]; recs.add(b); req.add(b); }
                                for (const swFac of st.input?.recipe_switching_facilities || []) {
                                    if (itemsByName) {
                                        for (const it of itemsByName.values()) {
                                            if (it.facility === swFac) recs.add(it.name);
                                        }
                                    }
                                }
                                if (hasProcStage && k === stageSpecs.length) {
                                    for (const wName of finalWorkshopRecipes.keys()) { recs.add(wName); req.add(wName); }
                                }
                                const q = [...recs];
                                while (q.length && itemsByName) {
                                    const cur = q.shift();
                                    if (cur.startsWith('quick_')) {
                                        const b = cur.slice(6);
                                        if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                    }
                                    const mats = itemsByName.get(cur)?.raw_materials;
                                    const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                                    for (const mat of matList) {
                                        const b = mat.split('#')[0];
                                        if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                                    }
                                }
                            }
                            const trialStages = jointStages.map((s, k) => ({
                                ...s,
                                input: {
                                    ...s.input,
                                    always_running_recipes: [],
                                    restrict_to_checked_recipes: false,
                                    include_recipes: [...stageRecs[k]],
                                },
                            }));
                            const trialInput = {
                                stages: trialStages,
                                proc_stage: null,
                                initial_stock: stockToPairs(initialStock),
                                prune_dead_inventory: true,
                            };
                            const exactTrialJson = JSON.stringify(trialInput);
                            const relaxedTrialJson = JSON.stringify({
                                ...trialInput,
                                relax_work_posts: true,
                                stages: trialInput.stages.map(s => ({
                                    ...s,
                                    input: {
                                        ...s.input,
                                        relax_pair_coverage: true,
                                        relax_env_coverage: false,
                                    },
                                })),
                            });
                            const eProb = JSON.parse(pkg.exact_multi_stage_problem(relaxedTrialJson));
                            if (!eProb?.lp || eProb.variable_keys?.length !== eProb.variables) return null;
                            let baseLp = eProb.lp;
                            if (hasProcStage && finalWorkshopRecipes.size > 0) {
                                const procIdx = stageSpecs.length;
                                const procPrefix = `s${procIdx}:`;
                                const wsRows = [];
                                for (const [recipeName, { count, minRate }] of finalWorkshopRecipes) {
                                    const rVars = [];
                                    for (let v = 0; v < eProb.variable_keys.length; v++) {
                                        const vk = eProb.variable_keys[v];
                                        if (!vk?.startsWith(procPrefix + 'rate:')) continue;
                                        const bn = vk.slice(procPrefix.length + 5).replace(/#\d+$/, '').split('__')[0];
                                        if (bn === recipeName) rVars.push(v);
                                    }
                                    if (rVars.length) {
                                        wsRows.push(` proc_ws_${wsRows.length}: ${rVars.map(v => `x${v}`).join(' + ')} >= ${minRate}`);
                                    }
                                }
                                if (wsRows.length) baseLp = baseLp.replace('\nBounds\n', '\n' + wsRows.join('\n') + '\nBounds\n');
                            }
                            for (const elasticBudget of [0, 2]) {
                                const capRows = [];
                                const slackBounds = [];
                                const slackVars = [];
                                let nextVar = eProb.variables;
                                for (let gi = 0; gi < (eProb.integer_groups?.length || 0); gi++) {
                                    const [gName, terms] = eProb.integer_groups[gi];
                                    if (!terms?.length) continue;
                                    const hasCount = ercMap.has(gName);
                                    const m = /^s(\d+):(.+)$/.exec(gName);
                                    const isReq = m && requiredByStage[Number(m[1])]?.has(m[2].split('#')[0]);
                                    if (!hasCount && isReq) continue;
                                    const cap = hasCount ? (ercMap.get(gName) || 0) : 0;
                                    const lhs = terms.map(([v, c]) => `${c === 1 ? '' : c + ' '}x${v}`).join(' + ');
                                    if (elasticBudget > 0) {
                                        const sv = nextVar++;
                                        slackVars.push(`x${sv}`);
                                        slackBounds.push(` 0 <= x${sv} <= 1`);
                                        capRows.push(` erc_cap_${gi}: ${lhs} - x${sv} <= ${cap}`);
                                    } else {
                                        capRows.push(` erc_cap_${gi}: ${lhs} <= ${cap}`);
                                    }
                                }
                                if (elasticBudget > 0 && slackVars.length) {
                                    capRows.push(` erc_slack_tot: ${slackVars.join(' + ')} <= ${elasticBudget}`);
                                }
                                let cappedLp = capRows.length
                                    ? baseLp.replace('\nBounds\n', '\n' + capRows.join('\n') + '\nBounds\n')
                                    : baseLp;
                                if (slackBounds.length) {
                                    cappedLp = cappedLp.replace('\nGeneral\n', '\n' + slackBounds.join('\n') + '\nGeneral\n');
                                }
                                const r = solveWithIncumbent(highs, { ...eProb, variables: nextVar, lp: cappedLp }, {
                                    mip_rel_gap: 0.0005,
                                    mip_max_nodes: 24,
                                    mip_heuristic_effort: 0.2,
                                    mip_pscost_minreliable: 2,
                                    mip_heuristic_run_feasibility_jump: false,
                                    mipIterations: elasticBudget === 0 ? 25000 : 20000,
                                }, null, false);
                                if (r.Columns && Number.isFinite(r.ObjectiveValue) && r.ObjectiveValue > minObjSec + 1e-4) {
                                    const vals = columnValues(eProb, r);
                                    const decCand = repairExactUnits(exactTrialJson, eProb, vals, ubForRepair, jointStages.length, true, r.ObjectiveValue);
                                    if (decCand && decCand.objective_coins > minObjSec * 86400 + 1) {
                                        return { dec: decCand, obj: r.ObjectiveValue };
                                    }
                                    return null;
                                }
                                if (r.Status !== 'Infeasible') break;
                            }
                            return null;
                        };

                        let dec = null;
                        let decLu = Infinity;
                        const triedErcCands = new Set();
                        const tryRealizeErcCands = () => {
                            if (!ercPrimalCandidates.length) return;
                            const sortedCands = [...ercPrimalCandidates]
                                .filter(c => !triedErcCands.has(c))
                                .sort((a, b) => (b.objective || 0) - (a.objective || 0));
                            let tried = 0;
                            for (const candMap of sortedCands) {
                                if (tried >= 2) break;
                                const curObjSec = dec ? Math.max(bestObj, dec.objective_coins / 86400) : bestObj;
                                if (!(candMap.objective > curObjSec + 1e-4)) break;
                                triedErcCands.add(candMap);
                                tried++;
                                const ubForReal = Number.isFinite(effUbNow) ? (effUbNow + penalty) / 86400 : Infinity;
                                const realized = realizeErcCounts(candMap, ubForReal, curObjSec);
                                if (realized?.dec) {
                                    const rLu = causalLuDaysOf(realized.dec);
                                    const maxAllowedLu = Number.isFinite(decLu)
                                        ? Math.max(rushDaysTotalForPath + 1.0, decLu + 0.5)
                                        : (rushDaysTotalForPath + 2.0);
                                    if (rLu <= maxAllowedLu && (!dec || realized.dec.objective_coins > dec.objective_coins + 1)) {
                                        dec = realized.dec;
                                        decLu = rLu;
                                        bestObj = Math.max(bestObj, realized.obj);
                                    }
                                }
                            }
                        };

                        // Realize fast ERC primal counts right after LNS1 (typically ~0.6s) so strong
                        // ERC primals can drop gap below 2.8% and skip LNS2 + coldEscape completely.
                        if (ercPrimalPromise && ercPrimalDone) {
                            absorbErc(ercPrimalResult);
                            ercPrimalPromise = null;
                            effUbNow = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                        }
                        tryRealizeErcCands();
                        const bestCoinsAfterLns1 = Math.max(bestObj * 86400, dec ? dec.objective_coins : 0);
                        const gapAfterLns = Number.isFinite(effUbNow) && effUbNow > 1
                            ? (effUbNow - (bestCoinsAfterLns1 - penalty)) / effUbNow
                            : 1;
                        if (gapAfterLns > 0.028) {
                            ({ curVals: bestVals, bestObj } = await runStarGlobalLns(bestBuilt.prob, bestVals, bestObj, 28, 20000));
                            ({ curVals: bestVals, bestObj } = await runLns(bestBuilt.prob, bestVals, bestObj, 1, effUbNow, 48, 35000));
                        }
                        if (ercPrimalPromise && (ercPrimalDone || gapAfterLns > 0.028)) {
                            absorbErc(await ercPrimalPromise);
                            ercPrimalPromise = null;
                            effUbNow = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                        }
                        if (ercBgPromise && ercBgDone) {
                            absorbErc(ercBgResult);
                            ercBgPromise = null;
                            effUbNow = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                        }
                        if (!dec || bestObj * 86400 > dec.objective_coins + 1) {
                            const ubBoundInit = Number.isFinite(effUbNow) ? (effUbNow + penalty) / 86400 : Infinity;
                            const decLns = repairExactUnits(bestBuilt.exactTrialJson, bestBuilt.prob, bestVals, ubBoundInit, jointStages.length, true, bestObj);
                            if (decLns && (!dec || decLns.objective_coins > dec.objective_coins + 1)) {
                                dec = decLns;
                                decLu = causalLuDaysOf(decLns);
                            }
                        }
                        tryRealizeErcCands();

                        const gapBeforeEscape = Number.isFinite(effUbNow) && effUbNow > 1
                            ? (effUbNow - ((dec ? dec.objective_coins : bestObj * 86400) - penalty)) / effUbNow
                            : 1;
                        if (gapBeforeEscape > 0.045 && solveJointMip) {
                            // Local LNS stalled with >4.5% gap: run fresh cold solves (different seeds)
                            // on bestBuilt (rebuilt if ERC added new seeds) to escape a suboptimal basin, guarding LU days.
                            let escBuilt = bestBuilt;
                            const hasExtraSeedsForEsc = Boolean(ercSeedsByStage?.some((seeds, k) =>
                                seeds.some(name => !bestBuilt?.stageRecipes?.[k]?.has(name.split('#')[0]))
                            ));
                            if (hasExtraSeedsForEsc) {
                                const rebuiltEsc = buildPrunedJointProb(10, extractStageRecipes(bestBuilt.prob, bestVals));
                                if (rebuiltEsc) escBuilt = rebuiltEsc;
                            }
                            const escOpts1 = { ...initOpts, mip_max_nodes: 96, mip_heuristic_effort: 0.3, mipIterations: 75000 };
                            const escOpts2 = { ...escOpts1, random_seed: 1 };
                            const [esc1, esc2] = await Promise.all([
                                solveJointMip(escBuilt.prob, escOpts1, null).catch(() => null),
                                solveJointMip(escBuilt.prob, escOpts2, null).catch(() => null),
                            ]);
                            let bestEsc = null;
                            for (const cand of [esc1, esc2]) {
                                if (cand?.values?.length === escBuilt.prob.variables && Number.isFinite(cand.objective)
                                    && (!bestEsc || cand.objective > bestEsc.objective)) {
                                    bestEsc = cand;
                                }
                            }
                            if (bestEsc) {
                                const escPolished = await runLns(escBuilt.prob, bestEsc.values, bestEsc.objective, 2, effUbNow, 48, 35000);
                                if (escPolished.bestObj > bestObj + 1e-4) {
                                    const ubBoundEsc = Number.isFinite(effUbNow) ? (effUbNow + penalty) / 86400 : Infinity;
                                    const decEsc = repairExactUnits(escBuilt.exactTrialJson, escBuilt.prob, escPolished.curVals, ubBoundEsc, jointStages.length, true, escPolished.bestObj);
                                    const escLu = decEsc ? causalLuDaysOf(decEsc) : Infinity;
                                    const maxAllowedLu = Number.isFinite(decLu)
                                        ? Math.max(rushDaysTotalForPath + 0.5, decLu + 0.25)
                                        : Infinity;
                                    if (decEsc && (!dec || (escLu <= maxAllowedLu && decEsc.objective_coins > dec.objective_coins + 1))) {
                                        bestBuilt = escBuilt;
                                        bestVals = escPolished.curVals;
                                        bestObj = escPolished.bestObj;
                                        dec = decEsc;
                                        decLu = escLu;
                                    }
                                }
                            }
                        }
                        const curGapAfterEscape = (dec && Number.isFinite(effUbNow) && effUbNow > 1)
                            ? (effUbNow - (dec.objective_coins - penalty)) / effUbNow
                            : 1;
                        if (ercPrimalPromise && (ercPrimalDone || curGapAfterEscape > 0.012)) {
                            absorbErc(await ercPrimalPromise);
                            ercPrimalPromise = null;
                            effUbNow = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                            tryRealizeErcCands();
                        }
                        if (ercBgPromise && (ercBgDone || curGapAfterEscape > 0.012)) {
                            absorbErc(await ercBgPromise);
                            ercBgPromise = null;
                            effUbNow = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                            tryRealizeErcCands();
                        }

                        const baseFloorCoins = (baselinePlans || []).reduce((s, p, i) => s + (p?.rate_per_second || 0) * 86400 * stageSpecs[i].days, 0);
                        if (dec && (dec.objective_coins - penalty) >= baseFloorCoins - 1) {
                            decoded = dec;
                            const decRealized = dec.objective_coins - penalty;
                            const decGap = Number.isFinite(effUbNow) && effUbNow > 1 ? (effUbNow - decRealized) / effUbNow : 1;
                            if (decGap <= 0.06) {
                                stoppedEarly = true;
                                hasFullIncumbent = false;
                            } else {
                                if (ercBgPromise) {
                                    absorbErc(await ercBgPromise);
                                    ercBgPromise = null;
                                }
                                const effUbAfter = Number.isFinite(rosterLagUb) ? Math.min(curUb, rosterLagUb) : effUbNow;
                                const decGapAfter = Number.isFinite(effUbAfter) && effUbAfter > 1 ? (effUbAfter - decRealized) / effUbAfter : 1;
                                if (decGapAfter <= 0.06) {
                                    stoppedEarly = true;
                                    hasFullIncumbent = false;
                                } else {
                                    const bMap = new Map();
                                    for (let i = 0; i < bestBuilt.prob.variable_keys.length; i++) {
                                        const k = bestBuilt.prob.variable_keys[i];
                                        if (k) bMap.set(k, bestVals[i] ?? 0);
                                    }
                                    fullVals = (fullJointProb.variable_keys || []).map(k => (k && bMap.has(k) ? bMap.get(k) : 0));
                                    fullBestObj = bestObj;
                                    hasFullIncumbent = true;
                                }
                            }
                        }
                    }
                    if (ercBgPromise && !stoppedEarly) {
                        const ercBg = await ercBgPromise;
                        ercBgPromise = null;
                        if (ercBg?.size) {
                            ercCountsMap = new Map(ercBg);
                            ercSeedsByStage = Array.from({ length: jointStages.length }, () => []);
                            for (const [name, cnt] of ercBg) {
                                if (!(cnt > 0)) continue;
                                const m = /^s(\d+):(.+)$/.exec(name);
                                if (m && ercSeedsByStage[Number(m[1])]) ercSeedsByStage[Number(m[1])].push(m[2]);
                            }
                        }
                        if (Number.isFinite(ercBg?.upper)) {
                            const ercUbCoins = ercBg.upper * 86400 - penalty;
                            rosterLagUb = Math.min(rosterLagUb ?? Infinity, zLpCoins, ercUbCoins);
                            curUb = Math.min(curUb, rosterLagUb);
                        }
                    }
                } catch (_) { /* fall through to backwardRelax */ }
            }
            if (useBackwardRelax && !stoppedEarly && !usedPooledSeed) {
                let startK = fullM - 1;
                if (ercCountsMap?.size && fullM >= 2) {
                    const relaxEarlier = new Set();
                    for (let j = 0; j < fullM - 2; j++) relaxEarlier.add(j);
                    const built = buildPrunedFullSubProb(new Set([fullM - 2, fullM - 1]), relaxEarlier);
                    if (built?.subProb?.integer_groups?.length) {
                        const addBand = (subProb, band, onlyStage = null) => {
                            const parts = subProb.lp.split('\nBounds\n');
                            const lines = [];
                            let bi = 0;
                            for (const [gKey, terms] of subProb.integer_groups) {
                                const m = /^s(\d+):(.+)$/.exec(gKey);
                                if (!m || !terms?.length) continue;
                                const sk = Number(m[1]);
                                if (onlyStage != null ? sk !== onlyStage : sk < fullM - 2) continue;
                                const cnt = ercCountsMap.get(gKey) ?? 0;
                                const expr = terms.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
                                const loC = Math.max(0, Math.round(cnt) - band);
                                const hiC = Math.round(cnt) + band;
                                if (loC > 0) lines.push(` eb_lo_${bi}: ${expr} >= ${loC}`);
                                lines.push(` eb_hi_${bi}: ${expr} <= ${hiC}`);
                                bi++;
                            }
                            return { ...subProb, lp: parts[0] + (lines.length ? '\n' + lines.join('\n') : '') + '\nBounds\n' + parts[1] };
                        };
                        let r = solveWithIncumbent(highs, addBand(built.subProb, 0), {
                            mip_rel_gap: 0.0005,
                            mip_max_nodes: 256,
                            mip_heuristic_effort: 0.0,
                            mip_heuristic_run_rens: false,
                            mip_heuristic_run_rins: false,
                            mip_allow_cut_separation_at_nodes: false,
                            mip_pscost_minreliable: 2,
                            random_seed: 2,
                            primal_feasibility_tolerance: 1e-7,
                            dual_feasibility_tolerance: 1e-7,
                            mipIterations: 80000,
                        }, null, false);
                        if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                            usedBand0 = true;
                            band0Obj = r.ObjectiveValue;
                        }
                        if (!r.Columns || !Number.isFinite(r.ObjectiveValue)) {
                            r = solveWithIncumbent(highs, addBand(built.subProb, 1), {
                                mip_rel_gap: 0.001,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: 0.4,
                                mipIterations: 100000,
                            }, null, false);
                        }
                        if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                            fullVals = mapSubToFullVals(built.subProb, r);
                            startK = fullM - 3;
                            if (fullM === 2) {
                                fullBestObj = r.ObjectiveValue;
                                hasFullIncumbent = true;
                                if (curUb > 1 && (curUb - (fullBestObj * 86400 - penalty)) / curUb < 0.0015) {
                                    stoppedEarly = true;
                                }
                            }
                            if (startK >= 1 && startK <= 2) {
                                const earlySet = new Set(Array.from({ length: startK + 1 }, (_, i) => i));
                                const trySolve01 = async () => {
                                    const built01 = buildPrunedFullSubProb(earlySet, null, new Map(Array.from(earlySet, k => [k, 10])));
                                    if (!built01) return false;
                                    let prob01 = built01.subProb;
                                    let erc01Upper = NaN;
                                    if (built01.subProb.integer_groups?.length) {
                                        const erc01 = await economicRecipeCountsAsync(highs, { ...built01.subProb, production_only: true }, {
                                            input: cleanBase,
                                            maxNodes: 1024,
                                            multiStageTight: true,
                                            mipHeuristicEffort: 0,
                                            mipRelGap: 1e-4,
                                            mipHeuristicRunRens: false,
                                            mipAllowCutSeparationAtNodes: false,
                                            mipPscostMinReliable: 0,
                                            mipDetectSymmetry: false,
                                            randomSeed: 3,
                                            mipMaxStartNodes: 0,
                                            allowContinuousWorkshops: true,
                                            evalPoolBounds,
                                        });
                                        if (Number.isFinite(erc01?.upper)) erc01Upper = erc01.upper;
                                        if (erc01?.size) {
                                            const parts = built01.subProb.lp.split('\nBounds\n');
                                            const lines = [];
                                            let bi = 0;
                                            for (const [gKey, terms] of built01.subProb.integer_groups) {
                                                const m = /^s(\d+):(.+)$/.exec(gKey);
                                                if (!m || !terms?.length || Number(m[1]) > startK) continue;
                                                const cnt = erc01.get(gKey) ?? 0;
                                                const expr = terms.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
                                                const cRound = Math.max(0, Math.round(cnt));
                                                if (cRound > 0) lines.push(` e01_lo_${bi}: ${expr} >= ${cRound}`);
                                                lines.push(` e01_hi_${bi}: ${expr} <= ${cRound}`);
                                                bi++;
                                            }
                                            if (lines.length) prob01 = { ...built01.subProb, lp: parts[0] + '\n' + lines.join('\n') + '\nBounds\n' + parts[1] };
                                        }
                                    }
                                    let r01 = solveWithIncumbent(highs, prob01, {
                                        mip_rel_gap: 0.0005,
                                        mip_max_nodes: 256,
                                        mip_heuristic_effort: 0.4,
                                        mipIterations: 120000,
                                    }, null, false);
                                    if ((!r01.Columns || !Number.isFinite(r01.ObjectiveValue)) && prob01 !== built01.subProb) {
                                        r01 = solveWithIncumbent(highs, built01.subProb, {
                                            mip_rel_gap: 0.0005,
                                            mip_max_nodes: 256,
                                            mip_heuristic_effort: 0.4,
                                            mipIterations: 120000,
                                        }, null, false);
                                    }
                                    if (r01.Columns && Number.isFinite(r01.ObjectiveValue)) {
                                        const r01Gap = Number.isFinite(erc01Upper) && erc01Upper > 1 ? (erc01Upper - r01.ObjectiveValue) / erc01Upper : 0;
                                        fullVals = mapSubToFullVals(built01.subProb, r01);
                                        fullBestObj = r01.ObjectiveValue;
                                        hasFullIncumbent = true;
                                        if (r01Gap <= 0.01) {
                                            startK = -1;
                                            earlySolvedSet = earlySet;
                                            earlySolvedGap = r01Gap;
                                        }
                                        return true;
                                    }
                                    return false;
                                };
                                if (!(await trySolve01())) {
                                    // Local-branching fallback on s3 (band=2, kNew=2, kSwap=2) ONLY when r01 fails.
                                    const builtFb = buildPrunedFullSubProb(new Set([fullM - 2, fullM - 1]), relaxEarlier, new Map([[fullM - 1, 12]]));
                                    if (builtFb?.subProb?.integer_groups?.length) {
                                        const fmtExpr = (terms) => terms.map(([v, c]) => `${c < 0 ? '-' : '+'} ${Math.abs(c)} x${v}`).join(' ');
                                        const parts = builtFb.subProb.lp.split('\nBounds\n');
                                        const lines = [], extraBounds = [], downSlacks = [];
                                        const zeroTermMap = new Map();
                                        let bi = 0, di = 0;
                                        for (const [gKey, terms] of builtFb.subProb.integer_groups) {
                                            const m = /^s(\d+):(.+)$/.exec(gKey);
                                            if (!m || !terms?.length) continue;
                                            const sk = Number(m[1]);
                                            if (sk < fullM - 2) continue;
                                            const cnt = Math.max(0, Math.round(ercCountsMap.get(gKey) ?? 0));
                                            const expr = fmtExpr(terms);
                                            if (sk !== fullM - 1) {
                                                if (cnt > 0) lines.push(` eb_lo_${bi}: ${expr} >= ${cnt}`);
                                                lines.push(` eb_hi_${bi}: ${expr} <= ${cnt}`);
                                                bi++;
                                                continue;
                                            }
                                            const loC = Math.max(0, cnt - 2);
                                            const hiC = cnt + 2;
                                            if (loC > 0) lines.push(` eb_lo_${bi}: ${expr} >= ${loC}`);
                                            lines.push(` eb_hi_${bi}: ${expr} <= ${hiC}`);
                                            bi++;
                                            if (cnt === 0) {
                                                for (const [v, c] of terms) zeroTermMap.set(v, (zeroTermMap.get(v) || 0) + c);
                                            } else {
                                                const sName = `lbd_${di}`;
                                                lines.push(` lb_def_${di}: ${expr} + 1 ${sName} >= ${cnt}`);
                                                extraBounds.push(` 0 <= ${sName} <= ${Math.min(cnt, 2)}`);
                                                downSlacks.push(sName);
                                                di++;
                                            }
                                        }
                                        if (zeroTermMap.size > 0) lines.push(` lb_knew: ${fmtExpr([...zeroTermMap.entries()])} <= 2`);
                                        if (downSlacks.length > 0) lines.push(` lb_kswap: ${downSlacks.map(s => `+ 1 ${s}`).join(' ')} <= 2`);
                                        const probFb = {
                                            ...builtFb.subProb,
                                            lp: parts[0] + (lines.length ? '\n' + lines.join('\n') : '') + '\nBounds\n' + (extraBounds.length ? extraBounds.join('\n') + '\n' : '') + parts[1],
                                        };
                                        const rFb = solveWithIncumbent(highs, probFb, {
                                            mip_rel_gap: 0.0005,
                                            mip_max_nodes: 128,
                                            mip_heuristic_effort: 0.4,
                                            mipIterations: 60000,
                                        }, builtFb.warmSub, true);
                                        if (rFb.Columns && Number.isFinite(rFb.ObjectiveValue) && rFb.ObjectiveValue > r.ObjectiveValue + 1e-4) {
                                            fullVals = mapSubToFullVals(builtFb.subProb, rFb);
                                            trySolve01();
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                for (let k = startK; k >= 0; k--) {
                    const relaxEarlier = new Set();
                    for (let j = 0; j < k; j++) relaxEarlier.add(j);
                    let built = buildPrunedFullSubProb(k, relaxEarlier);
                    if (!built) continue;
                    let r = solveWithIncumbent(
                        highs,
                        built.subProb,
                        {
                            mip_rel_gap: 0.001,
                            mip_max_nodes: k === fullM - 2 ? 256 : 128,
                            mip_heuristic_effort: 0.3,
                            mipIterations: k === fullM - 2 ? 120000 : 80000,
                        },
                        null,
                        true,
                    );
                    let usedSubProb = built.subProb;
                    if ((!r.Columns || !Number.isFinite(r.ObjectiveValue)) && k + 1 < fullM) {
                        built = buildPrunedFullSubProb(new Set([k, k + 1]), relaxEarlier);
                        if (built) {
                            usedSubProb = built.subProb;
                            r = solveWithIncumbent(
                                highs,
                                usedSubProb,
                                {
                                    mip_rel_gap: 0.002,
                                    mip_max_nodes: 256,
                                    mip_heuristic_effort: 0.4,
                                    mipIterations: 120000,
                                },
                                null,
                                true,
                            );
                        }
                    }
                    if (!r.Columns || !Number.isFinite(r.ObjectiveValue)) {
                        usedSubProb = fixFullUnits(new Set([k]), relaxEarlier);
                        r = solveWithIncumbent(
                            highs,
                            usedSubProb,
                            {
                                mip_rel_gap: 0.002,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: 0.4,
                                mip_pscost_minreliable: 2,
                                mipIterations: 120000,
                            },
                            null,
                            true,
                        );
                    }
                    if ((!r.Columns || !Number.isFinite(r.ObjectiveValue)) && k + 1 < fullM) {
                        usedSubProb = fixFullUnits(new Set([k, k + 1]), relaxEarlier);
                        r = solveWithIncumbent(
                            highs,
                            usedSubProb,
                            {
                                mip_rel_gap: 0.002,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: 0.4,
                                mip_pscost_minreliable: 2,
                                mipIterations: 120000,
                            },
                            null,
                            true,
                        );
                    }
                    if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                        fullVals = mapSubToFullVals(usedSubProb, r);
                        if (k === 0) {
                            fullBestObj = r.ObjectiveValue;
                            hasFullIncumbent = true;
                        }
                    }
                }
                const bwdGap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                const ubSec = Number.isFinite(curUb) && curUb > 1 ? (curUb + penalty) / 86400 : NaN;
                const band0Tight = Boolean(
                    usedBand0 && Number.isFinite(band0Obj) && band0Obj > 1
                    && Number.isFinite(ubSec) && ubSec > 1
                    && (ubSec - band0Obj) / ubSec <= 0.0025
                    && (fullM === 2 || (earlySolvedSet && earlySolvedGap <= 0.001))
                    && (band0Obj - fullBestObj) / band0Obj <= 0.001,
                );
                if (hasFullIncumbent && bwdGap > 0.0015 && !band0Tight) {
                    const sweepStartObj = fullBestObj;
                    const firstRes = runFullStage(fullM - 1, true, true);
                    let anyLateImproved = firstRes.improved;
                    if (firstRes.done) {
                        stoppedEarly = true;
                    } else {
                        let anyEarlierImproved = false;
                        for (let k = fullM - 2; k >= 0; k--) {
                            if (!anyLateImproved && earlySolvedSet?.has(k) && earlySolvedGap <= 0.001) continue;
                            const res = runFullStage(k, true, true);
                            if (res.improved) { anyEarlierImproved = true; if (!earlySolvedSet?.has(k)) anyLateImproved = true; }
                            if (res.done) { stoppedEarly = true; break; }
                        }
                        if (!stoppedEarly && anyEarlierImproved && fullM >= 2) {
                            if (runFullStage(fullM - 1, true, true).done) stoppedEarly = true;
                        }
                        const postBwdGap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                        if (!stoppedEarly && anyEarlierImproved && postBwdGap > 0.003
                            && (fullBestObj - sweepStartObj) / Math.max(1, fullBestObj) > 0.002) {
                            let imp2 = false;
                            for (let k = fullM - 2; k >= 0; k--) {
                                const res = runFullStage(k, true, true);
                                if (res.improved) imp2 = true;
                                if (res.done) { stoppedEarly = true; break; }
                            }
                            if (!stoppedEarly && imp2 && fullM >= 2) {
                                runFullStage(fullM - 1, true, true);
                            }
                        }
                    }
                }
            }
            const skipSweeps = Boolean(useBackwardRelax);
            for (let idx = 0; !stoppedEarly && !skipSweeps && idx < sweep1Order.length; idx++) {
                if (runFullStage(sweep1Order[idx], idx >= 1, false).done) {
                    stoppedEarly = true;
                    break;
                }
            }
            const sweep1Gap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
            const rushDaysForSweep2 = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
            if (!stoppedEarly && !skipSweeps && fullM >= 2 && !(sweep1Gap <= 0.006)) {
                let sweep2Improved = false;
                for (let s = fullM - 2; s >= 0; s--) {
                    const res = runFullStage(s, true, true);
                    if (res.improved) sweep2Improved = true;
                    if (res.done) { stoppedEarly = true; break; }
                }
                if (!stoppedEarly && sweep2Improved) {
                    runFullStage(fullM - 1, true, true);
                }
            }
            const curGapNow = () => curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
            const postSweep2Gap = curGapNow();
            const lnsThresh = useBackwardRelax ? 0.005 : 0.0018;
            if (!stoppedEarly && hasFullIncumbent && fullM >= 3 && postSweep2Gap >= lnsThresh) {
                const runLnsWin = (win, maxIters) => {
                    const built = buildPrunedFullSubProb(new Set(win));
                    let subProb = built ? built.subProb : fixFullUnits(new Set(win));
                    const warmVec = built ? built.warmSub : fullVals;
                    const lnsOpts = {
                        mip_rel_gap: 0.0005,
                        mip_max_nodes: useBackwardRelax ? 64 : 128,
                        mip_heuristic_effort: 0.25,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mipIterations: maxIters,
                    };
                    let r = solveWithIncumbent(highs, subProb, lnsOpts, warmVec, true);
                    if (built && (!r.Columns || !Number.isFinite(r.ObjectiveValue))) {
                        subProb = fixFullUnits(new Set(win));
                        r = solveWithIncumbent(highs, subProb, lnsOpts, fullVals, true);
                    }
                    if (r.Columns && Number.isFinite(r.ObjectiveValue) && r.ObjectiveValue > fullBestObj + 1e-4) {
                        fullBestObj = r.ObjectiveValue;
                        fullVals = mapSubToFullVals(subProb, r);
                        hasFullIncumbent = true;
                        return true;
                    }
                    return false;
                };
                const lnsWindows = useBackwardRelax
                    ? [[fullM - 2, fullM - 1], [0, 1]]
                    : [[fullM - 2, fullM - 1], [0, 1], ...(fullM >= 4 ? [[fullM - 3, fullM - 2]] : [])];
                const lnsIters = useBackwardRelax ? 40000 : 80000;
                let lnsImproved = false;
                for (const win of lnsWindows) {
                    if (curGapNow() < 0.0018) break;
                    if (runLnsWin(win, lnsIters)) lnsImproved = true;
                }
                if (lnsImproved && curGapNow() >= 0.0018) {
                    const postOrder = [];
                    for (let s = fullM - 2; s >= 0; s--) postOrder.push(s);
                    postOrder.push(fullM - 1);
                    for (const s of postOrder) {
                        const res = runFullStage(s, true, true);
                        if (res.done || curGapNow() < 0.0018) break;
                    }
                }
            }

            if (hasFullIncumbent && (!decoded || fullBestObj > decoded.objective_coins / 86400 + 1e-4)) {
                try {
                    const ubBound = Number.isFinite(curUb) ? (curUb + penalty) / 86400 : fullBestObj;
                    const dec = repairExactUnits(fullExactTrialJson, fullJointProb, fullVals, ubBound, jointStages.length, true, fullBestObj);
                    if (dec && (!decoded || dec.objective_coins > decoded.objective_coins + 1)) {
                        decoded = dec;
                    }
                } catch (_) { /* keep existing decoded */ }
            }
        }
    }

    if (isRoster && !decoded) {
        decoded = await solveJointStages(jointStages, 0, 1024, 0, true, 250000);
    }

    if (isRoster && ercJointHitNodeLimit && fullJointProb?.lp && decoded) {
        const penaltyNow = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;
        const realizedNow = decoded.objective_coins - penaltyNow;
        const ubNow = rosterLagUb != null ? Math.max(realizedNow, rosterLagUb) : (decoded.upper_bound_coins - penaltyNow);
        const curGapNow = ubNow > 1 ? (ubNow - realizedNow) / ubNow : 0;
        if (curGapNow >= 0.001 && curGapNow < 0.005) {
            try {
                const ercUb2 = economicRecipeCounts(highs, { ...fullJointProb, production_only: true }, {
                    input: cleanBase,
                    maxNodes: 128,
                    multiStageTight: true,
                    lastStageOnly: false,
                    lastStagesCount: 2,
                    mipHeuristicEffort: 0,
                    mipRelGap: 1e-5,
                    allowContinuousWorkshops: true,
                });
                if (Number.isFinite(ercUb2?.upper)) {
                    const ercUb2Coins = ercUb2.upper * 86400 - penaltyNow;
                    if (Number.isFinite(ercUb2Coins) && (rosterLagUb == null || ercUb2Coins < rosterLagUb)) {
                        rosterLagUb = ercUb2Coins;
                    }
                }
            } catch (_) { /* keep existing rosterLagUb */ }
        }
    }

    if (decoded) {
        const penalty = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;
        const realizedCoins = decoded.objective_coins - penalty;
        let upperBoundCoins = decoded.upper_bound_coins - penalty;
        if (rosterLagUb != null) {
            upperBoundCoins = Math.max(realizedCoins, rosterLagUb);
        } else if (Number.isFinite(zLpCoins) && zLpCoins < upperBoundCoins) {
            upperBoundCoins = Math.max(realizedCoins, zLpCoins);
        }
        const gap = upperBoundCoins > 1 ? Math.max(0, (upperBoundCoins - realizedCoins) / upperBoundCoins) : 0;
        const proven = Boolean(gap < 0.001 && Number.isFinite(upperBoundCoins));
        return {
            decoded,
            hasProcStage,
            tProc: hasProcStage ? lpTProc : 0,
            realizedCoins,
            upperBoundCoins,
            gap,
            proven,
            ercBgPromise,
            ercBgPenalty: penalty,
            zLpCoins,
        };
    }

    if (isRoster) {
        const fallbackBaselineCoins = (baselinePlans || []).reduce((s, p, i) => s + (p?.rate_per_second || 0) * 86400 * stageSpecs[i].days, 0);
        return {
            decoded: null,
            hasProcStage: false,
            tProc: 0,
            realizedCoins: 0,
            upperBoundCoins: computeRosterLagUb(fallbackBaselineCoins),
            gap: 1,
            proven: false,
        };
    }

    return null;

    return null;
}

export function finalizeSteadyStatePlan(pkg, highs, finalInput, fp, {
    toRv = finalInput?.home_level || finalInput?.e_mode_rv || MAX_HOME_LEVEL,
    beforeCoinsList = [],
    isRosterPlan = false,
    computeLpCeiling = false,
    alwaysRunning = true,
} = {}) {
    if (!fp?.success) return fp;
    const beforeCoins = new Set(beforeCoinsList);
    const fpFloors = (fp.priorities || [])
        .filter(p => p.target && p.target !== 'level_up' && p.target !== 'coins' && (p.per_second || 0) > 1e-9
            && (beforeCoins.has(p.target) || p.target === 'Wood Blocks' || p.target === 'Mineral Sand'))
        .map(p => [p.target, beforeCoins.has(p.target) ? p.per_second : p.per_second * 0.999]);
    const skipRosterFut = toRv < MAX_HOME_LEVEL && isRosterPlan && ((fpFloors.some(([n]) => n === 'Wood Blocks') && fpFloors.some(([n]) => n === 'Mineral Sand')) || !fpFloors.some(([n]) => n === 'Wood Blocks' || n === 'Mineral Sand'));
    let outFp = fp;
    if (toRv >= 17 && !skipRosterFut) {
        const nextFp = applyFutureRvProcessing(pkg, highs, finalInput, fp, toRv, fpFloors);
        if (nextFp !== fp) outFp = nextFp;
    }
    let rLp0;
    if (computeLpCeiling && typeof pkg?.exact_problem === 'function') {
        rLp0 = outFp.rate_per_second || 0;
        try {
            const p0InpJson = JSON.stringify({
                ...finalInput,
                always_running_recipes: alwaysRunning ? [] : undefined,
                compact_dispatch: true,
            });
            const p0StageJson = JSON.stringify({ floors: fpFloors });
            const p0 = typeof pkg?.exact_problem_csr === 'function'
                ? decodeCsrProblem(pkg.exact_problem_csr(p0InpJson, p0StageJson))
                : JSON.parse(pkg.exact_problem(p0InpJson, p0StageJson));
            const p0Target = p0?.csrLp || p0?.lp;
            if (p0Target) {
                const r0 = solveLpRelax(highs, p0Target, { mode: 'obj' });
                if (r0?.Status === 'Optimal' && Number.isFinite(r0.ObjectiveValue)) {
                    rLp0 = Math.max(rLp0, r0.ObjectiveValue);
                }
            }
        } catch (_) { /* ignore */ }
    }
    return {
        ...outFp,
        _finalized: true,
        _fpFloors: fpFloors,
        ...(Number.isFinite(rLp0) ? { _lpCeiling: rLp0 } : {}),
    };
}

export function applyFutureRvProcessing(pkg, highs, baseInput, fp, toRv, fpFloors = null) {
    if (!(toRv >= 17) || !LEVEL_UP_COSTS[toRv]?.items?.length || typeof pkg?.exact_problem !== 'function' || !fp?.success) {
        return fp;
    }
    const isRosterPlan = baseInput.aniimo === 'roster' || Boolean(baseInput.roster);
    const floors = fpFloors ?? (() => {
        const prios = baseInput.priorities || ['coins'];
        const coinsIdx = prios.indexOf('coins');
        const beforeCoins = new Set((coinsIdx >= 0 ? prios.slice(0, coinsIdx) : prios).filter(p => p && p !== 'level_up' && p !== 'coins'));
        return (fp.priorities || [])
            .filter(p => p.target && p.target !== 'level_up' && p.target !== 'coins' && (p.per_second || 0) > 1e-9
                && (beforeCoins.has(p.target) || p.target === 'Wood Blocks' || p.target === 'Mineral Sand'))
            .map(p => [p.target, beforeCoins.has(p.target) ? p.per_second : p.per_second * 0.999]);
    })();
    const paces = isRosterPlan ? [1 / 60, 1 / 120] : [1 / 30, 1 / 60, 1 / 120];
    const minRate = (fp.rate_per_second || 0) * 0.99;
    const itemsByName = typeof pkg.get_all_items === 'function'
        ? new Map(JSON.parse(pkg.get_all_items()).map(it => [it.name, it]))
        : null;
    const needSet = new Set(LEVEL_UP_COSTS[toRv].items.map(([n]) => n));
    const fullFallbacks = [];
    for (const pace of paces) {
        try {
            const futInput = {
                ...baseInput,
                always_running_recipes: baseInput.always_running ? [] : undefined,
                compact_dispatch: true,
                relax_pair_coverage: true,
                ...(!isRosterPlan ? { prune_slower_electric: true } : {}),
                level_up_preview: null,
                level_up: { cost: LEVEL_UP_COSTS[toRv].items, stock: [], no_sell_stock: true, fixed_pace: pace },
            };
            const futInpJson = JSON.stringify(futInput);
            const futStageJson = JSON.stringify({ pace, floors });
            const futProb = JSON.parse(pkg.exact_problem(futInpJson, futStageJson));
            if (!futProb?.lp) continue;
            const solveFutCandidate = (candInpJson, candProb, tightGap = false) => {
                const runOnce = (inpJson, prob) => {
                    const futSol = solveLp(highs, prob, {
                        mip_rel_gap: tightGap ? (isRosterPlan ? 0.002 : 0.0005) : (isRosterPlan ? 0.005 : 0.002),
                        mip_max_nodes: isRosterPlan ? 64 : 256,
                        mip_heuristic_effort: 0.15,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        minDual: minRate - 1e-5,
                        ...(isRosterPlan ? { mip_allow_cut_separation_at_nodes: false, mipIterations: tightGap ? 60000 : 45000 } : {}),
                    });
                    if (!futSol) return { plan: null, usedRelax: false };
                    if ((futSol.objective || 0) < minRate - 1e-6) return { plan: null, usedRelax: false };
                    const futPlan = JSON.parse(pkg.exact_plan(inpJson, futStageJson, JSON.stringify({
                        values: futSol.values,
                        proven: futSol.proven,
                        bound: Number.isFinite(futSol.upper) ? futSol.upper : futSol.objective,
                    })));
                    if (futPlan?.success && (futPlan.rate_per_second || 0) >= minRate) {
                        return { plan: futPlan, usedRelax: false };
                    }
                    return { plan: null, usedRelax: !futPlan?.success };
                };
                const first = runOnce(candInpJson, candProb);
                if (first.plan) return first.plan;
                if (first.usedRelax) {
                    const exactInpJson = JSON.stringify({ ...JSON.parse(candInpJson), relax_pair_coverage: false, ...(!isRosterPlan ? { relax_env_coverage: true } : {}) });
                    const exactProb = JSON.parse(pkg.exact_problem(exactInpJson, futStageJson));
                    if (exactProb?.lp) {
                        const second = runOnce(exactInpJson, exactProb);
                        if (second.plan) return second.plan;
                    }
                }
                return null;
            };
            if (!isRosterPlan) {
                const lpSol = solveLpRelax(highs, futProb.lp, { mode: 'obj' });
                if (lpSol?.Status !== 'Optimal') continue;
                if (Number.isFinite(lpSol.ObjectiveValue) && lpSol.ObjectiveValue < minRate - 1e-6) continue;
            }
            if (isRosterPlan && itemsByName) {
                const lpSol = solveLpRelax(highs, futProb.lp, { mode: 'primalNonzero' });
                if (lpSol?.Status !== 'Optimal') continue;
                if (Number.isFinite(lpSol.ObjectiveValue) && lpSol.ObjectiveValue < minRate - 1e-6) continue;
                const keepSet = new Set();
                for (const rt of fp.roster_routes || []) {
                    if (rt?.item) keepSet.add(rt.item);
                }
                for (const s of fp.coin_items || []) {
                    if (s.status === 'producing' && s.item_name) keepSet.add(s.item_name);
                }
                for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                    if (!((col?.Primal || 0) > 1e-9)) continue;
                    const idx = Number(colName.slice(1));
                    const k = futProb.variable_keys?.[idx];
                    if (!k || (!k.startsWith('rate:') && !k.startsWith('units:'))) continue;
                    const base = k.slice(k.indexOf(':') + 1).replace(/#\d+$/, '').split('__')[0];
                    if (base) keepSet.add(base);
                }
                for (const [n] of LEVEL_UP_COSTS[toRv].items) keepSet.add(n);
                for (const [n] of floors || []) keepSet.add(n);
                for (const n of Object.keys(baseInput.season_crop_minimums || {})) keepSet.add(n);
                const q = [...keepSet];
                while (q.length) {
                    const cur = q.shift();
                    const mats = itemsByName.get(cur)?.raw_materials;
                    const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                    for (const m of matList) {
                        const b = m.split('#')[0];
                        if (b && !keepSet.has(b)) { keepSet.add(b); q.push(b); }
                    }
                }
                // Zero out suggested reserve members that are completely inactive in both fp and lpSol
                // (preserving exact member indices) to shrink screening and exact-WorkPost MIPs.
                let futInputActive = futInput;
                const origFutMembers = futInput.roster?.members;
                if (Array.isArray(origFutMembers) && origFutMembers.some(m => m?.suggested)) {
                    const activeM = new Set();
                    const markM = (k) => {
                        let m;
                        if ((m = /(?:^|:)owned:(\d+)$/.exec(k))) activeM.add(Number(m[1]));
                        if ((m = /__byowned:(\d+)(?:#|$|__)/.exec(k))) activeM.add(Number(m[1]));
                        if ((m = /:post:[^:]+:(\d+)$/.exec(k))) activeM.add(Number(m[1]));
                        if ((m = /:route:.*:(\d+)$/.exec(k))) activeM.add(Number(m[1]));
                        if ((m = /(?:^|:)active:(\d+)$/.exec(k))) activeM.add(Number(m[1]));
                    };
                    for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                        if ((col?.Primal || 0) > 1e-8) markM(futProb.variable_keys?.[Number(colName.slice(1))] || '');
                    }
                    for (const rt of fp.roster_routes || []) {
                        if (rt?.member != null) activeM.add(Number(rt.member));
                    }
                    if (fp.comparison_seed?.keys?.length && fp.comparison_seed?.values?.length) {
                        for (let i = 0; i < fp.comparison_seed.keys.length; i++) {
                            if ((fp.comparison_seed.values[i] ?? 0) > 1e-8) markM(fp.comparison_seed.keys[i] || '');
                        }
                    }
                    if (activeM.size > 0) {
                        const hasInactive = origFutMembers.some((m, idx) => m?.suggested && !activeM.has(idx));
                        if (hasInactive) {
                            futInputActive = {
                                ...futInput,
                                roster: {
                                    ...futInput.roster,
                                    members: origFutMembers.map((m, idx) => (m?.suggested && !activeM.has(idx) ? { ...m, count: 0 } : m)),
                                },
                            };
                        }
                    }
                }
                // Screen infeasibility / upper bound FIRST with a strict relaxation (`relax_work_posts` + `relax_crew_units`)
                // tightened via LP reduced-cost fixing. Only run exact-WorkPost MIP if the relaxed MIP actually finds >= minRate.
                const isLargeFutRoster = (futInput.roster?.members?.length ?? 0) >= 30;
                const relaxScreenInp = JSON.stringify({
                    ...futInputActive,
                    relax_work_posts: true,
                    relax_crew_units: true,
                    ...(isLargeFutRoster ? { relax_env_coverage: true } : {}),
                });
                const relaxScreenProb = JSON.parse(pkg.exact_problem(relaxScreenInp, futStageJson));
                if (relaxScreenProb?.lp) {
                    const relaxRcf = resourceBoundsFromFloor(highs, relaxScreenProb, minRate);
                    if (relaxRcf?.provenBelow) continue;
                    const screenTarget = relaxRcf?.pricedColumns > 0 ? relaxRcf.problem : relaxScreenProb;
                    const rawRelax = solveWithIncumbent(highs, screenTarget, planSearchOptions({
                        mip_rel_gap: 0.005,
                        mip_max_nodes: 12,
                        mip_heuristic_effort: 0.1,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mip_allow_cut_separation_at_nodes: false,
                        primal_feasibility_tolerance: 1e-7,
                        mipIterations: 16000,
                        minDual: minRate - 1e-5,
                    }));
                    if (rawRelax?.Status === 'Infeasible') continue;
                    const relaxUb = Number.isFinite(rawRelax?.UpperBound)
                        ? rawRelax.UpperBound
                        : (rawRelax?.Status === 'Optimal' && Number.isFinite(rawRelax?.ObjectiveValue) ? rawRelax.ObjectiveValue : Infinity);
                    if (relaxUb < minRate - 1e-6) continue;
                    if (!Number.isFinite(rawRelax?.ObjectiveValue) || !rawRelax?.Columns || rawRelax.ObjectiveValue < minRate - 1e-6) {
                        continue;
                    }
                    // Relaxed MIP found >= minRate; seed a focused exact-WorkPost MIP from its active recipes + fp baseline.
                    const relaxVals = columnValues(relaxScreenProb, rawRelax);
                    const rKeep = new Set(keepSet);
                    for (let vi = 0; vi < relaxScreenProb.variable_keys.length; vi++) {
                        if ((relaxVals[vi] ?? 0) <= 1e-8) continue;
                        const k = relaxScreenProb.variable_keys[vi];
                        if (!k || (!k.startsWith('rate:') && !k.startsWith('units:'))) continue;
                        const base = k.slice(k.indexOf(':') + 1).replace(/#\d+$/, '').split('__')[0];
                        if (base) rKeep.add(base);
                    }
                    const rq = [...rKeep];
                    while (rq.length) {
                        const cur = rq.shift();
                        const mats = itemsByName.get(cur)?.raw_materials;
                        const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                        for (const m of matList) {
                            const b = m.split('#')[0];
                            if (b && !rKeep.has(b)) { rKeep.add(b); rq.push(b); }
                        }
                    }
                    const rPrunedInpJson = JSON.stringify({
                        ...futInputActive,
                        include_recipes: [...rKeep],
                    });
                    const rPrunedProb = JSON.parse(pkg.exact_problem(rPrunedInpJson, futStageJson));
                    if (rPrunedProb?.lp) {
                        const rPrunedRcf = resourceBoundsFromFloor(highs, rPrunedProb, minRate);
                        if (!rPrunedRcf?.provenBelow) {
                            const rTarget = rPrunedRcf?.pricedColumns > 0 ? rPrunedRcf.problem : rPrunedProb;
                            const rPrunedRes = solveFutCandidate(rPrunedInpJson, rTarget, true);
                            if (rPrunedRes) return rPrunedRes;
                        }
                        if (isLargeFutRoster && (futProb.variables || 0) > 4000) continue;
                    }
                    fullFallbacks.push({ futInpJson, futProb, solveFutCandidate });
                    continue;
                }
                const prunedInpJson = JSON.stringify({
                    ...futInput,
                    include_recipes: [...keepSet],
                });
                const prunedProb = JSON.parse(pkg.exact_problem(prunedInpJson, futStageJson));
                if (prunedProb?.lp) {
                    const prunedRes = solveFutCandidate(prunedInpJson, prunedProb, true);
                    if (prunedRes) return prunedRes;
                }
                fullFallbacks.push({ futInpJson, futProb, solveFutCandidate });
                continue;
            }
            const fullRes = solveFutCandidate(futInpJson, futProb);
            if (fullRes) return fullRes;
        } catch (_) { /* try slower pace or keep baseline */ }
    }
    for (const { futInpJson, futProb, solveFutCandidate } of fullFallbacks) {
        try {
            let candProb = futProb;
            const rcf = resourceBoundsFromFloor(highs, futProb, minRate);
            if (rcf?.provenBelow) continue;
            if (rcf?.intPriced > 0) candProb = rcf.problem;
            const fullRes = solveFutCandidate(futInpJson, candProb);
            if (fullRes) return fullRes;
        } catch (_) { /* try next fallback */ }
    }
    return fp;
}

export const NO_REPLANT_SWITCHABLE = new Set([
    'Carousel Mill', 'Crafting Table', 'Claw Game Cooker', 'Jukebox Dryer',
    'Simmering Pot', 'Phonolfactory Table', 'Bouncy Brew Keg', 'Blazing Stove',
    'Pickling Jar', 'Joy Wheel Loom', 'Dance Pad Polisher', 'Aniipod Maker',
    'Woodworking Bench', 'Chimney Kiln', 'Mine', 'Starfall Hammock',
]);

function cleanRecipeName(raw) {
    return String(raw || '')
        .replace(/~.*$/, '')
        .replace(/(__by(?:owned:\d+|reserve:[^#]+|\d+)|__electric\d*|__uncovered).*$/g, '')
        .split('#')[0];
}

export const MICRO_MIN_MOMENT_GAIN_RATIO = 0.003;

export function augmentLpWithMultiPhaseControl(prob, itemsByName, { numPhases = 2, noReplant = true, switchPenalty = 1e-6, lockFacilities = null } = {}) {
    const K = Math.max(2, Math.round(numPhases || 2));
    const unitGroups = new Map();
    const rateGroups = new Map();
    const lockSet = lockFacilities instanceof Set
        ? lockFacilities
        : (Array.isArray(lockFacilities) && lockFacilities.length ? new Set(lockFacilities) : null);
    const keys = prob?.variable_keys || [];
    for (let v = 0; v < keys.length; v++) {
        const key = keys[v];
        if (!key) continue;
        const m = /^s(\d+):(units|rate):(.+)$/.exec(key);
        if (!m) continue;
        const sIdx = Number(m[1]);
        if (sIdx < 0 || sIdx >= K) continue;
        const kind = m[2];
        const rawRest = m[3];
        const recipeKey = cleanRecipeName(rawRest);
        const obj = itemsByName?.get(recipeKey) ?? (recipeKey.startsWith('quick_') ? itemsByName?.get(recipeKey.slice(6)) : null);
        const fac = obj?.facility ?? 'Unknown';
        if (kind === 'units') {
            const gk = `${fac}|${recipeKey}`;
            if (!unitGroups.has(gk)) unitGroups.set(gk, { fac, byS: Array.from({ length: K }, () => []) });
            unitGroups.get(gk).byS[sIdx].push(v);
        } else if (lockSet?.has(fac)) {
            const gk = `${fac}|${rawRest}`;
            if (!rateGroups.has(gk)) rateGroups.set(gk, { fac, byS: Array.from({ length: K }, () => []) });
            rateGroups.get(gk).byS[sIdx].push(v);
        }
    }

    let nextVar = prob.variables;
    const objTerms = [];
    const newCons = [];
    const newBounds = [];
    let conIdx = 0;

    for (const g of unitGroups.values()) {
        const locked = (noReplant && !NO_REPLANT_SWITCHABLE.has(g.fac)) || lockSet?.has(g.fac);
        for (let t = 1; t < K; t++) {
            const prev = g.byS[t - 1];
            const cur = g.byS[t];
            if (!prev.length && !cur.length) continue;
            const terms = [];
            for (const v of cur) terms.push(`+ 1 x${v}`);
            for (const v of prev) terms.push(`- 1 x${v}`);
            if (locked) {
                newCons.push(` sw_lock_${conIdx++}: ${terms.join(' ')} = 0`);
            } else {
                const xp = nextVar++;
                const xm = nextVar++;
                newBounds.push(` 0 <= x${xp} <= 1000`, ` 0 <= x${xm} <= 1000`);
                newCons.push(` sw_diff_${conIdx++}: ${terms.join(' ')} - 1 x${xp} + 1 x${xm} = 0`);
                if (switchPenalty > 0) objTerms.push(`- ${switchPenalty} x${xp} - ${switchPenalty} x${xm}`);
            }
        }
    }

    for (const g of rateGroups.values()) {
        for (let t = 1; t < K; t++) {
            const prev = g.byS[t - 1];
            const cur = g.byS[t];
            if (!prev.length && !cur.length) continue;
            const terms = [];
            for (const v of cur) terms.push(`+ 1 x${v}`);
            for (const v of prev) terms.push(`- 1 x${v}`);
            newCons.push(` sw_rlock_${conIdx++}: ${terms.join(' ')} = 0`);
        }
    }

    let lp = prob.lp;
    if (objTerms.length > 0) {
        const subjIdx = lp.indexOf('\nSubject To\n');
        if (subjIdx >= 0) lp = lp.slice(0, subjIdx) + ' ' + objTerms.join(' ') + lp.slice(subjIdx);
    }
    if (newCons.length > 0) {
        const bndIdx = lp.indexOf('\nBounds\n');
        if (bndIdx >= 0) lp = lp.slice(0, bndIdx) + '\n' + newCons.join('\n') + lp.slice(bndIdx);
    }
    if (newBounds.length > 0) {
        let genIdx = lp.indexOf('\nGeneral\n');
        if (genIdx < 0) genIdx = lp.indexOf('\nEnd');
        if (genIdx >= 0) lp = lp.slice(0, genIdx) + '\n' + newBounds.join('\n') + lp.slice(genIdx);
    }
    return lp;
}

export function augmentLpWith2PhaseControl(prob, itemsByName, { noReplant = true, switchPenalty = 1e-6, lockFacilities = null } = {}) {
    return augmentLpWithMultiPhaseControl(prob, itemsByName, { numPhases: 2, noReplant, switchPenalty, lockFacilities });
}

export function computePhaseTransitionSwitches(phase0Plan, phase1Plan, afterDays, { existingWorkshopSwitches = [], excludeFacilities = null, phaseIndex = 1 } = {}) {
    const excludeSet = excludeFacilities instanceof Set
        ? excludeFacilities
        : (Array.isArray(excludeFacilities) && excludeFacilities.length ? new Set(excludeFacilities) : null);
    const mapFor = (pl) => {
        const m = new Map();
        const elecByKey = new Map();
        for (const row of pl?.coin_items || []) {
            if (row.status !== 'producing' || !row.item_name || !row.facility) continue;
            const u = Math.round(row.facility_count ?? row.units ?? 0);
            if (u <= 0) continue;
            const k = `${row.facility}\0${row.item_name}`;
            m.set(k, (m.get(k) || 0) + u);
            if (row.electric_level != null) elecByKey.set(k, true);
        }
        return { counts: m, elecByKey };
    };
    const { counts: m0 } = mapFor(phase0Plan);
    const { counts: m1, elecByKey: elec1 } = mapFor(phase1Plan);
    const allFacs = new Set([...m0.keys(), ...m1.keys()].map(k => k.split('\0')[0]));
    const afterHours = Math.max(1, Math.round((afterDays || 0) * 24));
    const switches = [];

    for (const facility of [...allFacs].sort()) {
        if (excludeSet?.has(facility)) continue;
        const items = new Set([...m0.keys(), ...m1.keys()].filter(k => k.startsWith(facility + '\0')).map(k => k.split('\0')[1]));
        let unchangedTotal = 0;
        const decreases = [];
        const increases = [];
        for (const item of [...items].sort()) {
            const u0 = m0.get(`${facility}\0${item}`) || 0;
            const u1 = m1.get(`${facility}\0${item}`) || 0;
            unchangedTotal += Math.min(u0, u1);
            if (u0 > u1) decreases.push({ item, rem: u0 - u1 });
            else if (u1 > u0) increases.push({ item, rem: u1 - u0 });
        }
        let nextSlot = unchangedTotal + 1;
        let i = 0, j = 0;
        while (i < decreases.length && j < increases.length) {
            const take = Math.min(decreases[i].rem, increases[j].rem);
            const toItem = increases[j].item;
            switches.push({
                afterDays,
                afterHours,
                facility,
                buildingNum: take === 1 ? nextSlot++ : 0,
                count: take,
                fromItem: decreases[i].item,
                toItem,
                toElectric: !!elec1.get(`${facility}\0${toItem}`),
                phaseIndex,
                microPhase: true,
                recurringDaily: false,
            });
            if (take > 1) nextSlot += take;
            decreases[i].rem -= take;
            increases[j].rem -= take;
            if (decreases[i].rem === 0) i++;
            if (increases[j].rem === 0) j++;
        }
        while (i < decreases.length) {
            const take = decreases[i].rem;
            switches.push({
                afterDays,
                afterHours,
                facility,
                buildingNum: take === 1 ? nextSlot++ : 0,
                count: take,
                fromItem: decreases[i].item,
                toItem: null,
                phaseIndex,
                microPhase: true,
                recurringDaily: false,
            });
            if (take > 1) nextSlot += take;
            i++;
        }
        while (j < increases.length) {
            const take = increases[j].rem;
            const toItem = increases[j].item;
            switches.push({
                afterDays,
                afterHours,
                facility,
                buildingNum: take === 1 ? nextSlot++ : 0,
                count: take,
                fromItem: null,
                toItem,
                toElectric: !!elec1.get(`${facility}\0${toItem}`),
                phaseIndex,
                microPhase: true,
                recurringDaily: false,
            });
            if (take > 1) nextSlot += take;
            j++;
        }
    }

    for (const sw of existingWorkshopSwitches || []) {
        switches.push({ ...sw });
    }
    return switches.sort((a, b) => a.afterHours - b.afterHours || a.facility.localeCompare(b.facility) || (a.buildingNum || 0) - (b.buildingNum || 0));
}

export function collapseRedundantPhases(phases, phaseDays, { excludeFacilities = null } = {}) {
    if (!Array.isArray(phases) || phases.length <= 1) {
        return { phases: phases || [], phaseDays: phaseDays || [] };
    }
    const outPhases = [phases[0]];
    const outDays = [phaseDays[0] || 0];
    for (let t = 1; t < phases.length; t++) {
        const sw = computePhaseTransitionSwitches(outPhases[outPhases.length - 1], phases[t], 1, { excludeFacilities });
        if (sw.length === 0) {
            const prevD = outDays[outDays.length - 1];
            const curD = phaseDays[t] || 0;
            const tot = prevD + curD;
            if (tot > 0) {
                const prevRate = outPhases[outPhases.length - 1]?.rate_per_second || 0;
                const curRate = phases[t]?.rate_per_second || 0;
                outPhases[outPhases.length - 1] = {
                    ...outPhases[outPhases.length - 1],
                    rate_per_second: (prevRate * prevD + curRate * curD) / tot,
                };
            }
            outDays[outDays.length - 1] = tot;
        } else {
            outPhases.push(phases[t]);
            outDays.push(phaseDays[t] || 0);
        }
    }
    return { phases: outPhases, phaseDays: outDays };
}

export function computeMultiPhaseSwitches(phases, phaseDays, { existingWorkshopSwitches = [], excludeFacilities = null } = {}) {
    const switches = [];
    let cumDays = 0;
    for (let t = 1; t < (phases?.length || 0); t++) {
        cumDays += phaseDays?.[t - 1] || 0;
        const boundarySw = computePhaseTransitionSwitches(phases[t - 1], phases[t], cumDays, {
            excludeFacilities,
            phaseIndex: t,
        });
        for (const sw of boundarySw) switches.push(sw);
    }
    for (const sw of existingWorkshopSwitches || []) {
        switches.push({ ...sw });
    }
    return switches.sort((a, b) => a.afterHours - b.afterHours || a.facility.localeCompare(b.facility) || (a.buildingNum || 0) - (b.buildingNum || 0));
}

function pruneFromSingleStageProbe(probeProb, probeSol, itemsByName, baselinePlan, {
    extraCount = 16,
    isRoster = false,
    ownedCount = Infinity,
    maxWorkersPerRecipe = 2,
    extraSeedItems = [],
} = {}) {
    const colPrimal = (v) => probeSol?.colPrimal ? (probeSol.colPrimal[v] ?? 0) : (probeSol?.Columns?.['x' + v]?.Primal ?? 0);
    const colDual = (v) => probeSol?.colDual ? (probeSol.colDual[v] ?? -1e9) : (probeSol?.Columns?.['x' + v]?.Dual ?? -1e9);

    const selected = new Set();
    const queue = [];
    const addRecipe = (rawName) => {
        const name = rawName ? cleanRecipeName(rawName) : '';
        if (!name || selected.has(name)) return;
        selected.add(name);
        queue.push(name);
        if (name.startsWith('quick_')) {
            const base = name.slice(6);
            if (base && !selected.has(base)) {
                selected.add(base);
                queue.push(base);
            }
        }
    };
    for (const s of extraSeedItems || []) addRecipe(s);
    for (const row of baselinePlan?.coin_items || []) {
        if (!row.status || row.status === 'producing') addRecipe(row.item_name);
    }
    for (const row of baselinePlan?.income_streams || []) addRecipe(row.name || row.item_name);
    for (const [name, vIdx] of probeProb.inventory_vars?.[0] || []) {
        if (colPrimal(vIdx) > 1e-6) addRecipe(name);
    }
    const rVars = probeProb.stage_recipe_vars?.[0] || [];
    const candidates = [];
    for (const [name, vIdx] of rVars) {
        const primal = colPrimal(vIdx);
        const dual = colDual(vIdx);
        if (primal > 1e-9) addRecipe(name);
        else if (isRoster || !name.includes('__uncovered')) candidates.push([name, dual]);
    }
    candidates.sort((a, b) => b[1] - a[1]);
    const seenBases = new Set();
    for (let i = 0; i < candidates.length && seenBases.size < extraCount; i++) {
        const base = cleanRecipeName(candidates[i][0]);
        if (seenBases.has(base)) continue;
        seenBases.add(base);
        addRecipe(base);
    }
    while (queue.length > 0 && itemsByName) {
        const cur = queue.shift();
        const obj = itemsByName.get(cur);
        if (!obj?.raw_materials) continue;
        const mats = Array.isArray(obj.raw_materials) ? obj.raw_materials : Object.keys(obj.raw_materials);
        for (const mat of mats) {
            if (itemsByName.has(mat)) addRecipe(mat);
        }
    }

    let variants = null;
    if (isRoster) {
        const selectedVariants = new Set();
        for (const rt of baselinePlan?.roster_routes || []) {
            if (rt?.item && rt.member != null) selectedVariants.add(`${rt.item}__by${rt.member}`);
        }
        const byBase = new Map();
        for (const [name, vIdx] of rVars) {
            const base = cleanRecipeName(name);
            if (!selected.has(base)) continue;
            const primal = colPrimal(vIdx);
            const dual = colDual(vIdx);
            const mMatch = name.match(/__by(\d+)$/);
            const isReserve = Boolean(mMatch && Number(mMatch[1]) >= ownedCount);
            if (primal > 1e-9 || isReserve || name.includes('__electric')) {
                selectedVariants.add(name);
            } else {
                if (!byBase.has(base)) byBase.set(base, []);
                byBase.get(base).push([name, dual]);
            }
        }
        for (const base of selected) {
            const list = byBase.get(base);
            if (!list?.length) continue;
            list.sort((a, b) => b[1] - a[1]);
            for (let i = 0; i < Math.min(maxWorkersPerRecipe, list.length); i++) {
                selectedVariants.add(list[i][0]);
            }
        }
        if (selectedVariants.size > 0) variants = [...selectedVariants];
    }

    return { recipes: [...selected], variants };
}

function mergeItemCosts(rvCost, carryOut, relax = 1 - 1e-5) {
    const map = new Map();
    for (const [k, v] of rvCost || []) {
        if (k !== 'coins' && v > 0) map.set(k, (map.get(k) || 0) + v);
    }
    for (const [k, v] of carryOut || []) {
        if (k !== 'coins' && v > 1e-5) map.set(k, (map.get(k) || 0) + v * relax);
    }
    return [...map.entries()];
}

async function refineStageWithMicromanagement({
    pkg,
    highs,
    stageSpec,
    carryIn,
    carryOut,
    basePlan,
    itemsByName,
    allBaseNames,
    noReplant = true,
    alwaysRunning = true,
    lockFacilities = null,
    isRoster = false,
    ownedCount = Infinity,
    canTrustBasePlan = false,
    routeFairShareCoins = 0,
    solveJointMip = null,
}) {
    const D = stageSpec.duration_days;
    if (!Number.isFinite(D) || D <= 0.2 || typeof pkg?.exact_multi_stage_problem !== 'function') {
        return { improved: false, deltaCoins: 0 };
    }
    const mergedCost = mergeItemCosts(stageSpec.rv_cost, carryOut);
    const initStock = (carryIn || []).filter(([k, v]) => k !== 'coins' && v > 1e-5);
    const relaxedFloors = (stageSpec.floors || []).map(([k, v]) => [k, v * 0.999]);
    const cleanStageInput = {
        ...stageSpec.input,
        compact_dispatch: true,
        level_up: null,
        level_up_preview: null,
    };
    const lockSet = lockFacilities instanceof Set
        ? lockFacilities
        : (Array.isArray(lockFacilities) && lockFacilities.length ? new Set(lockFacilities) : null);

    const runMip = async (prob, augLp, opts, incumbent = undefined) => {
        const targetProb = { lp: augLp, variables: prob.variables, variable_keys: prob.variable_keys, tiebreak: prob.tiebreak || [] };
        if (solveJointMip) {
            const pRes = await solveJointMip(targetProb, opts, incumbent);
            if (pRes) return pRes;
        }
        return solveLp(highs, targetProb, opts, incumbent);
    };

    // For custom rosters, solving directly with relax_work_posts: false on multi-phase MILPs
    // often hits Search limit / No solution due to coupled integer work-post variables.
    // Mirror solveJointMilpContinuous: solve with relax_work_posts: true first, then repair
    // exact integer work posts on the active recipe subset with :units: fixed (or zero-locked).
    const repairRosterExact = async (stagesArr, relaxedProb, relaxedSol, { numPhases, noReplantOverride, repairSwitchPenalty = 0 }) => {
        if (!relaxedProb?.variable_keys?.length || !relaxedSol?.values?.length) return null;
        const relaxedVals = relaxedSol.values;
        const K = stagesArr.length;
        const unitsByKey = new Map();
        const relaxByKey = new Map();
        for (let i = 0; i < relaxedProb.variable_keys.length; i++) {
            const k = relaxedProb.variable_keys[i];
            if (!k) continue;
            relaxByKey.set(k, relaxedVals[i] ?? 0);
            if (k.includes(':units:')) unitsByKey.set(k, Math.round(relaxedVals[i] ?? 0));
        }
        const activeStages = stagesArr.map((st, idx) => {
            const recs = new Set();
            const range = relaxedProb.stage_var_ranges?.[idx];
            if (range) {
                for (let v = range[0]; v < range[1]; v++) {
                    if ((relaxedVals[v] ?? 0) <= 1e-8) continue;
                    const vk = relaxedProb.variable_keys[v];
                    const mKey = vk && /^s\d+:(?:units|rate):(.+)$/.exec(vk);
                    if (mKey) {
                        const base = cleanRecipeName(mKey[1]);
                        if (base) recs.add(base);
                    }
                }
            }
            for (const [n] of st.rv_cost || []) recs.add(cleanRecipeName(n));
            for (const [n] of st.floors || []) recs.add(cleanRecipeName(n));
            for (const [n] of initStock) recs.add(cleanRecipeName(n));
            for (const n of Object.keys(st.input?.season_crop_minimums || {})) recs.add(cleanRecipeName(n));
            const q = [...recs];
            while (q.length && itemsByName) {
                const cur = q.shift();
                if (cur.startsWith('quick_')) {
                    const b = cur.slice(6);
                    if (b && !recs.has(b)) { recs.add(b); q.push(b); }
                }
                const mats = itemsByName.get(cur)?.raw_materials;
                const matList = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
                for (const m of matList) {
                    const b = cleanRecipeName(m);
                    if (b && itemsByName.has(b) && !recs.has(b)) { recs.add(b); q.push(b); }
                }
            }
            return {
                ...st,
                input: {
                    ...st.input,
                    relax_pair_coverage: false,
                    ...(recs.size > 0 ? { include_recipes: [...recs] } : {}),
                },
            };
        });
        const isLargeMicroRoster = isRoster && (cleanStageInput.roster?.members?.length ?? 0) >= 30;
        const exactPayload = JSON.stringify({ stages: activeStages, initial_stock: initStock, relax_work_posts: false, prune_dead_inventory: isLargeMicroRoster });
        const exactProb = JSON.parse(pkg.exact_multi_stage_problem(exactPayload));
        if (!exactProb?.lp || exactProb.variable_keys?.length !== exactProb.variables) return null;
        const baseExactLp = K >= 2
            ? augmentLpWithMultiPhaseControl(exactProb, itemsByName, {
                numPhases: K,
                noReplant: noReplantOverride,
                switchPenalty: repairSwitchPenalty,
                lockFacilities: lockSet,
            })
            : exactProb.lp;
        const genIdx = baseExactLp.indexOf('\nGeneral\n');
        const bndIdx = baseExactLp.indexOf('\nBounds\n');
        if (genIdx < 0 || bndIdx < 0 || bndIdx > genIdx) return null;
        const intSet = new Set(Array.from(baseExactLp.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
        const applyUnitBounds = (zeroOnly) => {
            const lines = baseExactLp.slice(bndIdx + 8, genIdx).split('\n').map(line => {
                const m = line.match(/\bx(\d+)\b/);
                if (!m) return line;
                const v = Number(m[1]);
                const k = exactProb.variable_keys[v];
                if (!intSet.has(v) || !k || !k.includes(':units:')) return line;
                const val = unitsByKey.get(k) ?? 0;
                if (zeroOnly) return val === 0 ? ` 0 <= x${v} <= 0` : line;
                return ` ${val} <= x${v} <= ${val}`;
            });
            return baseExactLp.slice(0, bndIdx + 8) + lines.join('\n') + baseExactLp.slice(genIdx);
        };
        let exactSol = await runMip(exactProb, applyUnitBounds(false), {
            mip_rel_gap: 0.001,
            mip_max_nodes: isLargeMicroRoster ? 48 : 256,
            mip_heuristic_effort: isLargeMicroRoster ? 0.2 : 0.3,
            mip_pscost_minreliable: 2,
            mip_heuristic_run_feasibility_jump: false,
            ...(isLargeMicroRoster ? { mip_allow_cut_separation_at_nodes: false } : {}),
            mipIterations: isLargeMicroRoster ? 25000 : 60000,
        });
        if (!exactSol && isLargeMicroRoster) {
            exactSol = await runMip(exactProb, applyUnitBounds(false), {
                mip_rel_gap: 0.001,
                mip_max_nodes: 48,
                mip_heuristic_effort: 0.2,
                mip_pscost_minreliable: 2,
                mip_heuristic_run_feasibility_jump: false,
                mipIterations: 30000,
            });
        }
        if (!exactSol) {
            const warmVec = exactProb.variable_keys.map(k => relaxByKey.get(k) ?? 0);
            exactSol = await runMip(exactProb, applyUnitBounds(true), {
                mip_rel_gap: 0.002,
                mip_max_nodes: 256,
                mip_heuristic_effort: 0.35,
                mip_pscost_minreliable: 2,
                mip_heuristic_run_feasibility_jump: false,
                mipIterations: 100000,
            }, warmVec);
        }
        if (!exactSol && !isRoster) {
            exactSol = await runMip(exactProb, baseExactLp, {
                mip_rel_gap: 0.002,
                mip_max_nodes: 128,
                mip_heuristic_effort: 0.35,
                mip_pscost_minreliable: 2,
                mip_heuristic_run_feasibility_jump: false,
                mipIterations: 80000,
            });
        }
        if (!exactSol) return null;
        const upperBound = Number.isFinite(relaxedSol.upper)
            ? relaxedSol.upper
            : (Number.isFinite(exactSol.upper) ? exactSol.upper : exactSol.objective);
        const upperIsPenalized = Number.isFinite(relaxedSol.upper)
            ? Boolean(relaxedSol.upperIsPenalized ?? true)
            : Number.isFinite(exactSol.upper);
        const dec = JSON.parse(pkg.exact_multi_stage_plans(exactPayload, JSON.stringify({
            values: exactSol.values,
            proven: Boolean(exactSol.proven && relaxedSol.proven),
            bound: upperBound,
        })));
        if (!dec?.success || dec.stages?.length < K) return null;
        return { dec, sol: exactSol, upperBound, upperIsPenalized, proven: Boolean(exactSol.proven && relaxedSol.proven) };
    };

    const isLargeMicroStage = isRoster && (cleanStageInput.roster?.members?.length ?? 0) >= 30;
    // 1. Single-stage fast LP ceiling probe (continuous LP is split-invariant, so 1 solve suffices!)
    const lpProbePayload = JSON.stringify({
        stages: [{
            ...stageSpec,
            floors: relaxedFloors,
            rv_cost: mergedCost,
            input: { ...cleanStageInput, always_running: false, always_running_recipes: [], relax_pair_coverage: true },
        }],
        initial_stock: initStock,
        relax_work_posts: isRoster,
        prune_dead_inventory: isLargeMicroStage,
    });
    const useCsr = typeof pkg?.exact_multi_stage_problem_csr === 'function';
    const lpProbeProb = useCsr
        ? decodeCsrProblem(pkg.exact_multi_stage_problem_csr(lpProbePayload))
        : JSON.parse(pkg.exact_multi_stage_problem(lpProbePayload));
    const lpTarget = lpProbeProb?.csrLp || lpProbeProb?.lp;
    if (!lpTarget) return { improved: false, deltaCoins: 0 };
    const lpProbeSol = solveLpRelax(highs, lpTarget, {
        mode: 'full',
        numVars: lpProbeProb.variables || 0,
        options: { simplex_strategy: 1 },
    });
    if (lpProbeSol?.Status !== 'Optimal' || !Number.isFinite(lpProbeSol.ObjectiveValue)) {
        return { improved: false, deltaCoins: 0 };
    }
    const lpCoins = lpProbeSol.ObjectiveValue * 86400;

    // Fast baseline estimate from existing stage plan; avoid redundant solves if LP can't even beat it by > 0.3%
    const minRatio = MICRO_MIN_MOMENT_GAIN_RATIO;
    const basePlanCoins = (basePlan?.rate_per_second || 0) * 86400 * D;
    const minGainPerMoment = (b) => Math.max(b, routeFairShareCoins || 0) * minRatio;
    if (canTrustBasePlan && !isRoster && basePlanCoins > 0 && lpCoins <= basePlanCoins + minGainPerMoment(basePlanCoins)) {
        return { improved: false, deltaCoins: 0 };
    }
    if (basePlanCoins > 0 && lpCoins <= basePlanCoins + minGainPerMoment(basePlanCoins)) {
        return { improved: false, deltaCoins: 0 };
    }

    // Prune recipe & variant set from the single LP probe
    const extraSeeds = [
        ...mergedCost.map(([n]) => n),
        ...initStock.map(([n]) => n),
        ...(stageSpec.floors || []).map(([n]) => n),
    ];
    const { recipes: keepRecipes, variants: keepVariants } = pruneFromSingleStageProbe(
        lpProbeProb,
        lpProbeSol,
        itemsByName,
        basePlan,
        { extraCount: isRoster ? 6 : 10, isRoster, ownedCount, maxWorkersPerRecipe: 1, extraSeedItems: extraSeeds },
    );
    const pruneOpts = {
        include_recipes: keepRecipes,
        ...(keepVariants?.length ? { include_variants: keepVariants } : {}),
    };

    // Determine an apples-to-apples 1-stage baseline net coins (0 switch moments)
    // under the exact same carryIn / mergedCost / compact_dispatch model so microNetGain is pure switching profit.
    // When canTrustBasePlan && !isRoster, basePlan from jointSolved already has exact carryIn/carryOut/compact_dispatch.
    let baseNet = basePlanCoins;
    const base1S0Map = new Map();
    const seedOnlyBase1 = canTrustBasePlan && isRoster && basePlanCoins > 0;
    const needBase1 = (!canTrustBasePlan || isRoster || !(basePlanCoins > 0));
    if (needBase1) {
        let checked = [];
        for (const row of basePlan?.coin_items || []) {
            if (row.status === 'producing' && row.item_name) checked.push(row.item_name);
        }
        checked = [...new Set(checked)];
        let base1Dec = null;
        const iters = (!seedOnlyBase1 && alwaysRunning) ? 2 : 1;
        for (let it = 0; it < iters; it++) {
            const baseStages = [{
                ...stageSpec,
                floors: relaxedFloors,
                rv_cost: mergedCost,
                input: {
                    ...cleanStageInput,
                    always_running: seedOnlyBase1 ? false : alwaysRunning,
                    always_running_recipes: (!seedOnlyBase1 && alwaysRunning) ? checked : [],
                    restrict_to_checked_recipes: false,
                    relax_pair_coverage: isRoster,
                    ...pruneOpts,
                },
            }];
            const p1 = JSON.stringify({
                stages: baseStages,
                initial_stock: initStock,
                relax_work_posts: isRoster,
                prune_dead_inventory: isLargeMicroStage,
            });
            const prob = JSON.parse(pkg.exact_multi_stage_problem(p1));
            if (!prob?.lp) break;
            let sol = await runMip(prob, prob.lp, seedOnlyBase1
                ? {
                    mip_rel_gap: 0.01,
                    mip_max_nodes: 24,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: false,
                    mipIterations: 20000,
                }
                : {
                    mip_rel_gap: isRoster ? 0.004 : 0.001,
                    mip_max_nodes: 256,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: false,
                    mipIterations: 80000,
                });
            if (!sol && seedOnlyBase1) {
                sol = await runMip(prob, prob.lp, {
                    mip_rel_gap: 0.02,
                    mip_max_nodes: 64,
                    mip_heuristic_effort: 0.4,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: true,
                    mipIterations: 40000,
                });
            }
            if (!sol) break;
            if (isRoster && prob.variable_keys?.length) {
                base1S0Map.clear();
                for (let vi = 0; vi < prob.variable_keys.length; vi++) {
                    const vk = prob.variable_keys[vi];
                    if (vk && vk.startsWith('s0:')) base1S0Map.set(vk.slice(3), sol.values[vi] ?? 0);
                }
            }
            if (seedOnlyBase1) break;
            let dec = null;
            if (isRoster) {
                const rep = await repairRosterExact(baseStages, prob, sol, { numPhases: 1, noReplantOverride: true, repairSwitchPenalty: 0 });
                dec = rep?.dec || null;
            } else {
                dec = JSON.parse(pkg.exact_multi_stage_plans(p1, JSON.stringify({
                    values: sol.values,
                    proven: sol.proven,
                    bound: Number.isFinite(sol.upper) ? sol.upper : sol.objective,
                })));
            }
            if (!dec?.success) break;
            base1Dec = dec;
            if (!alwaysRunning) break;
            const next = new Set(checked);
            let added = false;
            for (const row of dec.stages?.[0]?.coin_items || []) {
                if (row.status === 'producing' && !next.has(row.item_name)) {
                    next.add(row.item_name);
                    added = true;
                }
            }
            if (!added) break;
            checked = [...next];
        }
        if (base1Dec?.success && Number.isFinite(base1Dec.objective_coins)) {
            baseNet = Math.max(basePlanCoins, base1Dec.objective_coins);
        }
    }

    if (base1S0Map.size === 0 && basePlan?.comparison_seed?.keys?.length && basePlan?.comparison_seed?.values?.length) {
        const sKeys = basePlan.comparison_seed.keys;
        const sVals = basePlan.comparison_seed.values;
        for (let i = 0; i < sKeys.length; i++) {
            const k = sKeys[i];
            if (k && !k.startsWith('extra#') && !k.includes(':extra#')) {
                base1S0Map.set(k.replace(/^s\d+:/, ''), sVals[i] ?? 0);
            }
        }
    }

    if (!(baseNet > 0) || lpCoins <= baseNet + minGainPerMoment(baseNet)) {
        return { improved: false, deltaCoins: 0 };
    }

    // 2. Progressive multi-moment search with >= 20% phase spacing (K = 2 -> 3 -> 4 -> 5)
    //    and strict 0.3% moment-reduction rule: every additional switch moment must beat
    //    the best fewer-moment schedule by > 0.3% per added moment.
    //    Keep switchPenalty as a tiny tie-breaker so swapping multiple buildings at one moment
    //    is not artificially penalized or inflating optimality gaps.
    const switchPenalty = Math.max(0.005, (baseNet / 86400) * 1e-5);
    const isLargeMicroRosterScreen = isRoster && (cleanStageInput.roster?.members?.length ?? 0) >= 30;
    const screenOpts = (K) => ({
        mip_rel_gap: isRoster ? 0.004 : (K <= 2 ? 0.0025 : 0.003),
        mip_max_nodes: isLargeMicroRosterScreen ? (K <= 2 ? 32 : 24) : (isRoster ? (K <= 2 ? 96 : 64) : (K <= 2 ? 72 : 56)),
        mip_heuristic_effort: isLargeMicroRosterScreen ? 0.15 : 0.25,
        mip_pscost_minreliable: 2,
        mip_heuristic_run_feasibility_jump: false,
        ...(isLargeMicroRosterScreen ? { mip_allow_cut_separation_at_nodes: false } : {}),
        mipIterations: isLargeMicroRosterScreen ? (K <= 2 ? 24000 : 18000) : (isRoster ? (K <= 2 ? 70000 : 50000) : (K <= 2 ? 45000 : 35000)),
    });
    const usesPairRelax = (prob, vals) => Boolean(
        prob?.variable_keys?.some((k, i) => k && k.includes(':pair_relax:') && (vals?.[i] ?? 0) > 0.5)
    );

    const fixOtherPhaseInts = (lpStr, prob, vals, freePhaseIdx, noReplantMode = false) => {
        const genIdx = lpStr.indexOf('\nGeneral\n');
        const bndIdx = lpStr.indexOf('\nBounds\n');
        if (genIdx < 0 || bndIdx < 0 || bndIdx > genIdx) return lpStr;
        const intSet = new Set(Array.from(lpStr.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
        const lines = lpStr.slice(bndIdx + 8, genIdx).split('\n').map(line => {
            const m = line.match(/\bx(\d+)\b/);
            if (!m) return line;
            const v = Number(m[1]);
            if (!intSet.has(v)) return line;
            const k = prob.variable_keys[v];
            const pm = k && /^s(\d+):(units|rate):(.+)$/.exec(k);
            if (!pm) {
                const sm = k && /^s(\d+):/.exec(k);
                if (!sm || Number(sm[1]) === freePhaseIdx) return line;
                const val = Math.round(vals[v] ?? 0);
                return ` ${val} <= x${v} <= ${val}`;
            }
            if (Number(pm[1]) === freePhaseIdx) return line;
            // When noReplant is active, locked-facility units (Farmland/Woodland) are tied across
            // all phases by sw_lock equality constraints. Keep them unfixed during the Phase-0 sweep
            // so the solver can adjust the shared crop mix instead of deadlocking s0 == s1.
            if (noReplantMode && freePhaseIdx === 0 && pm[2] === 'units') {
                const recipeKey = cleanRecipeName(pm[3]);
                const obj = itemsByName?.get(recipeKey) ?? (recipeKey.startsWith('quick_') ? itemsByName?.get(recipeKey.slice(6)) : null);
                const fac = obj?.facility ?? 'Unknown';
                if (!NO_REPLANT_SWITCHABLE.has(fac) && !lockSet?.has(fac)) return line;
            }
            const val = Math.round(vals[v] ?? 0);
            return ` ${val} <= x${v} <= ${val}`;
        });
        return lpStr.slice(0, bndIdx + 8) + lines.join('\n') + lpStr.slice(genIdx);
    };

    const solveScheduleCandidate = async (fracs, {
        enforceP0AlwaysRunning = false,
        seedCheckedP0 = null,
        noReplantOverride = noReplant,
        pruneOverride = pruneOpts,
        warmByKey = null,
        minCoinsNeeded = 0,
        screenedObj = 0,
    } = {}) => {
        const K = fracs.length;
        const tag = fracs.map(f => String(Math.round(f * 100))).join('/');
        let checkedP0 = Array.isArray(seedCheckedP0) ? [...seedCheckedP0] : [];
        const iters = enforceP0AlwaysRunning ? 2 : 1;
        let lastDec = null;
        let lastMipGap = 0;
        let lastProven = false;
        let lastWarmByKey = null;
        let lastRelaxedCoins = 0;
        let prevIterObj = -Infinity;
        let prevIterUpper = Infinity;
        let prevIterUpperPenalized = false;
        for (let it = 0; it < iters; it++) {
            const mipStages = fracs.map((f, idx) => ({
                ...stageSpec,
                floors: relaxedFloors,
                duration_days: D * f,
                rv_cost: idx === K - 1 ? mergedCost : [],
                rv_and_upgrade_coins: idx === K - 1 ? (stageSpec.rv_and_upgrade_coins || 0) : 0,
                input: {
                    ...cleanStageInput,
                    always_running: enforceP0AlwaysRunning && idx === 0,
                    always_running_recipes: (enforceP0AlwaysRunning && idx === 0) ? checkedP0 : [],
                    restrict_to_checked_recipes: false,
                    relax_pair_coverage: true,
                    ...pruneOverride,
                },
            }));
            const mipPayload = JSON.stringify({ stages: mipStages, initial_stock: initStock, relax_work_posts: isRoster, prune_dead_inventory: isLargeMicroStage });
            const mipProb = JSON.parse(pkg.exact_multi_stage_problem(mipPayload));
            if (!mipProb?.lp) break;
            const augMipLp = augmentLpWithMultiPhaseControl(mipProb, itemsByName, {
                numPhases: K,
                noReplant: noReplantOverride,
                switchPenalty,
                lockFacilities: lockSet,
            });
            // Exact continuous LP screen (~15ms): skip infeasible splits or splits whose
            // LP relaxation ceiling cannot beat baseNet + required moment gain.
            const candLp = solveLpRelax(highs, augMipLp, { mode: 'obj', options: { simplex_strategy: 1 } });
            if (candLp?.Status === 'Infeasible') break;
            const minRequiredCoins = Math.max(
                baseNet + minGainPerMoment(baseNet) * Math.max(1, K - 1),
                minCoinsNeeded || 0,
            );
            if (candLp?.Status === 'Optimal' && Number.isFinite(candLp.ObjectiveValue)
                && candLp.ObjectiveValue * 86400 <= minRequiredCoins + 1e-3) {
                break;
            }
            const opts = enforceP0AlwaysRunning
                ? {
                    mip_rel_gap: isRoster ? 0.0025 : (K <= 2 ? 0.0025 : 0.0015),
                    mip_max_nodes: isRoster ? (K <= 2 ? 32 : 24) : 96,
                    mip_heuristic_effort: isRoster ? 0.15 : 0.25,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: false,
                    ...(isRoster ? { mip_allow_cut_separation_at_nodes: false } : {}),
                    mipIterations: isRoster ? (K <= 2 ? 24000 : 18000) : (K <= 2 ? 60000 : 75000),
                }
                : screenOpts(K);
            const warmVecFrom = (map) => (map && mipProb.variable_keys?.length
                ? mipProb.variable_keys.map(k => (k ? (map.get(k) ?? 0) : 0))
                : undefined);
            let mipSol = null;
            if (isRoster && (warmByKey?.size || base1S0Map.size) && mipProb.variable_keys?.length) {
                let curVals = warmByKey?.size
                    ? warmVecFrom(warmByKey)
                    : mipProb.variable_keys.map(k => {
                        const m = k && /^s\d+:(.+)$/.exec(k);
                        return m ? (base1S0Map.get(m[1]) ?? 0) : 0;
                    });
                const sweepOpts = enforceP0AlwaysRunning
                    ? {
                        mip_rel_gap: K <= 2 ? 0.003 : 0.004,
                        mip_max_nodes: K <= 2 ? 32 : 24,
                        mip_heuristic_effort: 0.15,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mip_allow_cut_separation_at_nodes: false,
                        mipIterations: K <= 2 ? 24000 : 16000,
                    }
                    : {
                        mip_rel_gap: isLargeMicroRosterScreen ? (K <= 2 ? 0.005 : 0.006) : (K <= 2 ? 0.0035 : 0.005),
                        mip_max_nodes: isLargeMicroRosterScreen ? (K <= 2 ? 16 : 12) : (K <= 2 ? 28 : 20),
                        mip_heuristic_effort: 0.15,
                        mip_pscost_minreliable: 2,
                        mip_heuristic_run_feasibility_jump: false,
                        mip_allow_cut_separation_at_nodes: false,
                        mipIterations: isLargeMicroRosterScreen ? (K <= 2 ? 12000 : 9000) : (K <= 2 ? 20000 : 14000),
                    };
                let bestSweep = null;
                let prevP0Obj = -Infinity;
                let firstP1Obj = -Infinity;
                if (enforceP0AlwaysRunning && warmByKey?.size) {
                    // During always_running verification, warmByKey already holds the winning phases;
                    // re-optimize Phase 0 under always_running first, then optionally polish Phase K-1.
                    const subLp = fixOtherPhaseInts(augMipLp, mipProb, curVals, 0, noReplantOverride);
                    const subSol = await runMip(mipProb, subLp, { ...sweepOpts, exactPureLpWarm: true }, curVals);
                    if (subSol) {
                        bestSweep = subSol;
                        curVals = subSol.values;
                        prevP0Obj = subSol.objective;
                    }
                } else {
                    for (let fp = K - 1; fp >= 0; fp--) {
                        const subLp = fixOtherPhaseInts(augMipLp, mipProb, curVals, fp, noReplantOverride);
                        const subSol = await runMip(mipProb, subLp, { ...sweepOpts, exactPureLpWarm: Boolean(bestSweep || warmByKey?.size) }, curVals);
                        if (subSol && (!bestSweep || subSol.objective > bestSweep.objective + 1e-6)) {
                            bestSweep = subSol;
                            curVals = subSol.values;
                            if (fp === K - 1) firstP1Obj = subSol.objective;
                            if (fp === 0) prevP0Obj = subSol.objective;
                        }
                    }
                }
                const matchedPrevIter = enforceP0AlwaysRunning && it > 0 && bestSweep
                    && Number.isFinite(prevIterObj) && bestSweep.objective >= prevIterObj - Math.max(1e-4, Math.abs(prevIterObj) * 0.0005);
                const p0MovedEnough = enforceP0AlwaysRunning || firstP1Obj === -Infinity || prevP0Obj > firstP1Obj * (isRoster ? 1.01 : 1.003);
                if (bestSweep && prevP0Obj > -Infinity && (K <= 2 || enforceP0AlwaysRunning) && !matchedPrevIter && p0MovedEnough) {
                    const skipPol = enforceP0AlwaysRunning && it > 0 && bestSweep.proven;
                    if (!skipPol) {
                        const polLp = fixOtherPhaseInts(augMipLp, mipProb, curVals, K - 1, noReplantOverride);
                        const polSol = await runMip(mipProb, polLp, { ...sweepOpts, exactPureLpWarm: true }, curVals);
                        if (polSol && polSol.objective > bestSweep.objective + 1e-6) {
                            bestSweep = polSol;
                            curVals = polSol.values;
                        }
                    }
                }
                // On iter 0 of always_running verification, check if bestSweep introduces new Phase-0
                // recipes directly from stage_recipe_vars[0] (works even with relax_pair_coverage/work_posts)
                // before spending time on jointSol + exact repair; if so, expand checkedP0 and jump to iter 1.
                if (enforceP0AlwaysRunning && it + 1 < iters && bestSweep?.values?.length) {
                    const nextP0 = new Set(checkedP0);
                    let addedP0 = false;
                    for (const [name, vIdx] of mipProb.stage_recipe_vars?.[0] || []) {
                        if ((bestSweep.values[vIdx] ?? 0) > 1e-6) {
                            const bn = cleanRecipeName(name);
                            if (bn && !nextP0.has(bn)) {
                                nextP0.add(bn);
                                addedP0 = true;
                            }
                        }
                    }
                    if (addedP0) {
                        checkedP0 = [...nextP0];
                        if (mipProb.variable_keys?.length) {
                            warmByKey = new Map();
                            for (let vi = 0; vi < mipProb.variable_keys.length; vi++) {
                                const vk = mipProb.variable_keys[vi];
                                if (vk) warmByKey.set(vk, bestSweep.values[vi] ?? 0);
                            }
                        }
                        continue;
                    }
                }
                const sweepGapToLp = bestSweep && lpCoins > 1e-6
                    ? Math.max(0, (lpCoins - bestSweep.objective * 86400) / lpCoins)
                    : 1;
                const sweepMissedGain = !bestSweep || bestSweep.objective * 86400 <= baseNet + minGainPerMoment(baseNet);
                const sweepMatchedScreen = Boolean(bestSweep) && enforceP0AlwaysRunning && screenedObj > 0
                    && bestSweep.objective >= screenedObj * 0.996;
                const tightDualPolish = sweepMatchedScreen && isRoster && K === 2
                    && D >= 15 && sweepGapToLp > 0.02 && (mipProb.variables || 0) <= 3600;
                const matchedScreened = sweepMatchedScreen && !tightDualPolish;
                // On iter > 0, if Phase-0 sweep already matched iter 0's jointSol objective, adding the
                // extra checkedP0 constraints did not degrade the solution; reuse iter 0's valid upper bound
                // instead of re-running the full joint MIP. Also skip joint polish on large roster models
                // when sweep already matched >= 99.6% of the screened objective (unless tightening a wide dual gap).
                const runJointPolish = !bestSweep
                    || (enforceP0AlwaysRunning && !matchedPrevIter && !matchedScreened && sweepGapToLp > 0.002)
                    || (K === 2 && noReplantOverride && sweepMissedGain && sweepGapToLp > 0.01 && (fracs[0] >= 0.7 || fracs[0] <= 0.3));
                if (runJointPolish) {
                    const largeRosterMip = isRoster && (mipProb.variables || 0) > 2200;
                    const jointOpts = enforceP0AlwaysRunning
                        ? (tightDualPolish
                            ? {
                                ...opts,
                                exactPureLpWarm: true,
                                mip_rel_gap: 0.009,
                                mip_max_nodes: 64,
                                mip_heuristic_effort: 0,
                                mip_pscost_minreliable: 2,
                                primal_feasibility_tolerance: 1e-7,
                                mip_feasibility_tolerance: 1e-7,
                                mipIterations: 60000,
                            }
                            : {
                                ...opts,
                                exactPureLpWarm: Boolean(bestSweep),
                                mip_max_nodes: largeRosterMip ? 32 : (K <= 2 ? 64 : 48),
                                mipIterations: largeRosterMip ? 25000 : (K <= 2 ? 45000 : 35000),
                            })
                        : { ...opts, exactPureLpWarm: Boolean(bestSweep), mip_max_nodes: 20, mipIterations: 14000 };
                    const jointSol = await runMip(mipProb, augMipLp, jointOpts, curVals);
                    if (jointSol && (!bestSweep || jointSol.objective >= bestSweep.objective - 1e-6)) {
                        mipSol = { ...jointSol, upperIsPenalized: Number.isFinite(jointSol.upper) };
                    } else if (bestSweep) {
                        mipSol = {
                            ...bestSweep,
                            proven: false,
                            upper: Number.isFinite(jointSol?.upper) ? jointSol.upper : (lpCoins / 86400),
                            upperIsPenalized: Number.isFinite(jointSol?.upper),
                        };
                    }
                } else {
                    const reusePrevUpper = matchedPrevIter && Number.isFinite(prevIterUpper);
                    mipSol = {
                        ...bestSweep,
                        proven: false,
                        upper: reusePrevUpper ? prevIterUpper : (lpCoins / 86400),
                        upperIsPenalized: reusePrevUpper ? prevIterUpperPenalized : false,
                    };
                }
            } else {
                const warmVec = warmVecFrom(warmByKey);
                const rawSol = await runMip(mipProb, augMipLp, opts, warmVec);
                if (rawSol) mipSol = { ...rawSol, upperIsPenalized: Number.isFinite(rawSol.upper) };
            }
            if (!mipSol) break;
            if (mipProb.variable_keys?.length && mipSol.values?.length) {
                lastWarmByKey = new Map();
                for (let vi = 0; vi < mipProb.variable_keys.length; vi++) {
                    const vk = mipProb.variable_keys[vi];
                    if (vk) lastWarmByKey.set(vk, mipSol.values[vi] ?? 0);
                }
            }
            if (isRoster && alwaysRunning && !enforceP0AlwaysRunning && false) {
                // During screening when always_running verification will run in Step 3, skip
                // redundant exact-WorkPost MIP repair on non-winning splits while keeping
                // exact-units warmByKey, active recipes/variants, and Phase-0 seeds intact.
                const sCoins = mipSol.objective * 86400;
                if (!(sCoins > baseNet + 1)) break;
                const seedP0Set = new Set();
                const activeRecs = new Set();
                const activeVars = new Set();
                for (let ph = 0; ph < K; ph++) {
                    for (const [rName, vIdx] of mipProb.stage_recipe_vars?.[ph] || []) {
                        if ((mipSol.values[vIdx] ?? 0) <= 1e-8) continue;
                        const bn = cleanRecipeName(rName);
                        if (bn) activeRecs.add(bn);
                        activeVars.add(rName);
                        if (ph === 0 && bn) seedP0Set.add(bn);
                    }
                }
                return {
                    tag,
                    fracs,
                    phases: null,
                    phaseDays: fracs.map(f => D * f),
                    moments: Math.max(1, K - 1),
                    coins: sCoins,
                    relaxedCoins: sCoins,
                    delta: sCoins - baseNet,
                    mipGap: 0,
                    proven: false,
                    noReplantUsed: noReplantOverride,
                    warmByKey: lastWarmByKey,
                    pruneUsed: pruneOverride,
                    seedP0: [...seedP0Set],
                    activeRecipes: [...activeRecs],
                    activeVariants: [...activeVars],
                };
            }
            let dec = null;
            let effUpper = Number.isFinite(mipSol.upper) ? mipSol.upper : mipSol.objective;
            let effUpperIsPenalized = Boolean(mipSol.upperIsPenalized ?? Number.isFinite(mipSol.upper));
            let effObj = mipSol.objective;
            let effProven = Boolean(mipSol.proven);
            if (isRoster || usesPairRelax(mipProb, mipSol.values)) {
                // Skip exact work-post / pair-coverage repair if even the relaxed solution cannot beat
                // baseNet or the strict minCoinsNeeded floor (repair can only tighten, never raise, objective).
                const repairFloor = Math.max(baseNet * 0.995, (minCoinsNeeded || 0) * 0.9999);
                if (Number.isFinite(mipSol.objective) && mipSol.objective * 86400 <= repairFloor) {
                    break;
                }
                const rep = await repairRosterExact(mipStages, mipProb, mipSol, {
                    numPhases: K,
                    noReplantOverride,
                    repairSwitchPenalty: switchPenalty,
                });
                if (!rep) break;
                dec = rep.dec;
                effObj = rep.sol.objective;
                effUpper = rep.upperBound;
                effUpperIsPenalized = Boolean(rep.upperIsPenalized);
                effProven = rep.proven;
            } else {
                dec = JSON.parse(pkg.exact_multi_stage_plans(mipPayload, JSON.stringify({
                    values: mipSol.values,
                    proven: mipSol.proven,
                    bound: effUpper,
                })));
            }
            if (!dec?.success || dec.stages?.length < K) break;
            lastDec = dec;
            lastRelaxedCoins = isRoster && Number.isFinite(mipSol.objective)
                ? Math.max(dec.objective_coins, mipSol.objective * 86400)
                : dec.objective_coins;
            const realObj = Number.isFinite(dec.objective_coins) ? (dec.objective_coins / 86400) : effObj;
            const lpBound = lpCoins / 86400;
            const gapFromLp = lpBound > 1e-9 && Number.isFinite(realObj)
                ? Math.max(0, (lpBound - realObj) / lpBound)
                : Infinity;
            const gapFromMip = Number.isFinite(effUpper) && effUpper > 1e-9
                ? (effUpperIsPenalized
                    ? Math.max(0, (effUpper - effObj) / Math.max(effUpper, realObj))
                    : Math.max(0, (effUpper - realObj) / effUpper))
                : Infinity;
            // A dual bound from a focused subspace only bounds that subset; verify its LP relaxation
            // matches the unpruned LP bound and add any LP pruning shortfall honestly to the MIP gap.
            const isPrunedSubspace = pruneOverride !== pruneOpts;
            let prunedLpLoss = 0;
            if (isPrunedSubspace && gapFromMip < gapFromLp - 0.003 && mipProb?.lp) {
                const subLpSol = solveLpRelax(highs, mipProb.lp, { mode: 'obj', options: { simplex_strategy: 1 } });
                if (subLpSol?.Status === 'Optimal' && Number.isFinite(subLpSol.ObjectiveValue)) {
                    prunedLpLoss = Math.max(0, (lpBound - subLpSol.ObjectiveValue) / lpBound);
                } else {
                    prunedLpLoss = Infinity;
                }
            }
            const adjGapFromMip = gapFromMip + prunedLpLoss;
            const useMipBound = !isPrunedSubspace || prunedLpLoss <= 0.005;
            const rawGap = useMipBound ? Math.min(gapFromLp, adjGapFromMip) : gapFromLp;
            lastMipGap = Number.isFinite(rawGap) ? rawGap : 0;
            lastProven = Boolean(effProven && !isPrunedSubspace && lastMipGap < 0.001);
            if (!enforceP0AlwaysRunning) break;
            // Adding always_running recipes in iter 1 can only tighten (never improve) the objective;
            // skip iter 1 if iter 0 already fell below the required coins threshold.
            if (minCoinsNeeded > 0 && Number.isFinite(dec.objective_coins) && dec.objective_coins <= minCoinsNeeded) {
                break;
            }
            const next = new Set(checkedP0);
            let added = false;
            for (const row of dec.stages[0]?.coin_items || []) {
                if (row.status === 'producing' && !next.has(row.item_name)) {
                    next.add(row.item_name);
                    added = true;
                }
            }
            if (!added) break;
            if (Number.isFinite(mipSol.objective)) prevIterObj = mipSol.objective;
            if (Number.isFinite(effUpper) && effUpper < prevIterUpper) {
                prevIterUpper = effUpper;
                prevIterUpperPenalized = effUpperIsPenalized;
            }
            checkedP0 = [...next];
            warmByKey = lastWarmByKey;
        }
        if (!lastDec?.success || lastDec.stages?.length < 2) return null;
        const rawDays = fracs.map(f => D * f);
        const collapsed = collapseRedundantPhases(lastDec.stages, rawDays, { excludeFacilities: lockSet });
        const moments = Math.max(0, collapsed.phases.length - 1);
        const collapsedFracs = collapsed.phaseDays.map(d => d / D);
        const collapsedTag = collapsedFracs.map(f => String(Math.round(f * 100))).join('/');
        return {
            tag: collapsedTag || tag,
            fracs: collapsedFracs,
            phases: collapsed.phases,
            phaseDays: collapsed.phaseDays,
            moments,
            coins: lastDec.objective_coins,
            relaxedCoins: lastRelaxedCoins || lastDec.objective_coins,
            delta: lastDec.objective_coins - baseNet,
            mipGap: lastMipGap,
            proven: lastProven,
            noReplantUsed: noReplantOverride,
            warmByKey: collapsedFracs.length === fracs.length ? lastWarmByKey : null,
            pruneUsed: pruneOverride,
        };
    };

    const runBatch = async (fracList, extraOpts = {}) => (
        solveJointMip
            ? Promise.all(fracList.map(f => solveScheduleCandidate(f, extraOpts)))
            : (async () => {
                const out = [];
                for (const f of fracList) out.push(await solveScheduleCandidate(f, extraOpts));
                return out;
            })()
    );

    const bestByMoments = new Map([[0, { moments: 0, coins: baseNet, delta: 0, phases: null, phaseDays: null, tag: '100', mipGap: 0, proven: true }]]);
    const screenedCandidates = [];
    const recordCandidate = (cand) => {
        if (!cand || cand.moments <= 0 || !(cand.coins > baseNet)) return;
        screenedCandidates.push(cand);
        const prev = bestByMoments.get(cand.moments);
        if (!prev || cand.coins > prev.coins) bestByMoments.set(cand.moments, cand);
    };
    const pickOptimalWithReduction = (map) => {
        let best = map.get(0);
        for (let m = 1; m <= 4; m++) {
            const cand = map.get(m);
            if (!cand) continue;
            const stepReq = minGainPerMoment(best.coins) * (m - best.moments);
            if (cand.coins > best.coins + stepReq) {
                best = cand;
            }
        }
        return best;
    };

    const hasProcessableStock = initStock.some(([k]) => k !== 'wood_block' && k !== 'mineral_sand');

    // Level 1: 1 switch moment (K = 2, every phase >= 20%)
    const level1Fracs = hasProcessableStock
        ? [[0.8, 0.2], [0.6, 0.4], [0.2, 0.8]]
        : [[0.8, 0.2], [0.6, 0.4]];
    let bestLevel1Coins = baseNet;
    const level1Res = solveJointMip
        ? await runBatch(level1Fracs)
        : await (async () => {
            const out = [];
            for (const f of level1Fracs) {
                const floor = bestLevel1Coins > baseNet + minGainPerMoment(baseNet) ? bestLevel1Coins : 0;
                const r = await solveScheduleCandidate(f, floor > 0 ? { minCoinsNeeded: floor } : {});
                if (r && r.coins > bestLevel1Coins) bestLevel1Coins = r.coins;
                out.push(r);
            }
            return out;
        })();
    for (const r of level1Res) {
        if (r && r.coins > bestLevel1Coins) bestLevel1Coins = r.coins;
        recordCandidate(r);
    }

    let currentBest = pickOptimalWithReduction(bestByMoments);

    // Build tighter focused recipe & variant pruning from basePlan + significant LP primal + Level-1 winners.
    const buildFocusedPrune = (extraCands = []) => {
        const focused = new Set();
        const activeVars = new Set();
        const electricRecipes = new Set();
        const q = [];
        const addR = (raw) => {
            const bn = cleanRecipeName(raw);
            if (!bn || focused.has(bn)) return;
            focused.add(bn);
            q.push(bn);
            if (bn.startsWith('quick_')) {
                const b = bn.slice(6);
                if (b && !focused.has(b)) { focused.add(b); q.push(b); }
            }
        };
        const collectPlanVariants = (pl) => {
            for (const row of pl?.coin_items || []) {
                if (row.status !== 'producing' || !row.item_name) continue;
                addR(row.item_name);
                if (row.electric_level != null) electricRecipes.add(cleanRecipeName(row.item_name));
            }
            if (isRoster) {
                for (const rt of pl?.roster_routes || []) {
                    if (rt?.item && rt.member != null) activeVars.add(`${rt.item}__by${rt.member}`);
                }
            }
        };
        for (const s of extraSeeds) addR(s);
        for (const n of Object.keys(stageSpec.input?.season_crop_minimums || {})) addR(n);
        collectPlanVariants(basePlan);
        for (const [name, vIdx] of lpProbeProb.stage_recipe_vars?.[0] || []) {
            const primal = lpProbeSol?.colPrimal ? (lpProbeSol.colPrimal[vIdx] ?? 0) : (lpProbeSol?.Columns?.['x' + vIdx]?.Primal ?? 0);
            if (primal > 1e-4) {
                addR(name);
                if (isRoster) {
                    activeVars.add(name);
                    if (name.includes('__electric')) electricRecipes.add(cleanRecipeName(name));
                }
            }
        }
        for (const r of [...level1Res, ...extraCands]) {
            for (const ph of r?.phases || []) collectPlanVariants(ph);
            for (const bn of r?.activeRecipes || []) addR(bn);
            if (isRoster) {
                for (const vn of r?.activeVariants || []) {
                    activeVars.add(vn);
                    if (vn.includes('__electric')) electricRecipes.add(cleanRecipeName(vn));
                }
            }
        }
        while (q.length && itemsByName) {
            const cur = q.shift();
            const mats = itemsByName.get(cur)?.raw_materials;
            const list = Array.isArray(mats) ? mats : (mats ? Object.keys(mats) : []);
            for (const m of list) if (itemsByName.has(m)) addR(m);
        }
        if (focused.size === 0) return pruneOpts;
        let fVars = null;
        if (isRoster && keepVariants?.length) {
            const keepSet = new Set(activeVars);
            const bestDualByBase = new Map();
            for (const [name, vIdx] of lpProbeProb.stage_recipe_vars?.[0] || []) {
                const bn = cleanRecipeName(name);
                if (!focused.has(bn)) continue;
                if (name.includes('__electric')) {
                    if (electricRecipes.has(bn)) keepSet.add(name);
                    continue;
                }
                const dual = lpProbeSol?.colDual ? (lpProbeSol.colDual[vIdx] ?? -1e9) : (lpProbeSol?.Columns?.['x' + vIdx]?.Dual ?? -1e9);
                const prev = bestDualByBase.get(bn);
                if (!prev || dual > prev[1]) bestDualByBase.set(bn, [name, dual]);
            }
            for (const [name] of bestDualByBase.values()) keepSet.add(name);
            fVars = keepVariants.filter(v => focused.has(cleanRecipeName(v)) && keepSet.has(v));
        } else if (keepVariants?.length) {
            fVars = keepVariants.filter(v => focused.has(cleanRecipeName(v)));
        }
        if (focused.size >= keepRecipes.length && (!fVars || !keepVariants || fVars.length >= keepVariants.length)) {
            return pruneOpts;
        }
        return {
            include_recipes: [...focused],
            ...(fVars?.length ? { include_variants: fVars } : {}),
        };
    };

    // Level 2: 2 switch moments (K = 3, >= 20% spacing) — only if LP ceiling leaves > 0.3% headroom per added moment
    // above currentBest (on the same relaxed work-post scale for rosters) AND Level 1 showed switching signal.
    // On custom rosters with always_running, verify the Level-1 winner first (caching the result for step 3)
    // so stages where always_running kills all 1-switch gain skip hopeless 3/4/5-phase explorations.
    let preVerifiedL1 = null;
    if (isRoster && alwaysRunning && currentBest && currentBest.moments === 1 && !solveJointMip) {
        const cand = currentBest;
        const seedP0 = cand.seedP0 ?? [...new Set(
            (cand.phases?.[0]?.coin_items || [])
                .filter(row => row.status === 'producing' && row.item_name)
                .map(row => row.item_name)
        )];
        const verifyPrune = (keepRecipes.length > 50 || (keepVariants?.length || 0) > 160)
            ? buildFocusedPrune([cand])
            : (cand.pruneUsed || pruneOpts);
        const minNeeded = baseNet + minGainPerMoment(baseNet);
        const v1 = await solveScheduleCandidate(cand.fracs, {
            enforceP0AlwaysRunning: true,
            seedCheckedP0: seedP0,
            noReplantOverride: cand.noReplantUsed ?? noReplant,
            pruneOverride: verifyPrune,
            warmByKey: cand.warmByKey || null,
            minCoinsNeeded: minNeeded,
            screenedObj: (cand.relaxedCoins || cand.coins || 0) / 86400,
        });
        preVerifiedL1 = { tag: cand.tag, result: v1 };
    }
    const l1VerifiedOk = !preVerifiedL1 || (preVerifiedL1.result && preVerifiedL1.result.moments > 0
        && preVerifiedL1.result.coins > baseNet + minGainPerMoment(baseNet));
    const refCoinsFor2 = currentBest.relaxedCoins ?? currentBest.coins;
    const reqFor2 = refCoinsFor2 + minGainPerMoment(currentBest.coins) * (2 - currentBest.moments);
    const hasSwitchSignal = (currentBest.moments >= 1 && (l1VerifiedOk || lpCoins > baseNet + minGainPerMoment(baseNet) * 3))
        || (!isRoster && bestLevel1Coins > baseNet + minGainPerMoment(baseNet) * 0.5);
    let pruneK3 = pruneOpts;
    if (hasSwitchSignal && lpCoins > reqFor2) {
        if (isRoster || keepRecipes.length > 60) pruneK3 = buildFocusedPrune();
        const level2Fracs = hasProcessableStock
            ? (isRoster ? [[0.6, 0.2, 0.2], [0.2, 0.6, 0.2]] : [[0.6, 0.2, 0.2], [0.4, 0.4, 0.2], [0.2, 0.6, 0.2]])
            : [[0.6, 0.2, 0.2], [0.4, 0.4, 0.2]];
        const minNeededFor2 = currentBest.coins + minGainPerMoment(currentBest.coins) * (2 - currentBest.moments);
        if (solveJointMip) {
            for (const r of await runBatch(level2Fracs, { pruneOverride: pruneK3, minCoinsNeeded: minNeededFor2 })) recordCandidate(r);
        } else {
            let bestL2Floor = minNeededFor2;
            for (const f of level2Fracs) {
                const r = await solveScheduleCandidate(f, { pruneOverride: pruneK3, minCoinsNeeded: bestL2Floor });
                if (r && r.coins > bestL2Floor) bestL2Floor = r.coins;
                recordCandidate(r);
            }
        }
        currentBest = pickOptimalWithReduction(bestByMoments);
    }

    // Level 3: 3 switch moments (K = 4, >= 20% spacing) — only if Level 2 won AND LP headroom > 0.3%
    // above the relaxed Level-2 objective (and on large rosters, Level 2 showed strong marginal gain).
    const refCoinsFor3 = currentBest.relaxedCoins ?? currentBest.coins;
    const l2MarginalGain = currentBest.coins - (bestByMoments.get(1)?.coins ?? baseNet);
    const rosterStrongL2 = !isRoster || l2MarginalGain > minGainPerMoment(currentBest.coins) * 1.5;
    if (currentBest.moments >= 2 && rosterStrongL2 && lpCoins > refCoinsFor3 + minGainPerMoment(currentBest.coins)) {
        const minNeededFor3 = currentBest.coins + minGainPerMoment(currentBest.coins) * (3 - currentBest.moments);
        for (const r of await runBatch([[0.4, 0.2, 0.2, 0.2]], { pruneOverride: pruneK3, minCoinsNeeded: minNeededFor3 })) recordCandidate(r);
        currentBest = pickOptimalWithReduction(bestByMoments);
    }

    // Level 4: 4 switch moments (K = 5, 20% x 5) — only if Level 3 won AND LP headroom > 0.3%
    // (and on custom rosters, Level 3 showed strong marginal gain > 3x threshold over Level 2).
    const refCoinsFor4 = currentBest.relaxedCoins ?? currentBest.coins;
    const l3MarginalGain = currentBest.coins - (bestByMoments.get(2)?.coins ?? bestByMoments.get(1)?.coins ?? baseNet);
    const rosterStrongL3 = !isRoster || l3MarginalGain > minGainPerMoment(currentBest.coins) * 3;
    if (currentBest.moments >= 3 && rosterStrongL3 && lpCoins > refCoinsFor4 + minGainPerMoment(currentBest.coins)) {
        const minNeededFor4 = currentBest.coins + minGainPerMoment(currentBest.coins) * (4 - currentBest.moments);
        for (const r of await runBatch([[0.2, 0.2, 0.2, 0.2, 0.2]], { pruneOverride: pruneK3, minCoinsNeeded: minNeededFor4 })) recordCandidate(r);
        currentBest = pickOptimalWithReduction(bestByMoments);
    }

    // 3. Enforce exact always_running on Phase 0 of the winning schedule (and verify 0.3% reduction rule still holds!)
    const verifyCandidateList = async (cands) => {
        const verifyOne = async (cand) => {
            if (!cand || cand.moments === 0) return null;
            if (preVerifiedL1 && cand.tag === preVerifiedL1.tag) return preVerifiedL1.result;
            const seedP0 = cand.seedP0 ?? [...new Set(
                (cand.phases?.[0]?.coin_items || [])
                    .filter(row => row.status === 'producing' && row.item_name)
                    .map(row => row.item_name)
            )];
            // Keep full pruneOpts when recipe/variant count is moderate so joint polish isn't trapped
            // in a pruned subspace; focus-prune K>=3 or large rosters for speed.
            const verifyPrune = ((isRoster || keepRecipes.length > 60) && cand.fracs.length >= 3)
                || (isRoster && (keepRecipes.length > 50 || (keepVariants?.length || 0) > 160))
                ? buildFocusedPrune([cand])
                : (cand.pruneUsed || pruneOpts);
            const minNeeded = baseNet + minGainPerMoment(baseNet) * cand.moments;
            return solveScheduleCandidate(cand.fracs, {
                enforceP0AlwaysRunning: true,
                seedCheckedP0: seedP0,
                noReplantOverride: cand.noReplantUsed ?? noReplant,
                pruneOverride: verifyPrune,
                warmByKey: cand.warmByKey || null,
                minCoinsNeeded: minNeeded,
                screenedObj: (cand.relaxedCoins || cand.coins || 0) / 86400,
            });
        };
        if (solveJointMip) return Promise.all(cands.map(verifyOne));
        const out = [];
        for (const c of cands) out.push(await verifyOne(c));
        return out;
    };

    let finalWinner = currentBest;
    if (alwaysRunning && currentBest && currentBest.moments > 0) {
        const verifiedMap = new Map([[0, bestByMoments.get(0)]]);
        const toVerify = [currentBest];
        for (let m = currentBest.moments - 1; m >= 1; m--) {
            const lower = bestByMoments.get(m);
            if (!lower) continue;
            if (lower.coins + minGainPerMoment(lower.coins) * Math.max(1, currentBest.moments - m) >= currentBest.coins * 0.992) {
                toVerify.push(lower);
            }
        }
        const verifiedResults = await verifyCandidateList(toVerify);
        for (const v of verifiedResults) {
            if (v && v.moments > 0) {
                const prev = verifiedMap.get(v.moments);
                if (!prev || v.coins > prev.coins) verifiedMap.set(v.moments, v);
            }
        }
        // If always_running on Phase 0 significantly reduced the screened winner (e.g. 80/20 lost
        // coins under always_running while a tied 60/40 split may keep them), verify the best
        // unverified same-moment runner-up ONLY if its screened coins can actually beat the
        // current optimal verified schedule after the 0.3% per-moment reduction rule.
        const verifiedPrimary = verifiedMap.get(currentBest.moments);
        const bestVerifiedSoFar = pickOptimalWithReduction(verifiedMap);
        const dropThresh = minGainPerMoment(baseNet) * (isRoster ? 1.0 : 0.4);
        if (!verifiedPrimary || verifiedPrimary.coins < currentBest.coins - dropThresh) {
            const triedTags = new Set(toVerify.map(c => c.tag));
            const requiredToBeat = bestVerifiedSoFar.coins
                + minGainPerMoment(bestVerifiedSoFar.coins) * Math.max(0, currentBest.moments - bestVerifiedSoFar.moments)
                + minGainPerMoment(baseNet) * 0.1;
            const runnerUp = screenedCandidates
                .filter(c => c.moments === currentBest.moments && !triedTags.has(c.tag) && c.coins > requiredToBeat)
                .sort((a, b) => b.coins - a.coins)[0];
            if (runnerUp) {
                const [vRun] = await verifyCandidateList([runnerUp]);
                if (vRun && vRun.moments > 0) {
                    const prev = verifiedMap.get(vRun.moments);
                    if (!prev || vRun.coins > prev.coins) verifiedMap.set(vRun.moments, vRun);
                }
            }
        }
        finalWinner = pickOptimalWithReduction(verifiedMap);
    }

    // Fallback: when Including fields & woodlands (noReplant=false) found no winning schedule
    // or finished with a high gap (> 0.8%) on a hard roster MILP, check the tighter noReplant=true
    // subspace so enabling fields never underperforms disabling fields.
    const m2MissedOrWeak = !finalWinner
        || finalWinner.moments === 0
        || (finalWinner.coins - baseNet) <= minGainPerMoment(baseNet) * finalWinner.moments
        || (finalWinner.mipGap > 0.008 && finalWinner.moments === 1 && (finalWinner.coins - baseNet) < baseNet * 0.03);
    const m2HasFallbackTrigger = bestLevel1Coins > baseNet + minGainPerMoment(baseNet) * 0.3
        || (finalWinner?.moments === 1 && finalWinner.mipGap > 0.008 && (finalWinner.coins - baseNet) < baseNet * 0.03)
        || (hasProcessableStock && lpCoins > baseNet + minGainPerMoment(baseNet) * 1.5 && lpCoins < baseNet * 1.03);
    if (m2MissedOrWeak && !noReplant && isRoster && m2HasFallbackTrigger) {
        const fbFracs = finalWinner?.moments === 1
            ? [finalWinner.fracs]
            : (bestLevel1Coins > baseNet + minGainPerMoment(baseNet) ? [[0.8, 0.2], [0.6, 0.4]] : [[0.8, 0.2]]);
        const fbRes = await runBatch(fbFracs, { noReplantOverride: true });
        let bestFb = null;
        for (const r of fbRes) {
            if (r && r.moments > 0 && (!bestFb || r.coins > bestFb.coins)) bestFb = r;
        }
        const beatFloor = finalWinner?.moments > 0 ? finalWinner.coins : (baseNet + minGainPerMoment(baseNet) * (bestFb?.moments || 1));
        if (bestFb && bestFb.coins > beatFloor) {
            if (alwaysRunning) {
                const [vFb] = await verifyCandidateList([bestFb]);
                if (vFb && vFb.moments > 0) bestFb = vFb;
                else bestFb = null;
            }
            if (bestFb && bestFb.coins > beatFloor && (bestFb.coins - baseNet) > minGainPerMoment(baseNet) * bestFb.moments) {
                finalWinner = bestFb;
            }
        }
    }

    if (!finalWinner || finalWinner.moments === 0 || !finalWinner.phases?.length || finalWinner.phases.length < 2) {
        return { improved: false, deltaCoins: 0 };
    }
    const deltaCoins = finalWinner.coins - baseNet;
    if (!(deltaCoins > minGainPerMoment(baseNet) * finalWinner.moments)) {
        return { improved: false, deltaCoins: 0 };
    }
    const switches = computeMultiPhaseSwitches(finalWinner.phases, finalWinner.phaseDays, { excludeFacilities: lockSet });
    if (!switches.length) {
        return { improved: false, deltaCoins: 0 };
    }
    const avgRatePerSec = (basePlan.rate_per_second || 0) + deltaCoins / (D * 86400);
    return {
        improved: true,
        deltaCoins,
        split: finalWinner.tag,
        moments: finalWinner.moments,
        afterDays: finalWinner.phaseDays[0],
        phases: finalWinner.phases,
        phaseDays: finalWinner.phaseDays,
        phase0Plan: finalWinner.phases[0],
        phase1Plan: finalWinner.phases[finalWinner.phases.length - 1],
        switches,
        avgRatePerSec,
        microGap: finalWinner.mipGap || 0,
        microProven: Boolean(finalWinner.proven),
    };
}

export function evalLevelUpLpDays(pkg, highs, inp) {
    if (typeof pkg?.exact_level_up_problem !== 'function' && typeof pkg?.exact_level_up_problem_csr !== 'function') return NaN;
    try {
        const prob = typeof pkg?.exact_level_up_problem_csr === 'function'
            ? decodeCsrProblem(pkg.exact_level_up_problem_csr(JSON.stringify(inp)))
            : JSON.parse(pkg.exact_level_up_problem(JSON.stringify(inp)));
        const lpTarget = prob?.csrLp || prob?.lp;
        if (!lpTarget) return NaN;
        const sol = solveLpRelax(highs, lpTarget, { mode: 'obj' });
        if (sol?.Status === 'Optimal' && sol.ObjectiveValue > 1e-9) return 1 / sol.ObjectiveValue;
    } catch (_) { /* ignore */ }
    return NaN;
}

export function evalSwProbLp(pkg, highs, swInpJson, floorsJson, isRosterPlan) {
    if (typeof pkg?.exact_priority_problem !== 'function' && typeof pkg?.exact_priority_problem_csr !== 'function') return null;
    try {
        const swProb = typeof pkg?.exact_priority_problem_csr === 'function'
            ? decodeCsrProblem(pkg.exact_priority_problem_csr(swInpJson, floorsJson, 'level_up'))
            : JSON.parse(pkg.exact_priority_problem(swInpJson, floorsJson, 'level_up'));
        const lpTarget = swProb?.csrLp || swProb?.lp;
        if (!lpTarget) return null;
        const lpSol = solveLpRelax(highs, lpTarget, { mode: 'primalNonzero' });
        if (lpSol?.Status !== 'Optimal' || !(lpSol.ObjectiveValue > 1e-9)) return null;
        const keepRecipes = new Set();
        const keepVariants = new Set();
        for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
            if ((col?.Primal || 0) <= 1e-7) continue;
            const idx = Number(colName.slice(1));
            const kName = swProb.variable_keys?.[idx];
            if (kName?.startsWith('rate:')) {
                const raw = kName.slice(5).replace(/#\d+$/, '');
                keepRecipes.add(raw.split('__')[0]);
                if (isRosterPlan) {
                    const cv = raw.replace(/__byowned:/g, '__by');
                    if (!cv.includes('__byreserve:')) keepVariants.add(cv);
                }
            }
        }
        return { obj: lpSol.ObjectiveValue, keepRecipes: [...keepRecipes], keepVariants: [...keepVariants] };
    } catch (_) {
        return null;
    }
}

export function evalMultiStageLpProbe(pkg, highs, lpProbeInput) {
    try {
        const lpProbeJson = JSON.stringify(lpProbeInput);
        const lpProbeProb = typeof pkg?.exact_multi_stage_problem_csr === 'function'
            ? decodeCsrProblem(pkg.exact_multi_stage_problem_csr(lpProbeJson))
            : JSON.parse(pkg.exact_multi_stage_problem(lpProbeJson));
        const lpTarget = lpProbeProb?.csrLp || lpProbeProb?.lp;
        if (!lpTarget) return null;
        const lpProbeSol = solveLpRelax(highs, lpTarget, { mode: 'full', numVars: lpProbeProb.variables || 0, options: { simplex_strategy: 1 } });
        return {
            prob: {
                variables: lpProbeProb.variables,
                proc_days_var: lpProbeProb.proc_days_var,
                stage_recipe_vars: lpProbeProb.stage_recipe_vars,
                inventory_vars: lpProbeProb.inventory_vars,
                inventory_rows: lpProbeProb.inventory_rows,
                coin_rows: lpProbeProb.coin_rows,
            },
            sol: lpProbeSol,
        };
    } catch (_) {
        return null;
    }
}

export async function planMultiStage({
    pkg,
    highs,
    baseInput,
    targetRv,
    includeProcessing = false,
    micromanagement = false,
    micromanagementIncludeFields = false,
    stock = {},
    dailyCoinExpense = 0,
    horizonDays = null,
    upgradeRows = null,
    solveSingleStage = null,
    solveParallel = null,
    evalLpDays = null,
    evaluateCounts = null,
    evalSwProbLp: evalSwLpParallel = null,
    evalPoolBounds = null,
    evalLpProbe = null,
    solveJointMip = null,
    applyFinalSwitches = null,
    onProgress = null,
}) {
    const solve = solveSingleStage || ((inp, opts) => defaultSolveSingleStage(pkg, highs, inp, opts));
    const upgradesData = upgradeRows || JSON.parse(pkg.facility_upgrades_json());
    const recipeLevelByName = new Map();
    const itemsByName = new Map();
    if (typeof pkg.get_all_items === 'function') {
        try {
            for (const it of JSON.parse(pkg.get_all_items())) {
                recipeLevelByName.set(it.name, it.facility_level || 1);
                if (!itemsByName.has(it.name)) itemsByName.set(it.name, it);
            }
        } catch (_) { /* ignore */ }
    }
    const fromRv = baseInput.home_level || baseInput.e_mode_rv || 1;
    const requestedToRv = Math.min(MAX_RV, targetRv ?? fromRv);
    const isFiniteHorizonOnly = micromanagement && requestedToRv <= fromRv;
    const toRv = isFiniteHorizonOnly ? fromRv : Math.min(MAX_RV, Math.max(fromRv + 1, requestedToRv));
    const priorities = baseInput.priorities || ['level_up', 'coins'];
    const nonLevelPriorities = priorities.filter(p => p !== 'level_up');
    const primaryNonLevel = nonLevelPriorities[0] || 'coins';
    const totalSteps = isFiniteHorizonOnly ? 2 : (1 + (toRv - fromRv) + (includeProcessing ? 1 : 0) + (priorities.indexOf('level_up') > 0 ? 1 : 0) + (micromanagement ? 1 : 0));
    let doneSteps = 0;
    const report = (stage, label) => onProgress?.({ stage, label, done: doneSteps, total: totalSteps });

    const { input: collapsedBase, map: rosterMap } = collapseRosterInput(baseInput);
    const expandPlan = (p) => (p && rosterMap ? expandRosterPlan(p, rosterMap) : p);
    const cleanBase = {
        ...collapsedBase,
        level_up: null,
        level_up_preview: null,
        level_up_strategy: false,
        prioritize_byproducts: false,
        map_dispatch_pending: false,
    };

    const allBaseNames = Array.from(new Set(Array.from(itemsByName.keys()).map(k => k.split('#')[0])));
    const isRosterPlan = cleanBase.aniimo === 'roster' || Boolean(cleanBase.roster);
    const ownedRosterCount = cleanBase.roster?.members?.length ?? Infinity;
    const coinsIdx = priorities.indexOf('coins');
    const beforeCoins = new Set((coinsIdx >= 0 ? priorities.slice(0, coinsIdx) : priorities).filter(p => p && p !== 'level_up' && p !== 'coins'));

    if (isFiniteHorizonOnly) {
        const D = Number.isFinite(horizonDays) && horizonDays > 0 ? horizonDays : 30;
        report('steady', `Base RV ${fromRv}`);
        const baseHorizonInput = {
            ...cleanBase,
            home_level: fromRv,
            e_mode_rv: fromRv,
            priorities: nonLevelPriorities.length ? nonLevelPriorities : ['coins'],
            daily_coin_expense: dailyCoinExpense,
        };
        const basePlan = await solve(baseHorizonInput);
        if (!basePlan?.success) {
            return { success: false, error: basePlan?.error || `Failed to solve RV ${fromRv}` };
        }
        doneSteps++;
        report('micro', `Micromanagement RV ${fromRv} (${D}d)`);
        const horizonFloors = (basePlan.priorities || [])
            .filter(p => p.target && p.target !== 'level_up' && p.target !== 'coins' && (p.per_second || 0) > 1e-9
                && beforeCoins.has(p.target))
            .map(p => [p.target, p.per_second * 0.999]);
        const initStockPairs = Object.entries(stock || {}).filter(([k, q]) => k !== 'coins' && q > 1e-5);
        const baseCoinsPerDay = (basePlan.rate_per_second || 0) * 86400;
        const microBaseCoins = baseCoinsPerDay * D;
        const refined = await refineStageWithMicromanagement({
            pkg,
            highs,
            stageSpec: {
                input: { ...baseHorizonInput, priorities: ['coins'] },
                floors: horizonFloors,
                duration_days: D,
                rv_cost: [],
                rv_and_upgrade_coins: 0,
            },
            carryIn: Object.entries(stock || {}).filter(([, q]) => q > 0),
            carryOut: [],
            basePlan,
            itemsByName,
            allBaseNames,
            noReplant: !micromanagementIncludeFields,
            alwaysRunning: !!cleanBase.always_running,
            isRoster: isRosterPlan,
            ownedCount: ownedRosterCount,
            canTrustBasePlan: initStockPairs.length === 0,
            solveJointMip,
        });
        doneSteps++;
        const expandedBasePlan = expandPlan(basePlan);
        const expandedPhases = refined.improved ? refined.phases.map(expandPlan) : null;
        const microNetGain = refined.improved ? refined.deltaCoins : 0;
        const stageSwitches = refined.improved
            ? computeMultiPhaseSwitches(expandedPhases, refined.phaseDays, {
                existingWorkshopSwitches: computeStageSwitches(expandedBasePlan, D, null, itemsByName, baseInput.facilities),
            })
            : computeStageSwitches(expandedBasePlan, D, null, itemsByName, baseInput.facilities);
        const stagePlan = refined.improved
            ? { ...expandedPhases[0], rate_per_second: refined.avgRatePerSec }
            : expandedBasePlan;
        const stageDiff = computeStageDiff(null, stagePlan, [], recipeLevelByName, baseInput.roster?.members || null, baseInput.facilities);
        stageDiff.switches = stageSwitches;
        const byFacility = {};
        for (const sw of stageSwitches) {
            byFacility[sw.facility] = (byFacility[sw.facility] || 0) + (sw.count || 1);
        }
        const stageObj = {
            id: `horizon_${fromRv}`,
            kind: 'horizon',
            rv: fromRv,
            fromRv,
            toRv: fromRv,
            days: D,
            dailyRate: (stagePlan.rate_per_second || 0) * 86400,
            plan: stagePlan,
            stageInput: { ...baseHorizonInput, ...(baseInput.roster ? { roster: baseInput.roster } : {}) },
            switches: stageSwitches,
            diff: stageDiff,
            microGain: microNetGain,
            microSplit: refined.improved ? refined.split : null,
            microMoments: refined.improved ? refined.moments : 0,
            microGap: refined.improved ? (refined.microGap || 0) : 0,
            microProven: refined.improved ? Boolean(refined.microProven) : true,
            phaseDays: refined.improved ? refined.phaseDays : null,
            phases: expandedPhases,
        };
        report('done', 'Done');
        return {
            success: true,
            route: { fromRv, toRv: fromRv, finiteHorizonDays: D },
            stages: [stageObj],
            summary: {
                totalLevelUpDays: 0,
                processingDays: 0,
                totalDays: D,
                totalRvCoins: 0,
                totalUpgradeCoins: 0,
                totalCostsCoins: 0,
                avgIncomePerDay: (microBaseCoins + microNetGain) / D,
                c6NetGain: 0,
                finalDailyRate: baseCoinsPerDay,
                microNetGain,
                microBaseCoins,
                microGap: refined.improved ? (refined.microGap || 0) : 0,
                micromanagement: true,
                micromanagementIncludeFields: !!micromanagementIncludeFields,
                optimality: null,
                workshopSwitches: { totalSwitches: stageSwitches.reduce((n, sw) => n + (sw.count || 1), 0), stagesWithSwitches: stageSwitches.length ? 1 : 0, byFacility },
            },
            strategyComparison: null,
        };
    }

    // Step A: Solve final steady-state plan on RV M
    const useJointModel = Boolean(includeProcessing) && typeof pkg?.exact_multi_stage_problem === 'function';
    const finalSetup = simpleSetup(toRv);
    const finalInput = {
        ...cleanBase,
        home_level: toRv,
        e_mode_rv: toRv,
        facilities: finalSetup.facilities,
        modules: finalSetup.modules,
        priorities: nonLevelPriorities.length ? nonLevelPriorities : ['coins'],
        daily_coin_expense: dailyCoinExpense,
        maximize_material_work: false,
    };
    const finalFinalizeOpts = {
        toRv,
        beforeCoinsList: [...beforeCoins],
        isRosterPlan,
        computeLpCeiling: includeProcessing || isRosterPlan,
        alwaysRunning: cleanBase.always_running,
    };
    const resolveFinalPlan = async (precomputedPlan) => {
        let fp = precomputedPlan ?? await solve(finalInput, { skipStaffingRefine: true, skipRecipeSwitches: Boolean(applyFinalSwitches) });
        if (!fp?.success) {
            return { error: fp?.error || `Failed to solve steady-state RV ${toRv}` };
        }
        if (!fp._finalized && !fp._switchesApplied && applyFinalSwitches && finalInput.always_running && switchingWorkshops(finalInput).length > 0) {
            fp = await applyFinalSwitches(finalInput, fp);
        }
        if (!fp._finalized) {
            fp = finalizeSteadyStatePlan(pkg, highs, finalInput, fp, { ...finalFinalizeOpts, computeLpCeiling: false });
        }
        const fpPrimaryRate = primaryRatePerDay(fp, primaryNonLevel);
        const fpCoinsPerDay = (fp.rate_per_second || 0) * 86400;
        const fpFloors = fp._fpFloors || [];
        const fpLpCeiling = Number.isFinite(fp._lpCeiling) ? fp._lpCeiling : null;
        doneSteps++;
        return { finalPlan: fp, finalPrimaryRate: fpPrimaryRate, finalCoinsPerDay: fpCoinsPerDay, finalFloors: fpFloors, finalLpCeiling: fpLpCeiling };
    };
    const parallelFinal = Boolean(solveParallel && (useJointModel || !includeProcessing));
    const finalPromise = parallelFinal ? solveParallel(finalInput, { skipStaffingRefine: true, skipRecipeSwitches: false, finalizeSteadyState: finalFinalizeOpts }) : null;
    let finalPlan = null;
    let finalPrimaryRate = 0;
    let finalCoinsPerDay = 0;
    let finalFloors = [];
    let finalLpCeiling = null;
    if (!parallelFinal) {
        report(`final_${toRv}`, `Final RV ${toRv}`);
        const fin = await resolveFinalPlan(null);
        if (fin.error) return { success: false, error: fin.error };
        ({ finalPlan, finalPrimaryRate, finalCoinsPerDay, finalFloors, finalLpCeiling } = fin);
    }

    // Step B: Rush route RV N -> N+1 -> ... -> M
    let ownedFacilities = cleanBase.facilities ? structuredClone(cleanBase.facilities) : simpleSetup(fromRv).facilities;
    let ownedModules = cleanBase.modules ? { ...cleanBase.modules } : modulesAtRv(fromRv);
    let currentStock = { ...stock };
    let rushStages = [];
    const stageSpecs = [];
    let prevPlan = null;
    let totalUpgradeCoins = 0;
    let totalRvCoins = 0;

    // For STK-OFF with empty starting stock, pre-launch unlocked (simpleSetup(k))
    // stage solves for k = fromRv+1..toRv-1 in parallel on stagePool while k=fromRv runs.
    const coinsPosGlobal = nonLevelPriorities.indexOf('coins');
    const hasPrioritiesAfterCoins = coinsPosGlobal >= 0 && coinsPosGlobal < nonLevelPriorities.length - 1;
    const canFastStageSolve = !isRosterPlan
        && typeof pkg?.exact_priority_problem === 'function'
        && typeof pkg?.exact_problem === 'function'
        && typeof pkg?.exact_plan === 'function'
        && (useJointModel || !hasPrioritiesAfterCoins);
    const specStkOffByK = new Map();
    if (!includeProcessing && !canFastStageSolve && solveParallel && Object.keys(currentStock).length === 0 && toRv - fromRv >= 2) {
        const stkOffPrios = useJointModel
            ? ['level_up', ...(coinsPosGlobal >= 0 ? nonLevelPriorities.slice(0, coinsPosGlobal + 1) : nonLevelPriorities)]
            : ['level_up', ...nonLevelPriorities];
        const stkOffOpts = useJointModel
            ? { skipStaffingRefine: true, skipCoinProof: isRosterPlan, skipRecipeSwitches: true }
            : { skipStaffingRefine: true, skipRecipeSwitches: true };
        for (let sk = fromRv + 1; sk < toRv; sk++) {
            const sCost = LEVEL_UP_COSTS[sk + 1];
            if (!sCost) continue;
            const prevMods = modulesAtRv(sk - 1);
            const curMods = modulesAtRv(sk);
            const unlockedSk = simpleSetup(sk).facilities;
            const mCoins = computeUpgradeCost(unlockedSk, unlockedSk, prevMods, curMods, upgradesData).moduleCoins;
            const specInp = {
                ...cleanBase,
                home_level: sk,
                e_mode_rv: sk,
                modules: curMods,
                priorities: stkOffPrios,
                maximize_material_work: false,
                daily_coin_expense: dailyCoinExpense,
                facilities: unlockedSk,
                level_up_preview: {
                    cost: [['coins', sCost.coins + mCoins], ...sCost.items],
                    stock: [],
                    no_sell_stock: true,
                },
            };
            specStkOffByK.set(sk, {
                modCoins: mCoins,
                promise: solveParallel(specInp, stkOffOpts).then(plan => {
                    if (!plan?.success) return null;
                    const sec = plan?.level_up_preview?.seconds ?? plan?.level_up?.seconds;
                    return { plan, days: sec != null ? sec / 86400 : Infinity, inp: specInp };
                }),
            });
        }
    }

    for (let k = fromRv; k < toRv; k++) {
        const nextRv = k + 1;
        report(`rv_${k}_${nextRv}`, `RV ${k} → ${nextRv}`);
        const rvCost = LEVEL_UP_COSTS[nextRv];
        if (!rvCost) return { success: false, error: `Missing LEVEL_UP_COSTS for RV ${nextRv}` };

        const autoMods = modulesAtRv(k);
        const modStep = computeUpgradeCost(ownedFacilities, ownedFacilities, ownedModules, autoMods, upgradesData);
        ownedModules = modStep.nextOwnedModules;

        const coinsPos = nonLevelPriorities.indexOf('coins');
        const rushPriorities = useJointModel
            ? ['level_up', ...(coinsPos >= 0 ? nonLevelPriorities.slice(0, coinsPos + 1) : nonLevelPriorities)]
            : ['level_up', ...nonLevelPriorities];
        const baseStageInput = {
            ...cleanBase,
            home_level: k,
            e_mode_rv: k,
            modules: ownedModules,
            priorities: rushPriorities,
            maximize_material_work: false,
            daily_coin_expense: dailyCoinExpense,
        };

        const runCandidate = async (candFacilities, extraCoinCost, onPrefixReady = null) => {
            const costList = [['coins', rvCost.coins + extraCoinCost], ...rvCost.items];
            const inp = {
                ...baseStageInput,
                facilities: candFacilities,
                level_up_preview: {
                    cost: costList,
                    stock: stockToPairs(currentStock),
                    no_sell_stock: true,
                },
            };
            const plan = await solve(inp, useJointModel
                ? { skipStaffingRefine: true, skipCoinProof: isRosterPlan, skipRecipeSwitches: true, evaluateCounts, onPrefixReady }
                : { skipStaffingRefine: true, skipRecipeSwitches: true, evaluateCounts, onPrefixReady });
            const sec = plan?.level_up_preview?.seconds ?? plan?.level_up?.seconds;
            return { plan, days: sec != null ? sec / 86400 : Infinity, inp };
        };

        const runFastCandidate = (candFacilities, extraCoinCost) => {
            if (!canFastStageSolve) {
                return null;
            }
            try {
                const costList = [['coins', rvCost.coins + extraCoinCost], ...rvCost.items];
                const swFacs = baseStageInput.always_running ? switchingWorkshops({ ...baseStageInput, facilities: candFacilities }) : [];
                const useSw = swFacs.length > 0;
                const fastBase = {
                    ...baseStageInput,
                    compact_dispatch: true,
                    always_running_recipes: baseStageInput.always_running ? [] : undefined,
                    relax_pair_coverage: isRosterPlan,
                    facilities: structuredClone(candFacilities),
                    level_up: null,
                    level_up_preview: { cost: costList, stock: stockToPairs(currentStock), no_sell_stock: true },
                };
                const lpPruneSolve = (inpObj, stageObj, targetKey, mipOpts) => {
                    const inpJson = JSON.stringify(inpObj);
                    const stageJson = JSON.stringify(stageObj);
                    const useCsrProbe = targetKey
                        ? typeof pkg?.exact_priority_problem_csr === 'function'
                        : typeof pkg?.exact_problem_csr === 'function';
                    const probeProb = useCsrProbe
                        ? decodeCsrProblem(targetKey
                            ? pkg.exact_priority_problem_csr(inpJson, stageJson, targetKey)
                            : pkg.exact_problem_csr(inpJson, stageJson))
                        : (targetKey
                            ? JSON.parse(pkg.exact_priority_problem(inpJson, stageJson, targetKey))
                            : JSON.parse(pkg.exact_problem(inpJson, stageJson)));
                    const probeTarget = probeProb?.csrLp || probeProb?.lp;
                    if (!probeTarget) return null;
                    let keep = null;
                    const lpSol = solveLpRelax(highs, probeTarget, { mode: 'primalNonzero' });
                    if (lpSol?.Status === 'Optimal') {
                        keep = new Set();
                        for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                            if ((col?.Primal || 0) <= 1e-7) continue;
                            const kName = probeProb.variable_keys?.[Number(colName.slice(1))];
                            if (kName?.startsWith('rate:')) keep.add(kName.slice(5).replace(/#\d+$/, '').split('__')[0]);
                        }
                        for (const [n] of rvCost.items) keep.add(n);
                        for (const [n] of stageObj.floors || []) keep.add(n);
                        for (const fac of swFacs) {
                            for (const it of itemsByName.values()) {
                                if (it.facility === fac) keep.add(it.name);
                            }
                        }
                        const q = [...keep];
                        while (q.length) {
                            const cur = itemsByName.get(q.pop());
                            const rawMats = cur?.raw_materials;
                            const matList = Array.isArray(rawMats) ? rawMats : (rawMats ? Object.keys(rawMats) : []);
                            for (const entry of matList) {
                                const mat = Array.isArray(entry) ? entry[0] : entry;
                                if (mat && !keep.has(mat)) { keep.add(mat); q.push(mat); }
                            }
                        }
                    }
                    if (keep?.size) {
                        try {
                            const pInp = { ...inpObj, include_recipes: [...keep] };
                            const pInpJson = JSON.stringify(pInp);
                            const pProb = targetKey
                                ? JSON.parse(pkg.exact_priority_problem(pInpJson, stageJson, targetKey))
                                : JSON.parse(pkg.exact_problem(pInpJson, stageJson));
                            if (pProb?.lp) {
                                const sol = solveLp(highs, pProb, mipOpts);
                                if (sol) return { sol, inpJson: pInpJson, keep };
                            }
                        } catch (_) { /* fall back to unpruned prob */ }
                    }
                    const fullProb = probeProb?.lp
                        ? probeProb
                        : (targetKey
                            ? JSON.parse(pkg.exact_priority_problem(inpJson, stageJson, targetKey))
                            : JSON.parse(pkg.exact_problem(inpJson, stageJson)));
                    if (!fullProb?.lp) return null;
                    const sol = solveLp(highs, fullProb, mipOpts);
                    return sol ? { sol, inpJson, keep } : null;
                };
                const floors = [];
                for (const p of priorities) {
                    if (p === 'crop_variety') continue;
                    if (p === 'level_up' || p === 'coins') break;
                    const pRes = lpPruneSolve(fastBase, { floors }, p, {
                        mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                        mip_max_nodes: 256,
                        mipIterations: 60000,
                    });
                    if (!pRes || !(pRes.sol.objective >= 0)) return null;
                    if (pRes.sol.objective > 1e-9) floors.push([p, pRes.sol.objective * 0.9999]);
                }
                const swInp = useSw
                    ? { ...fastBase, recipe_switching_relaxation: true, recipe_switching_facilities: swFacs, recipe_switching_normal_only: false }
                    : fastBase;
                const paceRes = lpPruneSolve(swInp, { floors }, 'level_up', {
                    mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                    mip_max_nodes: 256,
                    mip_heuristic_effort: 0.4,
                    mipIterations: 80000,
                });
                if (!paceRes || !(paceRes.sol.objective > 1e-9)) return null;
                const pace = paceRes.sol.objective;
                const swDays = 1 / pace;
                const lvIdx = priorities.indexOf('level_up');
                const cIdx = priorities.indexOf('coins');
                if (lvIdx >= 0) {
                    const afterLv = priorities.slice(lvIdx + 1, cIdx >= 0 ? cIdx : priorities.length);
                    for (const p of afterLv) {
                        if (!p || p === 'level_up' || p === 'coins' || p === 'crop_variety') continue;
                        const pRes = lpPruneSolve(swInp, { floors, pace: pace * 0.9999 }, p, {
                            mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                            mip_max_nodes: 256,
                            mipIterations: 60000,
                        });
                        if (pRes && pRes.sol.objective > 1e-9) {
                            floors.push([p, pRes.sol.objective * 0.999]);
                        }
                    }
                }
                const coinStageJson = JSON.stringify({ floors, pace: pace * 0.9999 });
                let coinPlan = null;
                let baselineRatePerSec = 0;
                try {
                    const coinRes = lpPruneSolve({ ...swInp, relax_pair_coverage: false }, { floors, pace: pace * 0.9999 }, null, {
                        mip_rel_gap: isRosterPlan ? 0.01 : 0.002,
                        mip_max_nodes: 128,
                        mipIterations: 60000,
                    });
                    if (coinRes?.sol) {
                        if (Number.isFinite(coinRes.sol.objective) && coinRes.sol.objective > 0) {
                            baselineRatePerSec = coinRes.sol.objective;
                        }
                        const dec = JSON.parse(pkg.exact_plan(coinRes.inpJson, coinStageJson, JSON.stringify({
                            values: coinRes.sol.values,
                            proven: coinRes.sol.proven,
                            bound: Number.isFinite(coinRes.sol.upper) ? coinRes.sol.upper : coinRes.sol.objective,
                        })));
                        if (dec?.success) coinPlan = dec;
                    }
                } catch (_) { /* fall back to runCandidate */ }
                if (!coinPlan?.success) return null;
                let chosenInp = swInp;
                let chosenSwNormalRecipes = null;
                let chosenSwMaxElecOne = null;
                if (useSw && swFacs.length) {
                    const curSum = summarizeRareSwitches(coinPlan, swDays, swFacs, itemsByName, candFacilities);
                    const { byFac: bnByFac, recipes: bnRecipes } = findSwitchingBottleneckRecipes(coinPlan, swDays, swFacs, itemsByName, candFacilities);
                    if (bnRecipes.length > 0 && (curSum.totalSwitches > 0 || curSum.maxCausalDays > swDays + 0.15)) {
                        const tryNormalRecipes = (recipesList, maxElecOneList = []) => {
                            const normalInp = {
                                ...swInp,
                                recipe_switching_normal_only: false,
                                ...(recipesList.length ? { recipe_switching_normal_recipes: recipesList } : {}),
                                ...(maxElecOneList.length ? { recipe_switching_max_electric_one: maxElecOneList } : {}),
                            };
                            let normalPace = pace * 0.9999;
                            const allowBaseRelaxEnv = !isRosterPlan && !Object.values(normalInp.season_crop_minimums || {}).some(c => c > 0);
                            let normalCoinRes = lpPruneSolve({ ...normalInp, relax_pair_coverage: false, ...(allowBaseRelaxEnv ? { relax_env_coverage: true } : {}) }, { floors, pace: normalPace }, null, {
                                mip_rel_gap: isRosterPlan ? 0.01 : 0.002,
                                mip_max_nodes: 128,
                                mipIterations: 60000,
                            });
                            if (!normalCoinRes?.sol) {
                                normalPace = pace * 0.999;
                                normalCoinRes = lpPruneSolve({ ...normalInp, relax_pair_coverage: false, ...(allowBaseRelaxEnv ? { relax_env_coverage: true } : {}) }, { floors, pace: normalPace }, null, {
                                    mip_rel_gap: isRosterPlan ? 0.01 : 0.002,
                                    mip_max_nodes: 128,
                                    mipIterations: 60000,
                                });
                            }
                            if (!normalCoinRes?.sol || !Number.isFinite(normalCoinRes.sol.objective)
                                || normalCoinRes.sol.objective < Math.max(baselineRatePerSec, coinPlan.rate_per_second || 0) * 0.995) {
                                return null;
                            }
                            const normalDec = JSON.parse(pkg.exact_plan(normalCoinRes.inpJson, JSON.stringify({ floors, pace: normalPace }), JSON.stringify({
                                values: normalCoinRes.sol.values,
                                proven: normalCoinRes.sol.proven,
                                bound: Number.isFinite(normalCoinRes.sol.upper) ? normalCoinRes.sol.upper : normalCoinRes.sol.objective,
                            })));
                            if (!normalDec?.success) return null;
                            return { normalInp, normalCoinRes, normalDec, summary: summarizeRareSwitches(normalDec, swDays, swFacs, itemsByName, candFacilities) };
                        };
                        try {
                            let trial = tryNormalRecipes(bnRecipes);
                            if (trial && (trial.summary.totalSwitches < curSum.totalSwitches || trial.summary.maxCausalDays < curSum.maxCausalDays - 0.05)) {
                                // Keep manual override ONLY for facilities where it actually reduced switches or causal days.
                                if (bnByFac.size > 1) {
                                    const helpful = [];
                                    for (const [fac, recs] of bnByFac) {
                                        const cFac = curSum.byFac.get(fac) || { switches: 0, doneDays: swDays };
                                        const nFac = trial.summary.byFac.get(fac) || { switches: 0, doneDays: swDays };
                                        if (nFac.switches < cFac.switches || nFac.doneDays < cFac.doneDays - 0.05) {
                                            helpful.push(...recs);
                                        }
                                    }
                                    if (helpful.length > 0 && helpful.length < bnRecipes.length) {
                                        const trimmed = tryNormalRecipes(helpful);
                                        if (trimmed && trimmed.summary.totalSwitches <= trial.summary.totalSwitches && trimmed.summary.maxCausalDays <= trial.summary.maxCausalDays + 0.05) {
                                            trial = trimmed;
                                            bnRecipes.splice(0, bnRecipes.length, ...helpful);
                                        }
                                    }
                                }
                                // When a bottleneck recipe still uses 2 units (#1 100% + #2 small overflow),
                                // let #2 run in E-mode (<= 1 electric unit) instead of hiring a second manual worker!
                                let finalNormal = [...bnRecipes];
                                let finalMaxElecOne = [];
                                const { keepNormal, maxElecOne } = splitOverflowForMaxElecOne(trial.normalDec, bnRecipes);
                                if (maxElecOne.length > 0) {
                                    const hybrid = tryNormalRecipes(keepNormal, maxElecOne);
                                    if (hybrid && hybrid.summary.totalSwitches <= trial.summary.totalSwitches && hybrid.summary.maxCausalDays <= trial.summary.maxCausalDays + 0.05) {
                                        trial = hybrid;
                                        finalNormal = keepNormal;
                                        finalMaxElecOne = maxElecOne;
                                    }
                                }
                                coinPlan = trial.normalDec;
                                chosenInp = trial.normalInp;
                                chosenSwNormalRecipes = finalNormal.length ? finalNormal : null;
                                chosenSwMaxElecOne = finalMaxElecOne.length ? finalMaxElecOne : null;
                                baselineRatePerSec = Math.max(baselineRatePerSec, trial.normalCoinRes.sol.objective);
                            }
                        } catch (_) { /* keep E-mode switching plan */ }
                    }
                }
                // When Stockpile is OFF (!useJointModel), coinPlan is the final stage plan (no joint MILP
                // follows), so enforce always_running on its active non-switching recipes.
                if (!useJointModel && baseStageInput.always_running && coinPlan?.success) {
                    const arChecked = new Set();
                    for (let arIt = 0; arIt < 2; arIt++) {
                        let added = false;
                        for (const row of coinPlan.coin_items || []) {
                            if (row.status === 'producing' && row.item_name && !arChecked.has(row.item_name)) {
                                arChecked.add(row.item_name);
                                added = true;
                            }
                        }
                        if (!added) break;
                        const allowArRelaxEnv = !isRosterPlan && !Object.values(chosenInp.season_crop_minimums || {}).some(c => c > 0);
                        const arRes = lpPruneSolve(
                            { ...chosenInp, relax_pair_coverage: false, ...(allowArRelaxEnv ? { relax_env_coverage: true } : {}), always_running_recipes: [...arChecked] },
                            { floors, pace: pace * 0.999 },
                            null,
                            { mip_rel_gap: 0.002, mip_max_nodes: 128, mipIterations: 60000 },
                        );
                        if (!arRes?.sol) break;
                        const arDec = JSON.parse(pkg.exact_plan(arRes.inpJson, JSON.stringify({ floors, pace: pace * 0.999 }), JSON.stringify({
                            values: arRes.sol.values,
                            proven: arRes.sol.proven,
                            bound: Number.isFinite(arRes.sol.upper) ? arRes.sol.upper : arRes.sol.objective,
                        })));
                        if (!arDec?.success) break;
                        coinPlan = arDec;
                        if (Number.isFinite(arRes.sol.objective) && arRes.sol.objective > 0) {
                            baselineRatePerSec = arRes.sol.objective;
                        }
                    }
                }
                const actualPlanDays = (coinPlan?.level_up_preview?.seconds || coinPlan?.level_up?.seconds || 0) / 86400;
                return {
                    plan: coinPlan,
                    days: Math.max(swDays * 1.0001, actualPlanDays),
                    inp: chosenInp,
                    fastSwitched: useSw,
                    swFacs,
                    swNormalRecipes: chosenSwNormalRecipes,
                    swMaxElecOne: chosenSwMaxElecOne,
                    fastFloors: floors,
                    baselineRatePerSec: Math.max(baselineRatePerSec, coinPlan.rate_per_second || 0),
                };
            } catch (_) {
                return null;
            }
        };

        const buildLpCandidateInput = (candFacilities, extraCoinCost) => {
            const swFacs = cleanBase.always_running
                ? switchingWorkshops({ ...baseStageInput, facilities: candFacilities })
                : [];
            return {
                ...baseStageInput,
                compact_dispatch: true,
                always_running_recipes: baseStageInput.always_running ? [] : undefined,
                ...(swFacs.length ? {
                    recipe_switching_relaxation: true,
                    recipe_switching_facilities: swFacs,
                    recipe_switching_normal_only: false,
                } : {}),
                facilities: candFacilities,
                level_up: { cost: [['coins', rvCost.coins + extraCoinCost], ...rvCost.items], stock: stockToPairs(currentStock), no_sell_stock: true },
            };
        };
        const lpCandidateDays = (candFacilities, extraCoinCost) =>
            evalLevelUpLpDays(pkg, highs, buildLpCandidateInput(candFacilities, extraCoinCost));

        const unlocked = simpleSetup(k).facilities;
        const sameFacs = facilitiesEqual(ownedFacilities, unlocked);
        const buildCandInput = (candFacilities, extraCoinCost) => ({
            ...baseStageInput,
            facilities: candFacilities,
            level_up_preview: {
                cost: [['coins', rvCost.coins + extraCoinCost], ...rvCost.items],
                stock: stockToPairs(currentStock),
                no_sell_stock: true,
            },
        });
        const candParallelOpts = useJointModel ? { skipStaffingRefine: true, skipCoinProof: isRosterPlan, skipRecipeSwitches: true } : { skipStaffingRefine: true, skipRecipeSwitches: true };
        const specStkOffEntry = (stockToPairs(currentStock).length === 0) ? specStkOffByK.get(k) : null;
        const specCand2Promise = (specStkOffEntry && specStkOffEntry.modCoins === modStep.moduleCoins)
            ? specStkOffEntry.promise
            : ((k === toRv - 1 && !sameFacs && solveParallel && isRosterPlan && useJointModel)
                ? solveParallel(buildCandInput(unlocked, modStep.moduleCoins), candParallelOpts).then(plan => {
                    if (!plan?.success) return null;
                    const sec = plan?.level_up_preview?.seconds ?? plan?.level_up?.seconds;
                    return { plan, days: sec != null ? sec / 86400 : Infinity, inp: buildCandInput(unlocked, modStep.moduleCoins) };
                })
                : null);
        let lp1 = NaN, lp2 = NaN;
        if (!sameFacs) {
            if (evalLpDays) {
                const lp2Promise = evalLpDays(buildLpCandidateInput(unlocked, modStep.moduleCoins));
                lp1 = lpCandidateDays(ownedFacilities, modStep.moduleCoins);
                lp2 = await lp2Promise;
                if (!Number.isFinite(lp2)) lp2 = lpCandidateDays(unlocked, modStep.moduleCoins);
            } else {
                lp1 = lpCandidateDays(ownedFacilities, modStep.moduleCoins);
                lp2 = lpCandidateDays(unlocked, modStep.moduleCoins);
            }
        }
        const skipCand1 = Number.isFinite(lp1) && Number.isFinite(lp2) && lp2 < lp1 - 1e-2;
        // Don't skip Candidate 2 on a tie (lp1 ≈ lp2): upgrading facilities at RV k can earn
        // significantly more coins during a long material-bottlenecked stage (e.g. RV 24 → 25).
        const skipCand2 = sameFacs || (Number.isFinite(lp1) && Number.isFinite(lp2) && lp1 < lp2 - 1e-3);

        let swLpSpec = null;
        const makeSwOnPrefixReady = (candFacilities, extraCoinCost) => {
            if (!cleanBase.always_running || !evalSwLpParallel || typeof pkg?.exact_priority_problem !== 'function') {
                return null;
            }
            const swFacs = switchingWorkshops({ ...baseStageInput, facilities: candFacilities });
            if (!swFacs.length) return null;
            return (prefixFloors) => {
                if (!Array.isArray(prefixFloors)) return;
                const swInp = {
                    ...baseStageInput,
                    compact_dispatch: true,
                    always_running_recipes: [],
                    relax_pair_coverage: true,
                    recipe_switching_relaxation: true,
                    recipe_switching_facilities: swFacs,
                    recipe_switching_normal_only: false,
                    facilities: structuredClone(candFacilities),
                    level_up: null,
                    level_up_preview: {
                        cost: [['coins', rvCost.coins + extraCoinCost], ...rvCost.items],
                        stock: stockToPairs(currentStock),
                        no_sell_stock: true,
                    },
                };
                const swInpJson = JSON.stringify(swInp);
                const floorsJson = JSON.stringify({ floors: prefixFloors });
                swLpSpec = {
                    candFacilities,
                    extraCoinCost,
                    prefixFloors,
                    swInp,
                    swInpJson,
                    swFacs,
                    promise: evalSwLpParallel(swInpJson, floorsJson, isRosterPlan),
                };
            };
        };

        // Candidate 1: keep current ownedFacilities (0 building upgrade cost)
        const cand1Inp = !skipCand1 ? buildCandInput(ownedFacilities, modStep.moduleCoins) : null;
        let cand1 = !skipCand1 ? runFastCandidate(ownedFacilities, modStep.moduleCoins) : null;
        const cand1Promise = (!cand1 && cand1Inp && !skipCand2 && solveParallel)
            ? solveParallel(cand1Inp, candParallelOpts).then(plan => {
                if (!plan?.success) return null;
                const sec = plan?.level_up_preview?.seconds ?? plan?.level_up?.seconds;
                return { plan, days: sec != null ? sec / 86400 : Infinity, inp: cand1Inp };
            })
            : null;
        if (!cand1 && !skipCand1 && !cand1Promise) cand1 = await runCandidate(ownedFacilities, modStep.moduleCoins, makeSwOnPrefixReady(ownedFacilities, modStep.moduleCoins));

        // Candidate 2: unlocked simpleSetup(k) caps + fixed-point building upgrade cost
        let cand2 = null;
        let cand2Cost = { totalCoins: modStep.moduleCoins, facilityCoins: 0, nextOwnedFacilities: ownedFacilities, upgrades: modStep.upgrades };
        if (!skipCand2) {
            cand2 = runFastCandidate(unlocked, modStep.moduleCoins) || (specCand2Promise ? await specCand2Promise : null) || await runCandidate(unlocked, modStep.moduleCoins, makeSwOnPrefixReady(unlocked, modStep.moduleCoins));
            if (cand2.plan?.success) {
                let prevFacCoins = -1;
                for (let iter = 0; iter < 1; iter++) {
                    const usedFacs = extractUsedFacilities(cand2.plan, ownedFacilities, recipeLevelByName, unlocked);
                    cand2Cost = computeUpgradeCost(ownedFacilities, usedFacs, ownedModules, ownedModules, upgradesData);
                    if (cand2Cost.facilityCoins <= rvCost.coins * 0.005 || cand2Cost.facilityCoins === prevFacCoins) break;
                    const coinRatePerDay = (cand2.plan.rate_per_second || 0) * 86400 - dailyCoinExpense;
                    const totalCoinNeed = Math.max(0, rvCost.coins + modStep.moduleCoins + cand2Cost.facilityCoins - (currentStock.coins || 0));
                    const coinDays = totalCoinNeed <= 1e-6 ? 0 : (coinRatePerDay > 1e-6 ? totalCoinNeed / coinRatePerDay : Infinity);
                    if (Number.isFinite(coinDays) && coinDays <= cand2.days + 1e-4) break;
                    prevFacCoins = cand2Cost.facilityCoins;
                    const re = runFastCandidate(usedFacs, modStep.moduleCoins + cand2Cost.facilityCoins) || await runCandidate(usedFacs, modStep.moduleCoins + cand2Cost.facilityCoins, makeSwOnPrefixReady(usedFacs, modStep.moduleCoins + cand2Cost.facilityCoins));
                    if (!re.plan?.success || !Number.isFinite(re.days)) break;
                    cand2 = re;
                }
            }
        }
        if (cand1Promise) {
            cand1 = await cand1Promise;
            if (!cand1) cand1 = await runCandidate(ownedFacilities, modStep.moduleCoins, makeSwOnPrefixReady(ownedFacilities, modStep.moduleCoins));
        }
        if (skipCand1 && !cand2?.plan?.success) {
            cand1 = runFastCandidate(ownedFacilities, modStep.moduleCoins) || await runCandidate(ownedFacilities, modStep.moduleCoins, makeSwOnPrefixReady(ownedFacilities, modStep.moduleCoins));
        }

        const cand1Net = (cand1?.plan?.rate_per_second || 0) * 86400 * (cand1?.days || 0);
        const cand2Net = (cand2?.plan?.rate_per_second || 0) * 86400 * (cand2?.days || 0) - cand2Cost.facilityCoins;
        const useCand2 = cand2?.plan?.success && (
            !cand1?.plan?.success ||
            cand2.days < cand1.days - 1e-4 ||
            (Math.abs(cand2.days - cand1.days) <= 1e-4 && (
                cand2Cost.facilityCoins < 1e-3 ||
                cand2Net > cand1Net + 1
            ))
        );
        const chosen = useCand2 ? cand2 : cand1;
        if (!chosen?.plan?.success) {
            return { success: false, error: `Stage RV ${k} → ${nextRv} failed: ${chosen.plan?.error || 'infeasible'}` };
        }

        const chosenUpgrades = useCand2
            ? [...modStep.upgrades, ...cand2Cost.upgrades]
            : modStep.upgrades;
        const stageUpCoins = modStep.moduleCoins + (useCand2 ? cand2Cost.facilityCoins : 0);
        if (useCand2) ownedFacilities = cand2Cost.nextOwnedFacilities;

        const stageCostList = [['coins', rvCost.coins + stageUpCoins], ...rvCost.items];
        const floors = chosen.fastFloors ?? (chosen.plan.priorities || [])
            .filter(p => beforeCoins.has(p.target))
            .map(p => [p.target, p.per_second]);
        let stageDays = chosen.days;
        let stageSwitchFacs = chosen.fastSwitched ? chosen.swFacs : null;
        let stageSwitchNormalRecipes = chosen.fastSwitched ? (chosen.swNormalRecipes || null) : null;
        let stageSwitchMaxElecOne = chosen.fastSwitched ? (chosen.swMaxElecOne || null) : null;
        let swDecodedPlan = chosen.fastSwitched ? chosen.plan : null;
        if (!chosen.fastSwitched && cleanBase.always_running && typeof pkg?.exact_priority_problem === 'function') {
            try {
                const floorsMatch = (a, b) => {
                    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
                    const mb = new Map(b);
                    for (const [k, v] of a) {
                        if (!mb.has(k)) return false;
                        const vb = mb.get(k);
                        if (Math.abs(v - vb) > 1e-5 * Math.max(1, Math.abs(v), Math.abs(vb))) return false;
                    }
                    return true;
                };
                const swMatch = Boolean(
                    swLpSpec
                    && (facilitiesEqual(swLpSpec.candFacilities, ownedFacilities) || useCand2)
                    && Math.abs(swLpSpec.extraCoinCost - stageUpCoins) <= 1e-6
                    && floorsMatch(swLpSpec.prefixFloors, floors)
                );
                let swInp = null, swInpJson = null, swFacs = null, swProb = null;
                let prefetched = swMatch ? await swLpSpec.promise : null;
                let lpObj = NaN;
                const keepRecipes = new Set();
                const keepVariants = new Set();
                if (prefetched && Number.isFinite(prefetched.obj)) {
                    lpObj = prefetched.obj;
                    if (facilitiesEqual(swLpSpec.candFacilities, ownedFacilities)) {
                        swInp = swLpSpec.swInp;
                        swInpJson = swLpSpec.swInpJson;
                    } else {
                        swInp = { ...swLpSpec.swInp, facilities: structuredClone(ownedFacilities) };
                        swInpJson = JSON.stringify(swInp);
                    }
                    swFacs = swLpSpec.swFacs;
                    for (const rName of prefetched.keepRecipes || []) keepRecipes.add(rName);
                    for (const vName of prefetched.keepVariants || []) keepVariants.add(vName);
                } else if (!prefetched) {
                    swFacs = switchingWorkshops({ ...baseStageInput, facilities: ownedFacilities });
                    if (swFacs.length > 0) {
                        swInp = {
                            ...baseStageInput,
                            compact_dispatch: true,
                            always_running_recipes: [],
                            relax_pair_coverage: true,
                            recipe_switching_relaxation: true,
                            recipe_switching_facilities: swFacs,
                            recipe_switching_normal_only: false,
                            facilities: structuredClone(ownedFacilities),
                            level_up: null,
                            level_up_preview: { cost: stageCostList, stock: stockToPairs(currentStock), no_sell_stock: true },
                        };
                        swInpJson = JSON.stringify(swInp);
                        const swLpRes = evalSwProbLp(pkg, highs, swInpJson, JSON.stringify({ floors }), isRosterPlan);
                        if (swLpRes) {
                            lpObj = swLpRes.obj;
                            for (const rName of swLpRes.keepRecipes) keepRecipes.add(rName);
                            for (const vName of swLpRes.keepVariants) keepVariants.add(vName);
                        }
                    }
                }
                if (swFacs?.length > 0 && lpObj > 1e-9 && (1 / lpObj) < stageDays - 0.05) {
                    if (isRosterPlan) {
                        for (const rt of chosen.plan.roster_routes || []) {
                            if (rt?.item && rt.member != null) keepVariants.add(`${rt.item}__by${rt.member}`);
                        }
                    }
                    for (const it of chosen.plan.coin_items || []) {
                        if (it.status === 'producing' && it.item_name) keepRecipes.add(it.item_name);
                    }
                    for (const [n] of rvCost.items) keepRecipes.add(n);
                    for (const [n] of floors) keepRecipes.add(n);
                    const swFacSet = new Set(swFacs);
                    for (const it of itemsByName.values()) {
                        if (swFacSet.has(it.facility)) keepRecipes.add(it.name);
                    }
                    const queue = [...keepRecipes];
                    while (queue.length) {
                        const cur = itemsByName.get(queue.pop());
                        const rawMats = cur?.raw_materials;
                        const matList = Array.isArray(rawMats) ? rawMats : (rawMats ? Object.keys(rawMats) : []);
                        for (const entry of matList) {
                            const mat = Array.isArray(entry) ? entry[0] : entry;
                            if (mat && !keepRecipes.has(mat)) {
                                keepRecipes.add(mat);
                                queue.push(mat);
                            }
                        }
                    }
                    let solveInpJson = swInpJson;
                    let swSol = null;
                    try {
                        const prunedInpJson = JSON.stringify({
                            ...swInp,
                            include_recipes: [...keepRecipes],
                            ...(isRosterPlan && keepVariants.size > 0 ? { include_variants: [...keepVariants] } : {}),
                        });
                        const prunedProb = JSON.parse(pkg.exact_priority_problem(prunedInpJson, JSON.stringify({ floors }), 'level_up'));
                        if (prunedProb?.lp) {
                            const candSol = solveLp(highs, prunedProb, {
                                mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: isRosterPlan ? 0.15 : 0.4,
                                mipIterations: 80000,
                            });
                            if (candSol && candSol.objective > 1e-9 && (1 / candSol.objective) < stageDays - 0.05) {
                                swSol = candSol;
                                solveInpJson = prunedInpJson;
                            }
                        }
                    } catch (_) { /* fall back to full swProb */ }
                    if (!swSol) {
                        swProb ??= JSON.parse(pkg.exact_priority_problem(swInpJson, JSON.stringify({ floors }), 'level_up'));
                        if (swProb?.lp) {
                            swSol = solveLp(highs, swProb, {
                                mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: 0.4,
                                mipIterations: 120000,
                            });
                        }
                    }
                    if (swSol && swSol.objective > 1e-9) {
                        const swDays = 1 / swSol.objective;
                        if (swDays < stageDays - 0.05) {
                            let dec = null;
                            let swDaysEff = swDays;
                            const tryDecodeSw = (inpJson, solObj) => {
                                try {
                                    const swStageJson = JSON.stringify({ floors, pace: solObj.objective });
                                    const parsed = JSON.parse(pkg.exact_plan(
                                        inpJson,
                                        swStageJson,
                                        JSON.stringify({
                                            values: solObj.values,
                                            proven: solObj.proven,
                                            bound: Number.isFinite(solObj.upper) ? solObj.upper : solObj.objective,
                                        }),
                                    ));
                                    if (parsed?.success) return parsed;
                                } catch (_) { /* fall back */ }
                                return null;
                            };
                            dec = tryDecodeSw(solveInpJson, swSol);
                            if (!dec && typeof pkg?.exact_problem === 'function') {
                                // The level_up-only MIP has zero objective weight on coins and can pick
                                // a zero-net-coin vertex that exact_plan rejects as non-profitable.
                                // Maximize coins at the proven pace (and retry with exact pair coverage
                                // if relaxed pair coverage still cannot decode).
                                for (const forceExactPairs of (swInp.relax_pair_coverage ? [false, true] : [false])) {
                                    try {
                                        const coinSwInpJson = forceExactPairs
                                            ? JSON.stringify({ ...JSON.parse(solveInpJson), relax_pair_coverage: false })
                                            : solveInpJson;
                                        let paceObj = swSol.objective;
                                        if (forceExactPairs) {
                                            const exactSwProb = JSON.parse(pkg.exact_priority_problem(coinSwInpJson, JSON.stringify({ floors }), 'level_up'));
                                            if (!exactSwProb?.lp) continue;
                                            const exactSwSol = solveLp(highs, exactSwProb, {
                                                mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                                                mip_max_nodes: 256,
                                                mip_heuristic_effort: isRosterPlan ? 0.15 : 0.4,
                                                mipIterations: 80000,
                                            });
                                            if (!exactSwSol || !(exactSwSol.objective > 1e-9) || (1 / exactSwSol.objective) >= stageDays - 0.05) continue;
                                            paceObj = exactSwSol.objective;
                                        }
                                        const paceStage = JSON.stringify({ floors, pace: paceObj * 0.9999 });
                                        const coinProb = JSON.parse(pkg.exact_problem(coinSwInpJson, paceStage));
                                        if (!coinProb?.lp) continue;
                                        const coinSol = solveLp(highs, coinProb, {
                                            mip_rel_gap: 0.01,
                                            mip_max_nodes: 32,
                                            mip_heuristic_effort: 0.2,
                                            mipIterations: 25000,
                                        });
                                        if (coinSol?.values) {
                                            const parsed = JSON.parse(pkg.exact_plan(
                                                coinSwInpJson,
                                                paceStage,
                                                JSON.stringify({
                                                    values: coinSol.values,
                                                    proven: coinSol.proven,
                                                    bound: Number.isFinite(coinSol.upper) ? coinSol.upper : coinSol.objective,
                                                }),
                                            ));
                                            if (parsed?.success) {
                                                solveInpJson = coinSwInpJson;
                                                swDaysEff = 1 / (paceObj * 0.9999);
                                                dec = parsed;
                                                break;
                                            }
                                        }
                                    } catch (_) { /* try next fallback */ }
                                }
                            }
                            const curSum = dec
                                ? summarizeRareSwitches(dec, swDaysEff, swFacs, itemsByName, ownedFacilities)
                                : { totalSwitches: 0, maxCausalDays: swDaysEff, byFac: new Map() };
                            const causalDays = curSum.maxCausalDays;
                            const effectiveSwDays = Math.max(swDaysEff, causalDays);
                            const origStageDays = stageDays;
                            let swAccepted = effectiveSwDays < origStageDays - 0.05;
                            if (swDaysEff < origStageDays - 0.05) {
                                if (swAccepted) {
                                    stageDays = swDaysEff * 1.0001;
                                    stageSwitchFacs = swFacs;
                                    if (dec) swDecodedPlan = dec;
                                }
                                // Only move bottleneck Tier-0 recipe(s) out of E-mode onto fast manual
                                // workers (e.g. Fire 4 / Artisanship 4) when it genuinely reduces switches
                                // or speeds up causal completion; keep higher tiers (#2, #3, #4) in E-mode.
                                const { byFac: bnByFac, recipes: bnRecipes } = dec
                                    ? findSwitchingBottleneckRecipes(dec, swDaysEff, swFacs, itemsByName, ownedFacilities)
                                    : { byFac: new Map(), recipes: [] };
                                if (dec && bnRecipes.length > 0 && (curSum.totalSwitches > 0 || causalDays > swDaysEff + 0.15)) {
                                    const tryNormStage = (recipesList, maxElecOneList = []) => {
                                        const normInp = {
                                            ...swInp,
                                            ...(swDaysEff !== swDays ? { relax_pair_coverage: false } : {}),
                                            recipe_switching_normal_only: false,
                                            ...(recipesList.length ? { recipe_switching_normal_recipes: recipesList } : {}),
                                            ...(maxElecOneList.length ? { recipe_switching_max_electric_one: maxElecOneList } : {}),
                                            include_recipes: [...keepRecipes],
                                        };
                                        const normInpJson = JSON.stringify(normInp);
                                        const normProb = JSON.parse(pkg.exact_priority_problem(normInpJson, JSON.stringify({ floors }), 'level_up'));
                                        if (!normProb?.lp) return null;
                                        const minNormObj = 1 / (swDaysEff * 1.005);
                                        const normSol = solveLp(highs, normProb, {
                                            mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                                            mip_max_nodes: 256,
                                            mip_heuristic_effort: isRosterPlan ? 0.15 : 0.4,
                                            mip_pscost_minreliable: 2,
                                            mip_heuristic_run_feasibility_jump: false,
                                            minDual: minNormObj - 1e-9,
                                            mipIterations: 80000,
                                        });
                                        if (!normSol || !(normSol.objective > 1e-9) || (1 / normSol.objective) > swDaysEff * 1.005) return null;
                                        const normDays = 1 / normSol.objective;
                                        const normDec = JSON.parse(pkg.exact_plan(
                                            normInpJson,
                                            JSON.stringify({ floors, pace: normSol.objective }),
                                            JSON.stringify({
                                                values: normSol.values,
                                                proven: normSol.proven,
                                                bound: Number.isFinite(normSol.upper) ? normSol.upper : normSol.objective,
                                            }),
                                        ));
                                        if (!normDec?.success) return null;
                                        return { normDays, normDec, summary: summarizeRareSwitches(normDec, normDays, swFacs, itemsByName, ownedFacilities) };
                                    };
                                    try {
                                        let trial = tryNormStage(bnRecipes);
                                        const trialAccepted = trial && (swAccepted
                                            ? (trial.summary.totalSwitches < curSum.totalSwitches || trial.summary.maxCausalDays < causalDays - 0.05)
                                            : (Math.max(trial.normDays, trial.summary.maxCausalDays) < origStageDays - 0.05));
                                        if (trialAccepted) {
                                            if (bnByFac.size > 1) {
                                                const helpful = [];
                                                for (const [fac, recs] of bnByFac) {
                                                    const cFac = curSum.byFac.get(fac) || { switches: 0, doneDays: swDaysEff };
                                                    const nFac = trial.summary.byFac.get(fac) || { switches: 0, doneDays: trial.normDays };
                                                    if (nFac.switches < cFac.switches || nFac.doneDays < cFac.doneDays - 0.05) {
                                                        helpful.push(...recs);
                                                    }
                                                }
                                                if (helpful.length > 0 && helpful.length < bnRecipes.length) {
                                                    const trimmed = tryNormStage(helpful);
                                                    if (trimmed && trimmed.summary.totalSwitches <= trial.summary.totalSwitches && trimmed.summary.maxCausalDays <= trial.summary.maxCausalDays + 0.05) {
                                                        trial = trimmed;
                                                        bnRecipes.splice(0, bnRecipes.length, ...helpful);
                                                    }
                                                }
                                            }
                                            let finalNormal = [...bnRecipes];
                                            let finalMaxElecOne = [];
                                            const { keepNormal, maxElecOne } = splitOverflowForMaxElecOne(trial.normDec, bnRecipes);
                                            if (maxElecOne.length > 0) {
                                                const hybrid = tryNormStage(keepNormal, maxElecOne);
                                                if (hybrid && hybrid.summary.totalSwitches <= trial.summary.totalSwitches && hybrid.summary.maxCausalDays <= trial.summary.maxCausalDays + 0.05) {
                                                    trial = hybrid;
                                                    finalNormal = keepNormal;
                                                    finalMaxElecOne = maxElecOne;
                                                }
                                            }
                                            swAccepted = true;
                                            stageSwitchFacs = swFacs;
                                            stageDays = trial.normDays * 1.0001;
                                            stageSwitchNormalRecipes = finalNormal.length ? finalNormal : null;
                                            stageSwitchMaxElecOne = finalMaxElecOne.length ? finalMaxElecOne : null;
                                            swDecodedPlan = trial.normDec;
                                        }
                                    } catch (_) { /* keep E-mode switching plan */ }
                                }
                                // When Stockpile is OFF (!useJointModel), swDecodedPlan came from the
                                // level_up-only MIP; optimize post-level_up priorities & coins at stageDays.
                                if (swAccepted && !useJointModel && swDecodedPlan?.success && typeof pkg?.exact_problem === 'function') {
                                    try {
                                        const coinSwBase = {
                                            ...swInp,
                                            relax_pair_coverage: false,
                                            ...(!isRosterPlan && !Object.values(swInp.season_crop_minimums || {}).some(c => c > 0) ? { relax_env_coverage: true } : {}),
                                            ...(stageSwitchNormalRecipes ? { recipe_switching_normal_recipes: stageSwitchNormalRecipes } : {}),
                                            ...(stageSwitchMaxElecOne ? { recipe_switching_max_electric_one: stageSwitchMaxElecOne } : {}),
                                        };
                                        const fixedPace = (1 / stageDays) * 0.9999;
                                        const postFloors = floors.map(([n, v]) => [n, v]);
                                        const lvIdxSw = priorities.indexOf('level_up');
                                        const cIdxSw = priorities.indexOf('coins');
                                        const afterLvSw = lvIdxSw >= 0
                                            ? priorities.slice(lvIdxSw + 1, cIdxSw >= 0 ? cIdxSw : priorities.length)
                                            : [];
                                        const coinKeep = new Set(keepRecipes);
                                        const coinKeepVars = new Set(keepVariants);
                                        const addPlanKeep = (pl) => {
                                            for (const it of pl?.coin_items || []) {
                                                if (it.status === 'producing' && it.item_name) coinKeep.add(it.item_name);
                                            }
                                            if (isRosterPlan) {
                                                for (const rt of pl?.roster_routes || []) {
                                                    if (rt?.item && rt.member != null) coinKeepVars.add(`${rt.item}__by${rt.member}`);
                                                }
                                            }
                                        };
                                        addPlanKeep(swDecodedPlan);
                                        const coinBaseJson = JSON.stringify(coinSwBase);
                                        const coinProbeStageJson = JSON.stringify({ floors: postFloors, pace: fixedPace });
                                        const coinProbeProb = typeof pkg?.exact_problem_csr === 'function'
                                            ? decodeCsrProblem(pkg.exact_problem_csr(coinBaseJson, coinProbeStageJson))
                                            : JSON.parse(pkg.exact_problem(coinBaseJson, coinProbeStageJson));
                                        const coinProbeTarget = coinProbeProb?.csrLp || coinProbeProb?.lp;
                                        if (coinProbeTarget) {
                                            const lpSol = solveLpRelax(highs, coinProbeTarget, { mode: 'primalNonzero' });
                                            if (lpSol?.Status === 'Optimal') {
                                                for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                                                    if ((col?.Primal || 0) <= 1e-7) continue;
                                                    const kName = coinProbeProb.variable_keys?.[Number(colName.slice(1))];
                                                    if (kName?.startsWith('rate:')) {
                                                        const raw = kName.slice(5).replace(/#\d+$/, '');
                                                        coinKeep.add(raw.split('__')[0]);
                                                        if (isRosterPlan && raw.includes('__by')) coinKeepVars.add(raw);
                                                    }
                                                }
                                            }
                                        }
                                        const expandDeps = (set) => {
                                            const q = [...set];
                                            while (q.length) {
                                                const cur = itemsByName.get(q.pop());
                                                const rawMats = cur?.raw_materials;
                                                const matList = Array.isArray(rawMats) ? rawMats : (rawMats ? Object.keys(rawMats) : []);
                                                for (const entry of matList) {
                                                    const mat = Array.isArray(entry) ? entry[0] : entry;
                                                    if (mat && !set.has(mat)) { set.add(mat); q.push(mat); }
                                                }
                                            }
                                        };
                                        expandDeps(coinKeep);
                                        const arChecked = new Set();
                                        let bestCoinDec = null;
                                        for (let arIt = 0; arIt < 2; arIt++) {
                                            const arInp = {
                                                ...coinSwBase,
                                                always_running_recipes: [...arChecked],
                                                include_recipes: [...coinKeep],
                                                ...(isRosterPlan && coinKeepVars.size > 0 ? { include_variants: [...coinKeepVars] } : {}),
                                            };
                                            const arInpJson = JSON.stringify(arInp);
                                            const curFloors = postFloors.map(([n, v]) => [n, v]);
                                            if (arIt === 0) {
                                                for (const p of afterLvSw) {
                                                    if (!p || p === 'level_up' || p === 'coins' || p === 'crop_variety') continue;
                                                    const pProb = JSON.parse(pkg.exact_priority_problem(arInpJson, JSON.stringify({ floors: curFloors, pace: fixedPace }), p));
                                                    if (!pProb?.lp) continue;
                                                    const pSol = solveLp(highs, pProb, {
                                                        mip_rel_gap: isRosterPlan ? 0.005 : 0.001,
                                                        mip_max_nodes: 128,
                                                        mipIterations: 60000,
                                                    });
                                                    if (pSol && pSol.objective > 1e-9) {
                                                        curFloors.push([p, pSol.objective * 0.999]);
                                                        postFloors.push([p, pSol.objective * 0.999]);
                                                    }
                                                }
                                            }
                                            const cStageJson = JSON.stringify({ floors: curFloors, pace: fixedPace });
                                            const cProb = JSON.parse(pkg.exact_problem(arInpJson, cStageJson));
                                            if (!cProb?.lp) break;
                                            const cSol = solveLp(highs, cProb, {
                                                mip_rel_gap: isRosterPlan ? 0.005 : 0.002,
                                                mip_max_nodes: 160,
                                                mip_heuristic_effort: 0.25,
                                                mip_pscost_minreliable: 2,
                                                mip_heuristic_run_feasibility_jump: false,
                                                mipIterations: 80000,
                                            });
                                            if (!cSol) break;
                                            const cDec = JSON.parse(pkg.exact_plan(arInpJson, cStageJson, JSON.stringify({
                                                values: cSol.values,
                                                proven: cSol.proven,
                                                bound: Number.isFinite(cSol.upper) ? cSol.upper : cSol.objective,
                                            })));
                                            if (!cDec?.success) break;
                                            bestCoinDec = cDec;
                                            let added = false;
                                            for (const row of cDec.coin_items || []) {
                                                if (row.status === 'producing' && row.item_name && !arChecked.has(row.item_name)) {
                                                    arChecked.add(row.item_name);
                                                    added = true;
                                                }
                                            }
                                            if (!added) break;
                                        }
                                        if (bestCoinDec?.success) swDecodedPlan = bestCoinDec;
                                    } catch (_) { /* keep swDecodedPlan */ }
                                }
                            }
                        }
                    }
                }
            } catch (_) { /* keep non-switching stageDays */ }
        }
        const finalStagePlan = (useJointModel || !includeProcessing)
            ? (swDecodedPlan || chosen.plan)
            : await refineWithFutureStock(
                pkg, highs, baseStageInput, ownedFacilities, stageCostList, currentStock, chosen.plan, stageDays,
                computeFutureStockTargets(k, toRv, currentStock, includeProcessing, itemsByName, finalPlan, ownedFacilities)
            );
        const finalPlanDays = (finalStagePlan?.level_up_preview?.seconds || finalStagePlan?.level_up?.seconds || 0) / 86400;
        if (finalPlanDays > stageDays) stageDays = finalPlanDays;

        totalUpgradeCoins += stageUpCoins;
        totalRvCoins += rvCost.coins;

        currentStock = updateStockAfterStage(
            currentStock, rvCost.items, finalStagePlan, stageDays, dailyCoinExpense, stageUpCoins, rvCost.coins
        );
        const carry = Object.entries(currentStock)
            .filter(([item, q]) => item !== 'coins' && q >= 1)
            .map(([item, q]) => [item, Math.round(q)])
            .sort((a, b) => b[1] - a[1]);

        stageSpecs.push({
            id: `rv_${k}_${nextRv}`,
            fromRv: k,
            toRv: nextRv,
            days: stageDays * (1 + 1e-4),
            useWorkshopSwitching: stageSwitchFacs,
            useWorkshopSwitchingNormalRecipes: stageSwitchNormalRecipes,
            useWorkshopSwitchingMaxElecOne: stageSwitchMaxElecOne,
            rvCoinCost: rvCost.coins,
            upgradeCoinCost: stageUpCoins,
            rvCostItems: rvCost.items,
            upgrades: chosenUpgrades,
            floors,
            stageInput: {
                ...baseStageInput,
                always_running: cleanBase.always_running,
                facilities: structuredClone(ownedFacilities),
                priorities: nonLevelPriorities.length ? nonLevelPriorities : ['coins'],
                level_up: null,
                level_up_preview: { cost: stageCostList, stock: [] },
            },
        });

        const diff = computeStageDiff(prevPlan, finalStagePlan, chosenUpgrades, recipeLevelByName, cleanBase.roster?.members || null, ownedFacilities);
        rushStages.push({
            id: `rv_${k}_${nextRv}`,
            kind: 'level_up',
            fromRv: k,
            toRv: nextRv,
            days: stageDays,
            rvCoinCost: rvCost.coins,
            upgradeCoinCost: stageUpCoins,
            baselineCoinsPerDay: Math.max(chosen.baselineRatePerSec || 0, chosen.plan.rate_per_second || 0, finalStagePlan.rate_per_second || 0) * 86400,
            useWorkshopSwitching: stageSwitchFacs,
            ownedFacilities: structuredClone(ownedFacilities),
            plan: finalStagePlan,
            stageInput: chosen.inp ? { ...chosen.inp, ...(baseInput.roster ? { roster: baseInput.roster } : {}) } : null,
            carry,
            diff,
        });

        prevPlan = finalStagePlan;
        doneSteps++;
    }

    if (parallelFinal) {
        const fin = await resolveFinalPlan(await finalPromise);
        if (fin.error) return { success: false, error: fin.error };
        ({ finalPlan, finalPrimaryRate, finalCoinsPerDay, finalFloors, finalLpCeiling } = fin);
    }

    const luIdx = priorities.indexOf('level_up');
    const stayInput = luIdx > 0 ? {
        ...cleanBase,
        home_level: fromRv,
        e_mode_rv: fromRv,
        facilities: cleanBase.facilities ? cleanBase.facilities : simpleSetup(fromRv).facilities,
        modules: cleanBase.modules ? cleanBase.modules : modulesAtRv(fromRv),
        priorities: [primaryNonLevel],
        maximize_material_work: false,
        daily_coin_expense: dailyCoinExpense,
    } : null;
    const stayPromise = (solveParallel && stayInput && primaryNonLevel === 'coins') ? solveParallel(stayInput, { skipRecipeSwitches: true }) : null;

    // Account for upgrades needed to run optimal final RV M plan
    const finalNeededFacilities = extractUsedFacilities(finalPlan, ownedFacilities, recipeLevelByName, finalSetup.facilities);
    const finalUpgradeCost = computeUpgradeCost(ownedFacilities, finalNeededFacilities, ownedModules, finalSetup.modules, upgradesData);
    totalUpgradeCoins += finalUpgradeCost.totalCoins;

    // Step C: Direct Joint MILP with continuousProduction constraint generation + integer proc
    let processingStages = [];
    let c6NetGain = 0;
    let optimality = null;
    const baselineRushCoins = rushStages.reduce(
        (s, st) => s + (st.baselineCoinsPerDay ?? (st.plan.rate_per_second || 0) * 86400) * (Number.isFinite(st.days) ? st.days : 0),
        0
    );
    const UPGRADE_ONLY_MATS = new Set([
        'wood_block', 'mineral_sand', 'rough_lumber', 'coarse_sifted_ore',
        'standard_planks', 'sintered_ore_brick', 'laminated_beams', 'refined_ore',
        'densified_timber_component', 'microcrystalline_ore_plate',
        'faux_wood_frame', 'ceramoclast_component',
    ]);

    let jointSolved = false;
    let jm = null;
    if (useJointModel && stageSpecs.length > 0) {
        report(`proc_${toRv}`, `Joint Optimization RV ${fromRv} → ${toRv}`);
        jm = await solveJointMilpContinuous({
            pkg,
            highs,
            stageSpecs,
            finalInput,
            finalFloors,
            finalPlan,
            initialStock: stock,
            includeProcessing,
            dailyCoinExpense,
            cleanBase,
            report,
            itemsByName,
            baselinePlans: rushStages.map(st => st.plan),
            finalLpCeiling,
            evalPoolBounds,
            evalLpProbe,
            evaluateCounts,
            solveJointMip,
        });
        if (jm) {
            if (!jm.decoded || jm.realizedCoins < baselineRushCoins * 0.999) {
                optimality = {
                    gap: jm.upperBoundCoins > 1 ? Math.max(0, (jm.upperBoundCoins - baselineRushCoins) / jm.upperBoundCoins) : 0,
                    proven: false,
                    upperBound: jm.upperBoundCoins,
                    realizedValue: baselineRushCoins,
                };
            } else {
                jointSolved = true;
                rushStages = [];
            prevPlan = null;
            let prevInitialByFac = null;
            const S = stageSpecs.length;
            for (let k = 0; k < S; k++) {
                const spec = stageSpecs[k];
                const rawStPlan = jm.decoded.stages[k];
                const stPlan = expandPlan(rawStPlan);
                const carry = (jm.decoded.carry?.[k] || [])
                    .filter(([item, q]) => item !== 'coins' && q >= 1)
                    .map(([item, q]) => [item, Math.round(q)])
                    .sort((a, b) => b[1] - a[1]);
                const { switches, initialByFacility } = computeStageSwitchesAndInitial(stPlan, spec.days, spec.useWorkshopSwitching, itemsByName, spec.stageInput?.facilities);
                const diff = computeStageDiff(prevPlan, stPlan, spec.upgrades, recipeLevelByName, baseInput.roster?.members || null, spec.stageInput?.facilities, initialByFacility, prevInitialByFac);
                const maxCausalDays = switches.reduce((m, sw) => Math.max(m, sw.causalDoneDays || 0), spec.days);
                const honestDays = Math.max(spec.days, maxCausalDays);
                diff.switches = switches;
                rushStages.push({
                    id: spec.id,
                    kind: 'level_up',
                    fromRv: spec.fromRv,
                    toRv: spec.toRv,
                    days: honestDays,
                    rvCoinCost: spec.rvCoinCost,
                    upgradeCoinCost: spec.upgradeCoinCost,
                    useWorkshopSwitching: spec.useWorkshopSwitching,
                    ownedFacilities: spec.stageInput?.facilities,
                    plan: stPlan,
                    _collapsedPlan: rawStPlan,
                    _initialByFacility: initialByFacility,
                    carry,
                    diff,
                    switches,
                });
                prevPlan = stPlan;
                prevInitialByFac = initialByFacility;
            }

            if (jm.hasProcStage) {
                const rawProcPlan = jm.decoded.stages[S];
                const procPlan = expandPlan(rawProcPlan);
                const coinRate = (procPlan.rate_per_second || 0) * 86400;
                const netGain = (coinRate - finalCoinsPerDay) * jm.tProc;
                if (netGain > 1e-3 && coinRate > finalCoinsPerDay * 1.001) {
                    c6NetGain = netGain;
                    const procDiff = computeStageDiff(prevPlan, procPlan, finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
                    const procSwitches = computeStageSwitches(procPlan, jm.tProc, null, itemsByName);
                    procDiff.switches = procSwitches;
                    processingStages.push({
                        id: `proc_${toRv}`,
                        kind: 'processing',
                        rv: toRv,
                        days: jm.tProc,
                        dailyRate: primaryRatePerDay(procPlan, primaryNonLevel),
                        netGain,
                        plan: procPlan,
                        _collapsedPlan: rawProcPlan,
                        diff: procDiff,
                        switches: procSwitches,
                    });
                    prevPlan = procPlan;
                }
            }

            optimality = {
                gap: jm.gap,
                proven: jm.proven,
                upperBound: jm.upperBoundCoins,
                realizedValue: jm.realizedCoins,
            };
            }
        }
    }

    const nonCoinStock = Object.entries(currentStock).filter(([k, q]) => k !== 'coins' && !UPGRADE_ONLY_MATS.has(k) && q > 1e-3);
    if (!jointSolved && includeProcessing && nonCoinStock.length > 0) {
        report(`proc_${toRv}`, `Processing RV ${toRv}`);
        const baseProcPlan = await defaultSolveSingleStage(pkg, highs, {
            ...finalInput,
            always_running: false,
            priorities: ['coins'],
            level_up_preview: null,
            level_up: null,
        });
        const baseProcCoinsPerDay = baseProcPlan?.success ? (baseProcPlan.rate_per_second || 0) * 86400 : finalCoinsPerDay;

        const hasFinalWorkshop = (finalPlan.coin_items || []).some(
            s => s.status === 'producing' && (s.facility === 'Woodworking Bench' || s.facility === 'Chimney Kiln')
        );
        const evalProc = async (T, useAllPriorities = false) => {
            const procCost = hasFinalWorkshop && LEVEL_UP_COSTS[toRv]?.items?.length
                ? LEVEL_UP_COSTS[toRv].items.map(([n, q]) => [n, q * (T / 30)])
                : [];
            const procInput = {
                ...finalInput,
                always_running: false,
                priorities: useAllPriorities ? finalInput.priorities : ['coins'],
                level_up_preview: null,
                level_up: {
                    cost: procCost,
                    stock: nonCoinStock,
                    no_sell_stock: true,
                    fixed_pace: 1 / T,
                },
            };
            const plan = await defaultSolveSingleStage(pkg, highs, procInput);
            if (!plan?.success) return { ok: false, gain: -Infinity, plan: null, rate: 0 };
            const rate = primaryRatePerDay(plan, primaryNonLevel);
            const coinRate = (plan.rate_per_second || 0) * 86400;
            const baseline = useAllPriorities ? finalCoinsPerDay : baseProcCoinsPerDay;
            const gain = (coinRate - baseline) * T;
            return { ok: true, gain, rate, coinRate, plan, T };
        };

        const probe = await evalProc(0.05);
        if (probe.ok && probe.gain > 1e-3) {
            let lo = 0.05;
            let best = probe;
            let hi = 0.1;
            while (hi <= 7) {
                const cur = await evalProc(hi);
                if (!cur.ok || cur.gain <= best.gain + 1e-2) break;
                lo = best.T;
                best = cur;
                hi *= 2;
            }
            const phi = (Math.sqrt(5) - 1) / 2;
            let a = Math.max(0.02, lo * 0.5);
            let b = Math.min(7, hi);
            let x1 = b - phi * (b - a);
            let x2 = a + phi * (b - a);
            let f1 = await evalProc(x1);
            let f2 = await evalProc(x2);
            for (let i = 0; i < 5; i++) {
                if (f1.gain > f2.gain) {
                    b = x2; x2 = x1; f2 = f1;
                    x1 = b - phi * (b - a);
                    f1 = await evalProc(x1);
                } else {
                    a = x1; x1 = x2; f1 = f2;
                    x2 = a + phi * (b - a);
                    f2 = await evalProc(x2);
                }
            }
            let winner = f1.gain >= f2.gain ? (f1.gain >= best.gain ? f1 : best) : (f2.gain >= best.gain ? f2 : best);
            if (winner.ok && winner.gain > 1e-3 && nonLevelPriorities.some(p => p !== 'coins')) {
                const fullWinner = await evalProc(winner.T, true);
                if (fullWinner.ok) winner = fullWinner;
            }
            if (winner.ok && winner.gain > 1e-3 && winner.coinRate > finalCoinsPerDay * 1.001) {
                c6NetGain = winner.gain;
                const procDiff = computeStageDiff(prevPlan, winner.plan, finalUpgradeCost.upgrades, recipeLevelByName, cleanBase.roster?.members || null);
                processingStages.push({
                    id: `proc_${toRv}`,
                    kind: 'processing',
                    rv: toRv,
                    days: winner.T,
                    dailyRate: winner.rate,
                    netGain: winner.gain,
                    plan: winner.plan,
                    diff: procDiff,
                });
                prevPlan = winner.plan;
            }
        }
    }

    if (includeProcessing) doneSteps++;

    if (!jointSolved && rosterMap) {
        prevPlan = null;
        for (let idx = 0; idx < rushStages.length; idx++) {
            const st = rushStages[idx];
            st._collapsedPlan = st.plan;
            st.plan = expandPlan(st.plan);
            const oldSw = st.diff?.switches;
            st.diff = computeStageDiff(prevPlan, st.plan, stageSpecs[idx]?.upgrades || [], recipeLevelByName, baseInput.roster?.members || null, stageSpecs[idx]?.stageInput?.facilities || ownedFacilities);
            if (oldSw) st.diff.switches = oldSw;
            prevPlan = st.plan;
        }
        for (const st of processingStages) {
            st._collapsedPlan = st.plan;
            st.plan = expandPlan(st.plan);
            const oldSw = st.diff?.switches;
            st.diff = computeStageDiff(prevPlan, st.plan, finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
            if (oldSw) st.diff.switches = oldSw;
            prevPlan = st.plan;
        }
    }
    const finalPlanCollapsed = finalPlan;
    finalPlan = expandPlan(finalPlan);
    const baselineFinalCoinsPerDay = finalCoinsPerDay;
    const finalDiff = computeStageDiff(prevPlan, finalPlan, processingStages.length ? [] : finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
    const finalSwitches = computeStageSwitches(finalPlan, null, null, itemsByName);
    finalDiff.switches = finalSwitches;
    const finalStage = {
        id: `final_${toRv}`,
        kind: 'steady_state',
        rv: toRv,
        days: null,
        dailyRate: finalCoinsPerDay,
        plan: finalPlan,
        stageInput: { ...finalInput, ...(baseInput.roster ? { roster: baseInput.roster } : {}) },
        diff: finalDiff,
        switches: finalSwitches,
    };

    let microNetGain = 0;
    let maxMicroGap = 0;
    let anyMicroImproved = false;
    const coinsPerDayOf = (pl) => (pl?.rate_per_second || 0) * 86400;
    let totalCoinsOutput = rushStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * (Number.isFinite(st.days) ? st.days : 0), 0)
        + processingStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * st.days, 0);
    const microBaseCoins = totalCoinsOutput;

    if (micromanagement && typeof pkg?.exact_multi_stage_problem === 'function') {
        report('micro', 'Micromanagement');
        const finiteStages = [...rushStages, ...processingStages];
        const totalFiniteDaysForShare = finiteStages.reduce((s, st) => s + (Number.isFinite(st.days) && st.days > 0 ? st.days : 0), 0);
        const jmCarry = jointSolved && jm?.decoded?.carry ? jm.decoded.carry : null;
        const refineOneStage = async (k) => {
            const st = finiteStages[k];
            if (!Number.isFinite(st.days) || st.days < 1.0) return { k, refined: null };
            const isProc = st.kind === 'processing';
            const specObj = !isProc && stageSpecs[k] ? stageSpecs[k] : null;
            const swFacs = specObj?.useWorkshopSwitching || st.useWorkshopSwitching || null;
            const stageSwInput = specObj
                ? withWorkshopSwitching(
                    { ...specObj.stageInput, priorities: ['coins'] },
                    cleanBase.always_running,
                    specObj.rvCostItems,
                    swFacs,
                    specObj.useWorkshopSwitchingNormalRecipes,
                    specObj.useWorkshopSwitchingMaxElecOne,
                )
                : { ...finalInput, priorities: ['coins'] };
            const spec = specObj
                ? {
                    input: stageSwInput,
                    floors: specObj.floors || [],
                    duration_days: st.days,
                    rv_cost: specObj.rvCostItems || [],
                    rv_and_upgrade_coins: (specObj.rvCoinCost || 0) + (specObj.upgradeCoinCost || 0),
                }
                : {
                    input: stageSwInput,
                    floors: finalFloors || [],
                    duration_days: st.days,
                    rv_cost: [],
                    rv_and_upgrade_coins: 0,
                };
            const carryIn = k === 0
                ? Object.entries(stock || {}).filter(([, q]) => q > 0)
                : (jmCarry?.[k - 1] || finiteStages[k - 1].carry || []);
            const carryOut = k < finiteStages.length - 1
                ? (jmCarry?.[k] || st.carry || [])
                : [];
            const lockFacs = swFacs?.length ? new Set(swFacs) : null;
            const hasInitItems = carryIn.some(([n, q]) => n !== 'coins' && q > 1e-5);
            const refined = await refineStageWithMicromanagement({
                pkg,
                highs,
                stageSpec: spec,
                carryIn,
                carryOut,
                basePlan: st._collapsedPlan || st.plan,
                itemsByName,
                allBaseNames,
                noReplant: !micromanagementIncludeFields,
                alwaysRunning: !!cleanBase.always_running,
                lockFacilities: lockFacs,
                isRoster: isRosterPlan,
                ownedCount: ownedRosterCount,
                canTrustBasePlan: jointSolved || (!hasInitItems && !carryOut.length),
                routeFairShareCoins: totalFiniteDaysForShare > 0 ? (st.days / totalFiniteDaysForShare) * microBaseCoins : 0,
                solveJointMip,
            });
            return { k, refined };
        };
        const refineFinalStage = async () => {
            if (!finalPlanCollapsed?.success) return null;
            const FINAL_CYCLE_DAYS = 30;
            try {
                return await refineStageWithMicromanagement({
                    pkg,
                    highs,
                    stageSpec: {
                        input: { ...finalInput, priorities: ['coins'] },
                        floors: finalFloors || [],
                        duration_days: FINAL_CYCLE_DAYS,
                        rv_cost: [],
                        rv_and_upgrade_coins: 0,
                    },
                    carryIn: [],
                    carryOut: [],
                    basePlan: finalPlanCollapsed,
                    itemsByName,
                    allBaseNames,
                    noReplant: !micromanagementIncludeFields,
                    alwaysRunning: !!cleanBase.always_running,
                    isRoster: isRosterPlan,
                    ownedCount: ownedRosterCount,
                    canTrustBasePlan: true,
                    solveJointMip,
                });
            } catch (_) {
                return null;
            }
        };
        let refinedList;
        let finalRefined = null;
        if (solveJointMip) {
            const [finList, finRes] = await Promise.all([
                Promise.all(finiteStages.map((_, k) => refineOneStage(k))),
                refineFinalStage(),
            ]);
            refinedList = finList;
            finalRefined = finRes;
        } else {
            refinedList = [];
            for (let k = 0; k < finiteStages.length; k++) refinedList.push(await refineOneStage(k));
            finalRefined = await refineFinalStage();
        }
        if (finalRefined?.improved) {
            anyMicroImproved = true;
            const expFinalPhases = finalRefined.phases.map(expandPlan);
            finalStage.microGain = finalRefined.deltaCoins;
            finalStage.microSplit = finalRefined.split;
            finalStage.microMoments = finalRefined.moments;
            finalStage.microGap = finalRefined.microGap || 0;
            finalStage.microProven = Boolean(finalRefined.microProven);
            finalStage.microAfterDays = finalRefined.phaseDays[0];
            finalStage.phaseDays = finalRefined.phaseDays;
            finalStage.phases = expFinalPhases;
            finalStage.plan = { ...expFinalPhases[0], rate_per_second: finalRefined.avgRatePerSec };
            finalStage.dailyRate = finalRefined.avgRatePerSec * 86400;
            finalCoinsPerDay = finalStage.dailyRate;
            if (primaryNonLevel === 'coins') finalPrimaryRate = finalStage.dailyRate;
        }
        let totalMicroGapCoins = 0;
        for (const { k, refined } of refinedList) {
            const st = finiteStages[k];
            if (refined?.improved) {
                anyMicroImproved = true;
                const expPhases = refined.phases.map(expandPlan);
                st.microGain = refined.deltaCoins;
                st.microSplit = refined.split;
                st.microMoments = refined.moments;
                st.microGap = refined.microGap || 0;
                st.microProven = Boolean(refined.microProven);
                if (st.microGap > 0 && st.microGap < 0.99 && Number.isFinite(st.days)) {
                    const stCoins = refined.avgRatePerSec * 86400 * st.days;
                    totalMicroGapCoins += stCoins * (st.microGap / (1 - st.microGap));
                }
                st.microAfterDays = refined.phaseDays[0];
                st.phaseDays = refined.phaseDays;
                st.phases = expPhases;
                st.plan = { ...expPhases[0], rate_per_second: refined.avgRatePerSec };
                st.dailyRate = refined.avgRatePerSec * 86400;
                microNetGain += refined.deltaCoins;
            }
        }
        totalCoinsOutput += microNetGain;
        if (totalMicroGapCoins > 0 && totalCoinsOutput > 0) {
            maxMicroGap = totalMicroGapCoins / (totalCoinsOutput + totalMicroGapCoins);
        }
        doneSteps++;
    }
    for (const st of [...rushStages, ...processingStages]) {
        if ('_collapsedPlan' in st) delete st._collapsedPlan;
    }

    const stages = [...rushStages, ...processingStages, finalStage];
    let prevStagePlan = null;
    let prevStageInit = null;
    for (const st of stages) {
        const stOwned = st.ownedFacilities || st.stageInput?.facilities || null;
        if (st.phases?.length >= 2) {
            const p0 = st.phases[0];
            const pLast = st.phases[st.phases.length - 1];
            const { switches: wsSwitches, initialByFacility } = computeStageSwitchesAndInitial(p0, st.days, st.useWorkshopSwitching, itemsByName, stOwned);
            const lockFacs = st.useWorkshopSwitching?.length ? new Set(st.useWorkshopSwitching) : null;
            if (Number.isFinite(st.days) && st.days > 0 && wsSwitches.length) {
                const maxCausalDays = wsSwitches.reduce((m, sw) => Math.max(m, sw.causalDoneDays || 0), st.days);
                if (maxCausalDays > st.days) {
                    const scale = maxCausalDays / st.days;
                    st.days = maxCausalDays;
                    if (Array.isArray(st.phaseDays) && st.phaseDays.length >= 2) {
                        st.phaseDays = st.phaseDays.map(d => d * scale);
                        st.microAfterDays = st.phaseDays[0];
                    }
                }
            }
            st.switches = computeMultiPhaseSwitches(st.phases, st.phaseDays || [st.microAfterDays || st.days * 0.5, st.days * 0.5], {
                existingWorkshopSwitches: wsSwitches,
                excludeFacilities: lockFacs,
            });
            if (st.diff) {
                const recomputed = computeStageDiff(prevStagePlan, p0, st.diff.upgrades || [], recipeLevelByName, baseInput.roster?.members || null, stOwned, initialByFacility, prevStageInit);
                st.diff.recipes = recomputed.recipes;
                st.diff.team = recomputed.team;
                st.diff.switches = st.switches;
            }
            prevStageInit = initialByFacility;
            prevStagePlan = pLast;
        } else if (!st.switches) {
            const { switches, initialByFacility } = computeStageSwitchesAndInitial(st.plan, st.days, st.useWorkshopSwitching, itemsByName, stOwned);
            st.switches = switches;
            if ((initialByFacility.size || anyMicroImproved) && st.diff) {
                const recomputed = computeStageDiff(prevStagePlan, st.plan, st.diff.upgrades || [], recipeLevelByName, baseInput.roster?.members || null, stOwned, initialByFacility, prevStageInit);
                st.diff.recipes = recomputed.recipes;
                if (anyMicroImproved) st.diff.team = recomputed.team;
            }
            if (st.diff) st.diff.switches = st.switches;
            if (Number.isFinite(st.days) && st.switches.length) {
                const maxCausalDays = st.switches.reduce((m, sw) => Math.max(m, sw.causalDoneDays || 0), st.days);
                if (maxCausalDays > st.days) {
                    const extra = maxCausalDays - st.days;
                    st.days = maxCausalDays;
                    if (Array.isArray(st.phaseDays) && st.phaseDays.length >= 2) {
                        st.phaseDays = [...st.phaseDays];
                        st.phaseDays[st.phaseDays.length - 1] += extra;
                    }
                }
            }
            prevStageInit = initialByFacility;
            prevStagePlan = st.plan;
        } else {
            if (anyMicroImproved && st.diff) {
                const recomputed = computeStageDiff(prevStagePlan, st.plan, st.diff.upgrades || [], recipeLevelByName, baseInput.roster?.members || null, stOwned, st._initialByFacility || null, prevStageInit);
                st.diff.recipes = recomputed.recipes;
                st.diff.team = recomputed.team;
            }
            prevStageInit = st._initialByFacility || null;
            prevStagePlan = st.plan;
        }
        if ('_initialByFacility' in st) delete st._initialByFacility;
    }
    const workshopSwitches = { totalSwitches: 0, stagesWithSwitches: 0, byFacility: {} };
    for (const st of stages) {
        const list = st.switches || [];
        if (list.length > 0) workshopSwitches.stagesWithSwitches++;
        for (const sw of list) {
            const cnt = sw.count || 1;
            workshopSwitches.totalSwitches += cnt;
            workshopSwitches.byFacility[sw.facility] = (workshopSwitches.byFacility[sw.facility] || 0) + cnt;
        }
    }
    const totalLevelUpDays = rushStages.reduce((s, st) => s + st.days, 0);
    const procDays = processingStages.reduce((s, st) => s + st.days, 0);
    const totalDays = totalLevelUpDays + procDays;
    const finiteDays = Number.isFinite(totalDays) ? totalDays : 30;
    const totalHorizon = horizonDays ?? Math.max(finiteDays * 2, finiteDays + 7);
    const avgIncomePerDay = finiteDays > 0 ? totalCoinsOutput / finiteDays : 0;
    if (processingStages.length > 0 || jointSolved) {
        const baselineTotalCoins = baselineRushCoins + baselineFinalCoinsPerDay * (Number.isFinite(procDays) ? procDays : 0);
        c6NetGain = Math.max(0, microBaseCoins - baselineTotalCoins);
    }

    const totalPrimaryOutput = rushStages.reduce((s, st) => s + primaryRatePerDay(st.plan, primaryNonLevel) * (Number.isFinite(st.days) ? st.days : 0), 0)
        + processingStages.reduce((s, st) => s + st.dailyRate * st.days, 0)
        + Math.max(0, totalHorizon - finiteDays) * finalPrimaryRate;
    const avgPrimaryPerDay = totalHorizon > 0 ? totalPrimaryOutput / totalHorizon : 0;

    // Step D: Non-first Fastest Level-Up horizon comparison
    let strategyComparison = null;
    if (luIdx > 0) {
        report('compare', 'Comparing strategies');
        let stayDailyRate = NaN;
        if (stayPromise) {
            const stayPlan = await stayPromise;
            if (stayPlan?.success) stayDailyRate = primaryRatePerDay(stayPlan, primaryNonLevel);
        }
        if (!Number.isFinite(stayDailyRate) && primaryNonLevel !== 'coins'
            && stageSpecs[0]?.upgradeCoinCost === 0
            && (cleanBase.priorities || [])[0] === primaryNonLevel
            && rushStages[0]?.plan?.success) {
            stayDailyRate = primaryRatePerDay(rushStages[0].plan, primaryNonLevel);
        }
        if (!Number.isFinite(stayDailyRate) && typeof pkg?.exact_problem === 'function') {
            try {
                const fastStayJson = JSON.stringify({
                    ...stayInput,
                    always_running_recipes: cleanBase.always_running ? [] : undefined,
                    compact_dispatch: true,
                });
                const prob = primaryNonLevel === 'coins'
                    ? JSON.parse(pkg.exact_problem(fastStayJson, '{"floors":[]}'))
                    : JSON.parse(pkg.exact_priority_problem(fastStayJson, '{"floors":[]}', primaryNonLevel));
                const sol = prob?.lp
                    ? solveLp(highs, prob, primaryNonLevel !== 'coins'
                        ? { mip_rel_gap: 0.001, mip_max_nodes: 1024, mipIterations: 60000 }
                        : { mip_rel_gap: 0.01, mip_max_nodes: 256, mipIterations: 40000 })
                    : null;
                if (sol && Number.isFinite(sol.objective)) {
                    const est = sol.objective * 86400;
                    if (primaryNonLevel !== 'coins' || isRosterPlan || Math.abs(est - avgPrimaryPerDay) / Math.max(1, avgPrimaryPerDay) >= 0.05) {
                        stayDailyRate = est;
                    }
                }
            } catch (_) { /* fall back to full solve */ }
        }
        if (!Number.isFinite(stayDailyRate)) {
            const stayPlan = await solve(stayInput, { skipStaffingRefine: true, skipRecipeSwitches: true });
            stayDailyRate = primaryRatePerDay(stayPlan, primaryNonLevel);
        }
        strategyComparison = {
            horizonDays: totalHorizon,
            rushAvgPerDay: avgPrimaryPerDay,
            stayAvgPerDay: stayDailyRate,
            recommended: avgPrimaryPerDay >= stayDailyRate ? 'rush' : 'stay',
        };
        doneSteps++;
    }
    if (jm?.ercBgPromise) {
        try {
            const ercBg = await jm.ercBgPromise;
            if (optimality && Number.isFinite(ercBg?.upper)) {
                const ercUbCoins = ercBg.upper * 86400 - (jm.ercBgPenalty || 0);
                const bestUb = Math.min(
                    Number.isFinite(optimality.upperBound) ? optimality.upperBound : Infinity,
                    Number.isFinite(jm.zLpCoins) ? jm.zLpCoins : Infinity,
                    ercUbCoins,
                );
                if (Number.isFinite(bestUb)) {
                    const tightUb = Math.max(optimality.realizedValue, bestUb);
                    const tightGap = tightUb > 1 ? Math.max(0, (tightUb - optimality.realizedValue) / tightUb) : 0;
                    optimality = {
                        ...optimality,
                        upperBound: tightUb,
                        gap: tightGap,
                        proven: Boolean(tightGap < 0.001 && Number.isFinite(tightUb)),
                    };
                }
            }
        } catch (_) { /* keep existing optimality */ }
    }
    report('done', 'Done');

    return {
        success: true,
        route: { fromRv, toRv },
        stages,
        summary: {
            totalLevelUpDays,
            processingDays: procDays,
            totalDays,
            totalRvCoins,
            totalUpgradeCoins,
            totalCostsCoins: totalRvCoins + totalUpgradeCoins,
            avgIncomePerDay,
            c6NetGain,
            microNetGain,
            microBaseCoins,
            microGap: maxMicroGap,
            micromanagement: !!micromanagement,
            micromanagementIncludeFields: !!micromanagementIncludeFields,
            finalDailyRate: finalCoinsPerDay,
            finalBaseDailyRate: baselineFinalCoinsPerDay,
            optimality,
            workshopSwitches,
        },
        strategyComparison,
    };
}
