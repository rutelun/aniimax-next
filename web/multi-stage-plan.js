import { LEVEL_UP_COSTS, MODULE_MAX_LEVELS, simpleSetup } from './facility-config.js';
import { solveWithIncumbent, planSearchOptions } from './highs-solve.js';
import { tryPriorityPlan } from './continuous-priority-plan.js?v=fast-5';
import { continuousProduction } from './continuous-production.js';
import { economicRecipeCounts, economicRecipeCountsAsync } from './economic-recipe-counts.js';
import { switchingWorkshops, materialChains } from './material-flow-schedule.js';
import { comparePlans } from './opportunity-comparison.js';
import { economicRecipeUse } from './economic-bound.js';
import { collapseRosterInput, expandRosterPlan } from './roster-collapse.js';
import { decodeCsrProblem } from './csr-decode.js';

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
    if (result.Status === 'Infeasible' && opts.presolve !== 'off') {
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

function extractPlanRecipesByFacility(plan) {
    const map = new Map();
    if (plan?.coin_items?.length) {
        for (const s of plan.coin_items) {
            if (s.status !== 'producing' || !s.item_name) continue;
            if (!map.has(s.facility)) map.set(s.facility, new Map());
            const fm = map.get(s.facility);
            fm.set(s.item_name, (fm.get(s.item_name) || 0) + Math.max(1, Math.round(s.facility_count || 1)));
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

function extractElectricByFacility(plan) {
    const map = new Map();
    for (const s of plan?.coin_items || []) {
        if (s.status !== 'producing' || !s.item_name || !s.electric_level) continue;
        if (!map.has(s.facility)) map.set(s.facility, new Map());
        const fm = map.get(s.facility);
        fm.set(s.item_name, (fm.get(s.item_name) || 0) + Math.max(1, Math.round(s.facility_count || 1)));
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

export function computeStageDiff(prevPlan, currPlan, upgrades = [], recipeLevelByName = null, rosterMembers = null) {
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
    const prevRec = extractPlanRecipesByFacility(prevPlan);
    const currRec = extractPlanRecipesByFacility(currPlan);
    const prevElec = prevPlan ? extractElectricByFacility(prevPlan) : new Map();
    const currElec = extractElectricByFacility(currPlan);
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

function withWorkshopSwitching(stageInput, alwaysRunning, rvCostItems = [], forcedFacs = null) {
    if (forcedFacs?.length) {
        return { ...stageInput, recipe_switching_relaxation: true, recipe_switching_facilities: forcedFacs, recipe_switching_normal_only: false };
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
        ? { ...stageInput, recipe_switching_relaxation: true, recipe_switching_facilities: swFacs, recipe_switching_normal_only: false }
        : stageInput;
}

/**
 * Compute timed workshop recipe switches (Woodworking Bench & Chimney Kiln) for finite stages.
 * Packs fractional machine shares across `[0, durationDays]` in chain order.
 */
export function computeStageSwitches(plan, durationDays, switchedFacilities = null) {
    const merged = new Map();
    const pushSwitch = (sw) => {
        const key = `${sw.recurringDaily ? 'd' : 'f'}:${sw.afterHours}:${sw.facility}:${sw.buildingNum || 0}:${sw.fromItem}:${sw.toItem}`;
        const prev = merged.get(key);
        if (prev) prev.count += sw.count || 1;
        else merged.set(key, { ...sw, count: sw.count || 1 });
    };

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
        if (merged.size > 0) {
            return Array.from(merged.values()).sort((a, b) => a.afterHours - b.afterHours || a.facility.localeCompare(b.facility) || (a.buildingNum || 0) - (b.buildingNum || 0));
        }
    }

    if (Number.isFinite(durationDays) && durationDays > 1e-3) {
        for (const facility of Object.keys(materialChains)) {
            const chain = materialChains[facility];
            const isSwitchedFac = Array.isArray(switchedFacilities) && switchedFacilities.includes(facility);
            const byItem = new Map();
            for (const step of plan?.coin_items || []) {
                if (step.status !== 'producing' || step.facility !== facility || !step.item_name) continue;
                const busy = isSwitchedFac
                    ? (step.busy_units ?? step.facility_count ?? step.units ?? 0)
                    : (step.facility_count ?? step.units ?? step.busy_units ?? 0);
                if (!(busy > 1e-4)) continue;
                const prev = byItem.get(step.item_name) || { item: step.item_name, busy: 0 };
                prev.busy += busy;
                byItem.set(step.item_name, prev);
            }
            const fractional = [];
            let totalWhole = 0;
            for (const entry of byItem.values()) {
                const whole = Math.floor(entry.busy + 1e-4);
                totalWhole += whole;
                const rem = entry.busy - whole;
                if (rem > 1e-4 && rem < 1 - 1e-4) {
                    fractional.push({ item: entry.item, share: rem });
                }
            }
            if (fractional.length < 2) continue;
            fractional.sort((a, b) => {
                const ia = chain.indexOf(a.item);
                const ib = chain.indexOf(b.item);
                return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
            });
            let machineNum = totalWhole + 1;
            let cursor = 0;
            let prevItem = null;
            for (const r of fractional) {
                if (cursor > 0.01 && cursor < 0.99 && prevItem && prevItem !== r.item) {
                    const afterDays = cursor * durationDays;
                    pushSwitch({
                        afterDays,
                        afterHours: Math.max(1, Math.round(afterDays * 24)),
                        facility,
                        buildingNum: machineNum,
                        count: 1,
                        fromItem: prevItem,
                        toItem: r.item,
                        recurringDaily: false,
                    });
                }
                cursor += r.share;
                if (cursor >= 1 - 1e-4) {
                    cursor -= 1;
                    machineNum += 1;
                    if (cursor <= 0.01) {
                        cursor = 0;
                        prevItem = null;
                        continue;
                    }
                }
                prevItem = r.item;
            }
        }
    }

    return Array.from(merged.values()).sort((a, b) => a.afterHours - b.afterHours || a.facility.localeCompare(b.facility) || (a.buildingNum || 0) - (b.buildingNum || 0));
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
        }, cleanBase.always_running, s.rvCostItems, s.useWorkshopSwitching),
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
                const p0 = JSON.parse(pkg.exact_problem(JSON.stringify({
                    ...finalInput,
                    always_running_recipes: cleanBase.always_running ? [] : undefined,
                    compact_dispatch: true,
                }), JSON.stringify({ floors: finalFloors })));
                if (p0?.lp) {
                    const r0 = solveLpRelax(highs, p0.lp, { mode: 'obj' });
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
            const base = it.name.split('#')[0];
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
        for (let i = 0; i < candidates.length && seenExtraBases.size < extraCount; i++) {
            const [candName] = candidates[i];
            const base = candName.split('__')[0];
            if (seenExtraBases.has(base)) continue;
            seenExtraBases.add(base);
            addRecipe(candName);
        }
        while (queue.length > 0 && itemsByName) {
            const cur = queue.shift();
            const clean = cur.replace(/__by\d+$|__electric$|__uncovered$/g, '');
            const itemObj = itemsByName.get(cur) || itemsByName.get(clean);
            if (!itemObj?.raw_materials) continue;
            const mats = Array.isArray(itemObj.raw_materials) ? itemObj.raw_materials : Object.keys(itemObj.raw_materials);
            for (const mat of mats) {
                if (itemsByName.has(mat)) addRecipe(mat);
                if (!isRoster && extraCount > 20) {
                    for (const alt of byBaseItem.get(mat.split('#')[0]) || []) addRecipe(alt.name);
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
                stages: trialInput.stages.map(s => ({ ...s, input: { ...s.input, relax_pair_coverage: true } })),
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
                        mip_rel_gap: 0.0008,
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
    if (isRoster) {
        const buildAndRunErcJoint = async () => {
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
                stages: fullExactObj.stages.map(s => ({
                    ...s,
                    input: { ...s.input, relax_pair_coverage: true },
                })),
            });
            fullJointProb = JSON.parse(pkg.exact_multi_stage_problem(fullTrialJson));
            const rushDaysTotal = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
            const skipLastOnly = hasProcStage && rushDaysTotal > LONG_HORIZON_DAYS;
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
        if (Number.isFinite(zLpCoins) && zLpCoins > 1 && (zLpCoins - realized) / zLpCoins >= 0.03) return true;
        return false;
    };
    if (!isRoster && checkGapOpen(decoded)) {
        const dec3 = await solveJointStages(jointStages, 16, 2048, 0, true, 250000, null, decoded?._warm || null);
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

    if (isRoster && rosterLagUb == null && lpProbeSol?.Status === 'Optimal') {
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
            let earlySolvedSet = null, earlySolvedGap = Infinity;
            let usedBand0 = false, band0Obj = NaN;
            if (useBackwardRelax) {
                let startK = fullM - 1;
                if (ercCountsMap?.size && fullM >= 2) {
                    const relaxEarlier = new Set();
                    for (let j = 0; j < fullM - 2; j++) relaxEarlier.add(j);
                    const built = buildPrunedFullSubProb(new Set([fullM - 2, fullM - 1]), relaxEarlier);
                    if (built?.subProb?.integer_groups?.length) {
                        const addBand = (subProb, band) => {
                            const parts = subProb.lp.split('\nBounds\n');
                            const lines = [];
                            let bi = 0;
                            for (const [gKey, terms] of subProb.integer_groups) {
                                const m = /^s(\d+):(.+)$/.exec(gKey);
                                if (!m || !terms?.length) continue;
                                if (Number(m[1]) < fullM - 2) continue;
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
                const lnsWindows = useBackwardRelax ? [[fullM - 2, fullM - 1], [0, 1]] : [[fullM - 2, fullM - 1], [0, 1], ...(fullM >= 4 ? [[fullM - 3, fullM - 2]] : [])];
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
    toRv = finalInput?.home_level || finalInput?.e_mode_rv || 22,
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
    const skipRosterFut = toRv < 22 && isRosterPlan && ((fpFloors.some(([n]) => n === 'Wood Blocks') && fpFloors.some(([n]) => n === 'Mineral Sand')) || !fpFloors.some(([n]) => n === 'Wood Blocks' || n === 'Mineral Sand'));
    let outFp = fp;
    if (toRv >= 17 && !skipRosterFut) {
        const nextFp = applyFutureRvProcessing(pkg, highs, finalInput, fp, toRv, fpFloors);
        if (nextFp !== fp) outFp = nextFp;
    }
    let rLp0;
    if (computeLpCeiling && typeof pkg?.exact_problem === 'function') {
        rLp0 = outFp.rate_per_second || 0;
        try {
            const p0 = JSON.parse(pkg.exact_problem(JSON.stringify({
                ...finalInput,
                always_running_recipes: alwaysRunning ? [] : undefined,
                compact_dispatch: true,
            }), JSON.stringify({ floors: fpFloors })));
            if (p0?.lp) {
                const r0 = solveLpRelax(highs, p0.lp, { mode: 'obj' });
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
    const minRate = (fp.rate_per_second || 0) * (isRosterPlan ? 0.95 : 0.99);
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
                level_up_preview: null,
                level_up: { cost: LEVEL_UP_COSTS[toRv].items, stock: [], no_sell_stock: true, fixed_pace: pace },
            };
            const futInpJson = JSON.stringify(futInput);
            const futStageJson = JSON.stringify({ pace, floors });
            const futProb = JSON.parse(pkg.exact_problem(futInpJson, futStageJson));
            if (!futProb?.lp) continue;
            const solveFutCandidate = (candInpJson, candProb, tightGap = false) => {
                const futSol = solveLp(highs, candProb, {
                    mip_rel_gap: tightGap ? (isRosterPlan ? 0.002 : 0.0005) : (isRosterPlan ? 0.005 : 0.002),
                    mip_max_nodes: isRosterPlan ? 64 : 256,
                    mip_heuristic_effort: 0.15,
                    mip_pscost_minreliable: 2,
                    mip_heuristic_run_feasibility_jump: false,
                    ...(isRosterPlan ? { mip_allow_cut_separation_at_nodes: false } : {}),
                });
                if (!futSol) return null;
                const futPlan = JSON.parse(pkg.exact_plan(candInpJson, futStageJson, JSON.stringify({
                    values: futSol.values,
                    proven: futSol.proven,
                    bound: Number.isFinite(futSol.upper) ? futSol.upper : futSol.objective,
                })));
                return (futPlan?.success && (futPlan.rate_per_second || 0) >= minRate) ? futPlan : null;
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
                const keepVariants = new Set();
                for (const rt of fp.roster_routes || []) {
                    if (rt?.item) {
                        keepSet.add(rt.item);
                        if (isRosterPlan && rt.member != null) keepVariants.add(`${rt.item}__by${rt.member}`);
                    }
                }
                for (const s of fp.coin_items || []) {
                    if (s.status === 'producing' && s.item_name) {
                        keepSet.add(s.item_name);
                        if (isRosterPlan && s.electric_level != null) keepVariants.add(`${s.item_name}__electric${s.electric_level}`);
                    }
                }
                for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                    if (!((col?.Primal || 0) > 1e-9)) continue;
                    const idx = Number(colName.slice(1));
                    const k = futProb.variable_keys?.[idx];
                    if (!k || (!k.startsWith('rate:') && !k.startsWith('units:'))) continue;
                    const raw = k.slice(k.indexOf(':') + 1).replace(/#\d+$/, '');
                    const base = raw.split('__')[0];
                    const cleanVar = raw.replace(/__byowned:/g, '__by');
                    if (base) keepSet.add(base);
                    if (isRosterPlan && cleanVar && !cleanVar.includes('__byreserve:')) keepVariants.add(cleanVar);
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
                if (isRosterPlan) {
                    for (const k of futProb.variable_keys || []) {
                        if (!k || !k.startsWith('rate:')) continue;
                        const raw = k.slice(5).replace(/#\d+$/, '');
                        const base = raw.split('__')[0];
                        if (needSet.has(base)) {
                            const cv = raw.replace(/__byowned:/g, '__by');
                            if (cv && !cv.includes('__byreserve:')) keepVariants.add(cv);
                        }
                    }
                }
                const prunedInpJson = JSON.stringify({
                    ...futInput,
                    include_recipes: [...keepSet],
                    ...(isRosterPlan && keepVariants.size > 0 ? { include_variants: [...keepVariants] } : {}),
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
            const fullRes = solveFutCandidate(futInpJson, futProb);
            if (fullRes) return fullRes;
        } catch (_) { /* try next fallback */ }
    }
    return fp;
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
    if (typeof pkg?.exact_priority_problem !== 'function') return null;
    try {
        const swProb = JSON.parse(pkg.exact_priority_problem(swInpJson, floorsJson, 'level_up'));
        if (!swProb?.lp) return null;
        const lpSol = solveLpRelax(highs, swProb.lp, { mode: 'primalNonzero' });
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
        const lpProbeProb = JSON.parse(pkg.exact_multi_stage_problem(JSON.stringify(lpProbeInput)));
        if (!lpProbeProb?.lp) return null;
        const lpProbeSol = solveLpRelax(highs, lpProbeProb.lp, { mode: 'full', numVars: lpProbeProb.variables || 0, options: { simplex_strategy: 1 } });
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
    const toRv = Math.min(MAX_RV, Math.max(fromRv + 1, targetRv));
    const priorities = baseInput.priorities || ['level_up', 'coins'];
    const nonLevelPriorities = priorities.filter(p => p !== 'level_up');
    const primaryNonLevel = nonLevelPriorities[0] || 'coins';
    const totalSteps = 1 + (toRv - fromRv) + (includeProcessing ? 1 : 0) + (priorities.indexOf('level_up') > 0 ? 1 : 0);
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

    // Step A: Solve final steady-state plan on RV M
    const useJointModel = Boolean(includeProcessing) && typeof pkg?.exact_multi_stage_problem === 'function';
    const isRosterPlan = cleanBase.aniimo === 'roster' || Boolean(cleanBase.roster);
    const coinsIdx = priorities.indexOf('coins');
    const beforeCoins = new Set((coinsIdx >= 0 ? priorities.slice(0, coinsIdx) : priorities).filter(p => p && p !== 'level_up' && p !== 'coins'));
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
    const specStkOffByK = new Map();
    if (!includeProcessing && solveParallel && Object.keys(currentStock).length === 0 && toRv - fromRv >= 2) {
        const stkOffPrios = ['level_up', ...nonLevelPriorities];
        const stkOffOpts = { skipStaffingRefine: true, skipRecipeSwitches: true };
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
                : { skipStaffingRefine: true, skipRecipeSwitches: true, evaluateCounts });
            const sec = plan?.level_up_preview?.seconds ?? plan?.level_up?.seconds;
            return { plan, days: sec != null ? sec / 86400 : Infinity, inp };
        };

        const runFastCandidate = (candFacilities, extraCoinCost) => {
            if (isRosterPlan || !useJointModel || typeof pkg?.exact_priority_problem !== 'function' || typeof pkg?.exact_problem !== 'function' || typeof pkg?.exact_plan !== 'function') {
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
                    const prob = targetKey
                        ? JSON.parse(pkg.exact_priority_problem(inpJson, stageJson, targetKey))
                        : JSON.parse(pkg.exact_problem(inpJson, stageJson));
                    if (!prob?.lp) return null;
                    let keep = null;
                    const lpSol = solveLpRelax(highs, prob.lp, { mode: 'primalNonzero' });
                    if (lpSol?.Status === 'Optimal') {
                        keep = new Set();
                        for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                            if ((col?.Primal || 0) <= 1e-7) continue;
                            const kName = prob.variable_keys?.[Number(colName.slice(1))];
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
                    const sol = solveLp(highs, prob, mipOpts);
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
                return {
                    plan: coinPlan,
                    days: swDays * 1.0001,
                    inp: swInp,
                    fastSwitched: useSw,
                    swFacs,
                    fastFloors: floors,
                    baselineRatePerSec: Math.max(baselineRatePerSec, coinPlan.rate_per_second || 0),
                };
            } catch (_) {
                return null;
            }
        };

        const buildLpCandidateInput = (candFacilities, extraCoinCost) => ({
            ...baseStageInput,
            compact_dispatch: true,
            always_running_recipes: baseStageInput.always_running ? [] : undefined,
            facilities: candFacilities,
            level_up: { cost: [['coins', rvCost.coins + extraCoinCost], ...rvCost.items], stock: stockToPairs(currentStock), no_sell_stock: true },
        });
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
        const specStkOffEntry = (!includeProcessing && stockToPairs(currentStock).length === 0) ? specStkOffByK.get(k) : null;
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
        const skipCand2 = sameFacs || (Number.isFinite(lp1) && Number.isFinite(lp2) && lp1 <= lp2 + 1e-3);

        let swLpSpec = null;
        const makeSwOnPrefixReady = (candFacilities, extraCoinCost) => {
            if (!useJointModel || !cleanBase.always_running || !evalSwLpParallel || typeof pkg?.exact_priority_problem !== 'function') {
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

        const useCand2 = cand2?.plan?.success && (
            !cand1?.plan?.success ||
            cand2.days < cand1.days - 1e-4 ||
            (Math.abs(cand2.days - cand1.days) <= 1e-4 && cand2Cost.facilityCoins < 1e-3)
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
        let swDecodedPlan = chosen.fastSwitched ? chosen.plan : null;
        if (!chosen.fastSwitched && useJointModel && cleanBase.always_running && typeof pkg?.exact_priority_problem === 'function') {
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
                            stageDays = swDays * 1.0001;
                            stageSwitchFacs = swFacs;
                            try {
                                const swStageJson = JSON.stringify({ floors, pace: swSol.objective });
                                const dec = JSON.parse(pkg.exact_plan(
                                    solveInpJson,
                                    swStageJson,
                                    JSON.stringify({
                                        values: swSol.values,
                                        proven: swSol.proven,
                                        bound: Number.isFinite(swSol.upper) ? swSol.upper : swSol.objective,
                                    }),
                                ));
                                if (dec?.success) swDecodedPlan = dec;
                            } catch (_) { /* keep chosen.plan */ }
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

        const diff = computeStageDiff(prevPlan, finalStagePlan, chosenUpgrades, recipeLevelByName, cleanBase.roster?.members || null);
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
    ]);

    let jointSolved = false;
    if (useJointModel && stageSpecs.length > 0) {
        report(`proc_${toRv}`, `Joint Optimization RV ${fromRv} → ${toRv}`);
        const jm = await solveJointMilpContinuous({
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
            const S = stageSpecs.length;
            for (let k = 0; k < S; k++) {
                const spec = stageSpecs[k];
                const stPlan = expandPlan(jm.decoded.stages[k]);
                const carry = (jm.decoded.carry?.[k] || [])
                    .filter(([item, q]) => item !== 'coins' && q >= 1)
                    .map(([item, q]) => [item, Math.round(q)])
                    .sort((a, b) => b[1] - a[1]);
                const diff = computeStageDiff(prevPlan, stPlan, spec.upgrades, recipeLevelByName, baseInput.roster?.members || null);
                const switches = computeStageSwitches(stPlan, spec.days, spec.useWorkshopSwitching);
                diff.switches = switches;
                rushStages.push({
                    id: spec.id,
                    kind: 'level_up',
                    fromRv: spec.fromRv,
                    toRv: spec.toRv,
                    days: spec.days,
                    rvCoinCost: spec.rvCoinCost,
                    upgradeCoinCost: spec.upgradeCoinCost,
                    plan: stPlan,
                    carry,
                    diff,
                    switches,
                });
                prevPlan = stPlan;
            }

            if (jm.hasProcStage) {
                const procPlan = expandPlan(jm.decoded.stages[S]);
                const coinRate = (procPlan.rate_per_second || 0) * 86400;
                const netGain = (coinRate - finalCoinsPerDay) * jm.tProc;
                if (netGain > 1e-3 && coinRate > finalCoinsPerDay * 1.001) {
                    c6NetGain = netGain;
                    const procDiff = computeStageDiff(prevPlan, procPlan, finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
                    const procSwitches = computeStageSwitches(procPlan, jm.tProc);
                    procDiff.switches = procSwitches;
                    processingStages.push({
                        id: `proc_${toRv}`,
                        kind: 'processing',
                        rv: toRv,
                        days: jm.tProc,
                        dailyRate: primaryRatePerDay(procPlan, primaryNonLevel),
                        netGain,
                        plan: procPlan,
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
            st.plan = expandPlan(st.plan);
            const oldSw = st.diff?.switches;
            st.diff = computeStageDiff(prevPlan, st.plan, stageSpecs[idx]?.upgrades || [], recipeLevelByName, baseInput.roster?.members || null);
            if (oldSw) st.diff.switches = oldSw;
            prevPlan = st.plan;
        }
        for (const st of processingStages) {
            st.plan = expandPlan(st.plan);
            const oldSw = st.diff?.switches;
            st.diff = computeStageDiff(prevPlan, st.plan, finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
            if (oldSw) st.diff.switches = oldSw;
            prevPlan = st.plan;
        }
    }
    finalPlan = expandPlan(finalPlan);
    const finalDiff = computeStageDiff(prevPlan, finalPlan, processingStages.length ? [] : finalUpgradeCost.upgrades, recipeLevelByName, baseInput.roster?.members || null);
    const finalSwitches = computeStageSwitches(finalPlan, null);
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

    const stages = [...rushStages, ...processingStages, finalStage];
    for (const st of stages) {
        if (!st.switches) {
            st.switches = computeStageSwitches(st.plan, st.days, st.useWorkshopSwitching);
            if (st.diff) st.diff.switches = st.switches;
        }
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
    const coinsPerDayOf = (pl) => (pl?.rate_per_second || 0) * 86400;
    const totalCoinsOutput = rushStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * (Number.isFinite(st.days) ? st.days : 0), 0)
        + processingStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * st.days, 0);
    const avgIncomePerDay = finiteDays > 0 ? totalCoinsOutput / finiteDays : 0;
    if (processingStages.length > 0 || jointSolved) {
        const baselineTotalCoins = baselineRushCoins + finalCoinsPerDay * (Number.isFinite(procDays) ? procDays : 0);
        c6NetGain = Math.max(0, totalCoinsOutput - baselineTotalCoins);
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
            finalDailyRate: finalCoinsPerDay,
            optimality,
            workshopSwitches,
        },
        strategyComparison,
    };
}
