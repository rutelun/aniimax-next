import { LEVEL_UP_COSTS, MODULE_MAX_LEVELS, simpleSetup } from './facility-config.js';
import { solveWithIncumbent, planSearchOptions } from './highs-solve.js';
import { tryPriorityPlan } from './continuous-priority-plan.js';
import { continuousProduction } from './continuous-production.js';
import { economicRecipeCounts } from './economic-recipe-counts.js';
import { switchingWorkshops, materialChains } from './material-flow-schedule.js';

const MODULE_KEY_TO_NAME = {
    ecological_module: 'Ecological Module',
    kitchen_module: 'Kitchen Module',
    resource_detector: 'Resource Detector',
    crafting_module: 'Crafting Module',
};

const SOLVE_OPTIONS = { mip_rel_gap: 0, time_limit: 30 };

function columnValues(problem, result) {
    return Array.from({ length: problem.variables }, (_, i) => result.Columns?.['x' + i]?.Primal ?? 0);
}

function tiebreakOf(problem, values) {
    return (problem.tiebreak || []).reduce((sum, [v, w]) => sum + w * (values[v] || 0), 0);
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

async function directSolveSingleStage(pkg, highs, input) {
    const inputJson = JSON.stringify(input);
    const stage = { floors: [] };

    if (input.level_up) {
        if (input.level_up.fixed_pace != null) {
            stage.pace = input.level_up.fixed_pace;
        } else {
            const luProb = JSON.parse(pkg.exact_level_up_problem(inputJson));
            if (luProb.lp) {
                const luSol = solveLp(highs, luProb);
                if (!luSol) return { success: false, error: 'Level-up model infeasible' };
                stage.pace = luSol.objective;
            }
        }
    }

    for (const target of input.priorities || []) {
        if (!target || target === 'coins') continue;
        const pProb = JSON.parse(pkg.exact_priority_problem(inputJson, JSON.stringify(stage), target));
        if (!pProb.lp) continue;
        const pSol = solveLp(highs, pProb);
        if (!pSol) return { success: false, error: `Priority ${target} infeasible` };
        if (target === 'level_up') stage.pace = pSol.objective;
        else stage.floors.push([target, pSol.objective]);
    }

    const mainProb = JSON.parse(pkg.exact_problem(inputJson, JSON.stringify(stage)));
    if (!mainProb.lp) return { success: false, error: 'Empty exact problem' };
    const mainSol = solveLp(highs, mainProb);
    if (!mainSol) return { success: false, error: 'Main problem infeasible' };

    return JSON.parse(pkg.exact_plan(inputJson, JSON.stringify(stage), JSON.stringify({
        values: mainSol.values,
        proven: mainSol.proven,
        bound: Number.isFinite(mainSol.upper) ? mainSol.upper : mainSol.objective,
    })));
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
                onIncumbent: (plan) => { checkedShift = plan; },
            });
            if (accelerated?.success) return accelerated;
        } catch (_) {
            // Fall through to continuousProduction + direct LP solve
        }
        if (opts.skipStaffingRefine && checkedShift?.success) return checkedShift;
        const searchInput = checkedShift
            ? { ...input, compact_dispatch: true, always_running_recipes: checkedShift.active_continuous_recipes }
            : { ...input, compact_dispatch: true };
        return continuousProduction(
            searchInput,
            (trial) => directSolveSingleStage(pkg, highs, trial),
        );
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
    let rLp0 = finalCoinsPerSec;
    if (includeProcessing || isRoster) {
        try {
            const p0 = JSON.parse(pkg.exact_problem(JSON.stringify({
                ...finalInput,
                always_running_recipes: cleanBase.always_running ? [] : undefined,
                compact_dispatch: true,
            }), JSON.stringify({ floors: finalFloors })));
            if (p0?.lp) {
                const r0 = highs.solve(p0.lp.split('\nGeneral\n')[0] + '\nEnd\n');
                if (r0?.Status === 'Optimal' && Number.isFinite(r0.ObjectiveValue)) {
                    rLp0 = Math.max(rLp0, r0.ObjectiveValue);
                }
            }
        } catch (_) { /* ignore */ }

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
        lpProbeProb = JSON.parse(pkg.exact_multi_stage_problem(JSON.stringify(lpProbeInput)));
        if (lpProbeProb?.lp) {
            lpProbeSol = highs.solve(lpProbeProb.lp.split('\nGeneral\n')[0] + '\nEnd\n');
            if (lpProbeSol?.Status === 'Optimal' && lpProbeProb.proc_days_var != null) {
                tProc = lpProbeSol.Columns?.['x' + lpProbeProb.proc_days_var]?.Primal ?? 0;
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
    const lpTProc = tProc;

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
                if ((lpProbeSol.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) addRecipe(name);
            }
        }
        for (const [name, vIdx] of lpProbeProb?.inventory_vars?.[stageIdx] || []) {
            if ((lpProbeSol.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) addRecipe(name);
        }
        const candidates = [];
        for (const [name, vIdx] of rVars) {
            const col = lpProbeSol.Columns?.['x' + vIdx];
            const primal = col?.Primal ?? 0;
            const dual = col?.Dual ?? -1e9;
            if (primal > 1e-9) addRecipe(name);
            else candidates.push([name, dual]);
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
                if (!isRoster && extraCount > 12) {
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
                const col = lpProbeSol.Columns?.['x' + vIdx];
                const primal = col?.Primal ?? 0;
                const dual = col?.Dual ?? -1e9;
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
    const zLpCoins = lpProbeSol?.Status === 'Optimal'
        ? (lpProbeSol.ObjectiveValue + (lpTProc > 1e-2 ? lpTProc * (procTargetRate - finalCoinsPerSec) : 0)) * 86400
        : Infinity;
    const procPenalty = hasProcStage ? lpTProc * finalCoinsPerSec * 86400 : 0;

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

    const repairExactUnits = (exactTrialJson, relaxedProb, relaxedVals, ubFallback, stageCount, allowPolish = false) => {
        if (!exactTrialJson || !relaxedProb?.variable_keys?.length || !relaxedVals?.length) return null;
        const exactProb = JSON.parse(pkg.exact_multi_stage_problem(exactTrialJson));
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
        const sol = solveLp(highs, fixedExactProb, {
            mip_rel_gap: 0.0005,
            mip_max_nodes: 256,
            mip_heuristic_effort: 0.3,
            mipIterations: 60000,
            primal_feasibility_tolerance: 1e-9,
            mip_feasibility_tolerance: 1e-9,
        });
        if (!sol) return null;
        let dec = JSON.parse(pkg.exact_multi_stage_plans(exactTrialJson, JSON.stringify({
            values: sol.values,
            proven: false,
            bound: Number.isFinite(ubFallback) ? ubFallback : sol.objective,
        })));
        if (allowPolish && !(dec?.success && dec.stages?.length === stageCount)) {
            try {
                const polLp = polishFixedIntLp(fixedExactProb.lp, sol.values);
                if (polLp) {
                    dec = JSON.parse(pkg.exact_multi_stage_plans(exactTrialJson, JSON.stringify({
                        values: polLp.values,
                        proven: false,
                        bound: Number.isFinite(ubFallback) ? ubFallback : polLp.objective,
                    })));
                    if (dec?.success && dec.stages?.length === stageCount) {
                        dec._warm = { keys: exactProb.variable_keys, values: polLp.values, objective: polLp.objective };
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
                    }
                }
            } catch (_) { /* ignore */ }
        }
        if (dec?.success && dec.stages?.length === stageCount) {
            dec._warm = { keys: exactProb.variable_keys, values: sol.values, objective: sol.objective };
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
        }
        return null;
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
    const solveJointStages = (stagesList, extraCount = 25, maxNodes = 1024, maxWorkersPerRecipe = 0, includeBaseline = !isRoster, iterBudget = 150000, warmSeed = null, initIncumbent = null) => {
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
        let hasRateConstraints = false;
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
                const rateVars = (prob.recipe_options || [])
                    .filter(opt => opt[1] === key)
                    .map(opt => opt[0]);
                if (rateVars.length) {
                    const expr = rateVars.map(v => `+ 1 x${v}`).join(' ');
                    rateLines.push(` keep_ws_r_${wsIdx}: ${expr} >= ${minRate}`);
                }
                wsIdx++;
            }
            if (unitLines.length) {
                unitOnlyProb = { ...prob, lp: appendLpConstraints(prob.lp, unitLines) };
            }
            if (!isRoster && rateLines.length) {
                hasRateConstraints = true;
                prob.lp = appendLpConstraints(unitOnlyProb.lp, rateLines);
            } else {
                prob.lp = unitOnlyProb.lp;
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
            const runMip = (targetProb) => (isRoster
                ? solveLp(highs, targetProb, {
                    mip_rel_gap: hasProcStage ? 0.01 : 0.005,
                    mip_max_nodes: hasProcStage ? Math.min(maxNodes, 64) : maxNodes,
                    mip_heuristic_effort: hasProcStage ? 0.15 : 0.4,
                    mipIterations: Math.max(iterBudget, 600000),
                })
                : solveLp(highs, targetProb, extraCount > 0
                    ? {
                        mip_rel_gap: 0.0008,
                        mip_max_nodes: maxNodes,
                        mip_heuristic_effort: extraCount <= 12 ? 0.15 : 0.4,
                        mipIterations: 400000,
                        primal_feasibility_tolerance: 1e-9,
                    }
                    : {
                        mip_rel_gap: 0.0008,
                        mip_max_nodes: maxNodes,
                        incumbentIterations: maxNodes * 200,
                        primal_feasibility_tolerance: 1e-9,
                    }, alignedIncumbent));
            let sol = runMip(prob);
            if (!sol && hasRateConstraints) {
                prob.lp = unitOnlyProb.lp;
                sol = runMip(prob);
            }
            if (!sol && prob.lp !== origLp) {
                prob.lp = origLp;
                sol = runMip(prob);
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
                const repaired = repairExactUnits(exactTrialJson, prob, vals, ub, stagesList.length, !isRoster);
                if (repaired && (isRoster || repaired.objective_coins >= obj * 86400 * 0.999)) return repaired;
                if (!isRoster && extraCount > 12) return null;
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
        try {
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
            const skipLastOnly = hasProcStage && rushDaysTotal > 30;
            const ercJoint = fullJointProb?.lp
                ? economicRecipeCounts(highs, { ...fullJointProb, production_only: true }, {
                    input: cleanBase,
                    maxNodes: 256,
                    multiStageTight: true,
                    lastStageOnly: false,
                    lastStagesCount: skipLastOnly ? 2 : jointStages.length,
                    mipHeuristicEffort: skipLastOnly ? 0 : 0.4,
                    mipRelGap: 1e-5,
                    allowContinuousWorkshops: true,
                })
                : null;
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
        && fullJointProb.stage_var_ranges?.length >= 3
        && (rushDaysTotalForBwd > 30 || ercCountsMap?.size > 0),
    );
    if (useBackwardRelax) {
        lastP2StagePrune = computeP2StagePrune(jointStages);
    }
    let decoded = useBackwardRelax
        ? null
        : isRoster
            ? solveJointStages(jointStages, 0, 1024, 0, true, 250000)
            : solveJointStages(jointStages, 0, 64, 0, true);
    const checkGapOpen = (dec) => {
        if (!dec) return true;
        const realized = dec.objective_coins - procPenalty;
        const ub = dec.upper_bound_coins - procPenalty;
        if (ub > 1 && (ub - realized) / ub >= 0.001) return true;
        if (Number.isFinite(zLpCoins) && zLpCoins > 1 && (zLpCoins - realized) / zLpCoins >= 0.03) return true;
        return false;
    };
    if (!isRoster && checkGapOpen(decoded)) {
        const dec3 = solveJointStages(jointStages, 25, 2048, 0, true, 250000, null, decoded?._warm || null);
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
            const decNoProcRv = solveJointStages(jointStages, 0, 1024, 0, false, 150000);
            if (decNoProcRv && (!decoded || decNoProcRv.objective_coins > decoded.objective_coins)) {
                decoded = decNoProcRv;
            } else {
                jointStages[jointStages.length - 1].rv_cost = prevCost;
            }
        }
    }
    if (!useBackwardRelax && !decoded && hasProcStage) {
        jointStages[jointStages.length - 1].rv_cost = [];
        decoded = solveJointStages(jointStages, isRoster ? 0 : 25, isRoster ? 512 : 1024, isRoster ? 1 : 0, true, 150000);
        if (!decoded) {
            hasProcStage = false;
            tProc = 0;
            jointStages.pop();
            decoded = solveJointStages(jointStages, isRoster ? 0 : 20, isRoster ? 512 : 1024, isRoster ? 1 : 0, true, 150000);
        }
    }

    const computeRosterLagUb = (decodedRealizedCoins = 0) => {
        let bestLagUb = zLpCoins;
        if (!lpProbeSol || lpProbeSol.Status !== 'Optimal') return bestLagUb;
        const S = stageSpecs.length;
        const coinRowsOk = (lpProbeProb.coin_rows || []).every(
            r => Math.abs(lpProbeSol.Rows?.[r]?.Dual ?? 0) < 1e-5
        );
        if (!coinRowsOk) return bestLagUb;

        const initEntries = Object.entries(initialStock).filter(([n, q]) => n !== 'coins' && q >= 1);
        const initNames = initEntries.map(([name]) => name);
        const initMap = new Map(initEntries);

        const lambda = Array.from({ length: S }, (_, k) => {
            const m = new Map();
            for (const [name, rowIdx] of lpProbeProb.inventory_rows?.[k] || []) {
                const dual = Math.max(0, -(lpProbeSol.Rows?.[rowIdx]?.Dual ?? 0));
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
                if (Number.isFinite(ercProc?.upper)) {
                    procUb = Math.min(procTargetRate, ercProc.upper);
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
                const minNet = k === 0
                    ? initEntries.map(([name, q]) => [name, -q / (spec.days * 86400)])
                    : [];
                const payload = JSON.stringify({
                    input: {
                        ...spec.stageInput,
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
                    ? solveLp(highs, prob, { mip_rel_gap: 0.01, mip_max_nodes: it === 0 ? 256 : 128 })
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
        const curUb = rosterLagUb != null ? Math.max(curRealized, rosterLagUb) : (decoded ? (decoded.upper_bound_coins - penalty) : Infinity);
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
            const fixFullUnits = (freeStage) => {
                const freeSet = freeStage instanceof Set ? freeStage : new Set([freeStage]);
                const lines = fullBoundLines.slice();
                for (let k = 0; k < fullM; k++) {
                    if (freeSet.has(k)) continue;
                    const [lo, hi] = fullJointProb.stage_var_ranges[k];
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
                return { ...fullJointProb, lp: fullLpParts[0] + '\nBounds\n' + lines.join('\n') + fullLpTail };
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
                                    if ((lpProbeSol?.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) recs.add(n.split('#')[0]);
                                }
                            }
                            for (const [n, vIdx] of lpProbeProb?.inventory_vars?.[k] || []) {
                                if ((lpProbeSol?.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) recs.add(n.split('#')[0]);
                            }
                            const rVars = lpProbeProb?.stage_recipe_vars?.[k] || [];
                            const cands = [];
                            for (const [name, vIdx] of rVars) {
                                const col = lpProbeSol?.Columns?.['x' + vIdx];
                                const primal = col?.Primal ?? 0;
                                const base = name.replace(/(__by\d+|__electric\d*|__uncovered)+$/g, '').split('#')[0];
                                if (primal > 1e-9) recs.add(base);
                                else cands.push([base, col?.Dual ?? -1e9]);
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
                            const mats = itemsByName.get(cur)?.raw_materials;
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
                const built = buildPrunedFullSubProb(freeStage);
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
                            mip_rel_gap: 0.0005,
                            mip_max_nodes: 128,
                            mip_heuristic_effort: 0.3,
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
                            mip_heuristic_effort: 0.4,
                            mipIterations: 80000,
                        }, null, false);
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
                            if (fullM === 4) {
                                const trySolve01 = () => {
                                    const built01 = buildPrunedFullSubProb(new Set([0, 1]));
                                    if (!built01) return false;
                                    let prob01 = built01.subProb;
                                    if (built01.subProb.integer_groups?.length) {
                                        const erc01 = economicRecipeCounts(highs, { ...built01.subProb, production_only: true }, {
                                            input: cleanBase,
                                            maxNodes: 1024,
                                            multiStageTight: true,
                                            mipHeuristicEffort: 0.4,
                                            mipRelGap: 1e-4,
                                            allowContinuousWorkshops: true,
                                        });
                                        if (erc01?.size) {
                                            const parts = built01.subProb.lp.split('\nBounds\n');
                                            const lines = [];
                                            let bi = 0;
                                            for (const [gKey, terms] of built01.subProb.integer_groups) {
                                                const m = /^s(\d+):(.+)$/.exec(gKey);
                                                if (!m || !terms?.length || Number(m[1]) > 1) continue;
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
                                        fullVals = mapSubToFullVals(built01.subProb, r01);
                                        fullBestObj = r01.ObjectiveValue;
                                        hasFullIncumbent = true;
                                        startK = -1;
                                        return true;
                                    }
                                    return false;
                                };
                                if (!trySolve01()) {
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
                    if ((!r.Columns || !Number.isFinite(r.ObjectiveValue)) && k + 1 < fullM) {
                        built = buildPrunedFullSubProb(new Set([k, k + 1]), relaxEarlier);
                        if (built) {
                            r = solveWithIncumbent(
                                highs,
                                built.subProb,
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
                    if (r.Columns && Number.isFinite(r.ObjectiveValue)) {
                        fullVals = mapSubToFullVals(built.subProb, r);
                        if (k === 0) {
                            fullBestObj = r.ObjectiveValue;
                            hasFullIncumbent = true;
                        }
                    }
                }
                const bwdGap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                if (hasFullIncumbent && bwdGap > 0.0015) {
                    const polOrder = [];
                    for (let k = fullM - 1; k >= 0; k--) polOrder.push(k);
                    polOrder.push(fullM - 1);
                    for (const k of polOrder) {
                        if (runFullStage(k, true, true).done) { stoppedEarly = true; break; }
                    }
                }
                stoppedEarly = true;
            }
            for (let idx = 0; !stoppedEarly && idx < sweep1Order.length; idx++) {
                if (runFullStage(sweep1Order[idx], idx >= 1, false).done) {
                    stoppedEarly = true;
                    break;
                }
            }
            const sweep1Gap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
            const rushDaysForSweep2 = stageSpecs.reduce((s, st) => s + (st.days || 0), 0);
            if (!stoppedEarly && fullM >= 2 && !(sweep1Gap <= 0.006)) {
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
            const postSweep2Gap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
            if (!stoppedEarly && hasFullIncumbent && fullM >= 3 && postSweep2Gap >= 0.002) {
                const runLnsWin = (win, maxIters) => {
                    const built = buildPrunedFullSubProb(new Set(win));
                    let subProb = built ? built.subProb : fixFullUnits(new Set(win));
                    const warmVec = built ? built.warmSub : fullVals;
                    let r = solveWithIncumbent(
                        highs,
                        subProb,
                        {
                            mip_rel_gap: 0.0005,
                            mip_max_nodes: 256,
                            mip_heuristic_effort: 0.3,
                            mipIterations: maxIters,
                        },
                        warmVec,
                        true,
                    );
                    if (built && (!r.Columns || !Number.isFinite(r.ObjectiveValue))) {
                        subProb = fixFullUnits(new Set(win));
                        r = solveWithIncumbent(
                            highs,
                            subProb,
                            {
                                mip_rel_gap: 0.0005,
                                mip_max_nodes: 256,
                                mip_heuristic_effort: 0.3,
                                mipIterations: maxIters,
                            },
                            fullVals,
                            true,
                        );
                    }
                    if (r.Columns && Number.isFinite(r.ObjectiveValue) && r.ObjectiveValue > fullBestObj + 1e-4) {
                        fullBestObj = r.ObjectiveValue;
                        fullVals = mapSubToFullVals(subProb, r);
                        hasFullIncumbent = true;
                        return true;
                    }
                    return false;
                };
                let lnsImproved = runLnsWin([0, 1], 150000);
                const after01Gap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                if (fullM >= 4 && rushDaysForSweep2 > 30 && after01Gap >= 0.005) {
                    if (runLnsWin([fullM - 2, fullM - 1], 150000)) lnsImproved = true;
                }
                const afterLnsGap = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                if (lnsImproved && afterLnsGap >= 0.002) {
                    const postOrder = [];
                    for (let s = fullM - 2; s >= 0; s--) postOrder.push(s);
                    postOrder.push(fullM - 1);
                    for (const s of postOrder) {
                        const res = runFullStage(s, true, true);
                        const g = curUb > 1 ? (curUb - (fullBestObj * 86400 - penalty)) / curUb : 0;
                        if (res.done || g < 0.002) break;
                    }
                }
            }

            if (hasFullIncumbent && (!decoded || fullBestObj > decoded.objective_coins / 86400 + 1e-4)) {
                try {
                    const ubBound = Number.isFinite(curUb) ? (curUb + penalty) / 86400 : fullBestObj;
                    const dec = repairExactUnits(fullExactTrialJson, fullJointProb, fullVals, ubBound, jointStages.length, true);
                    if (dec && (!decoded || dec.objective_coins > decoded.objective_coins + 1)) {
                        decoded = dec;
                    }
                } catch (_) { /* keep existing decoded */ }
            }
        }
    }

    if (isRoster && !decoded) {
        decoded = solveJointStages(jointStages, 0, 1024, 0, true, 250000);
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
            const solveFutCandidate = (candInpJson, candProb) => {
                const futSol = solveLp(highs, candProb, { mip_rel_gap: isRosterPlan ? 0.005 : 0.002, mip_max_nodes: isRosterPlan ? 64 : 512 });
                if (!futSol) return null;
                const futPlan = JSON.parse(pkg.exact_plan(candInpJson, futStageJson, JSON.stringify({
                    values: futSol.values,
                    proven: futSol.proven,
                    bound: Number.isFinite(futSol.upper) ? futSol.upper : futSol.objective,
                })));
                return (futPlan?.success && (futPlan.rate_per_second || 0) >= (fp.rate_per_second || 0) * (isRosterPlan ? 0.95 : 0.99)) ? futPlan : null;
            };
            if (isRosterPlan && typeof pkg.get_all_items === 'function') {
                const genIdx = futProb.lp.indexOf('\nGeneral\n');
                const lpOnly = genIdx >= 0 ? futProb.lp.slice(0, genIdx) + '\nEnd\n' : futProb.lp;
                const lpMdl = highs.createModel({ format: 'lp', data: lpOnly });
                let lpVals = null;
                try {
                    lpMdl.run();
                    if (lpMdl.getModelStatus() === highs.constants.modelStatus.optimal) {
                        const colVal = lpMdl.getSolution()?.colValue;
                        if (colVal) {
                            lpVals = new Array(futProb.variables).fill(0);
                            for (let i = 0; i < colVal.length; i++) {
                                const idx = Number(lpMdl.getColName(i).slice(1));
                                if (Number.isInteger(idx) && idx >= 0 && idx < lpVals.length) lpVals[idx] = colVal[i];
                            }
                        }
                    }
                } finally {
                    lpMdl.dispose();
                }
                if (lpVals) {
                    const keepSet = new Set();
                    const keepVariants = new Set();
                    for (const rt of fp.roster_routes || []) {
                        if (rt?.item) {
                            keepSet.add(rt.item);
                            if (rt.member != null) keepVariants.add(`${rt.item}__by${rt.member}`);
                        }
                    }
                    for (let i = 0; i < (futProb.variable_keys?.length || 0); i++) {
                        if (!(lpVals[i] > 1e-9)) continue;
                        const k = futProb.variable_keys[i];
                        if (!k || (!k.startsWith('rate:') && !k.startsWith('units:'))) continue;
                        const raw = k.slice(k.indexOf(':') + 1).replace(/#\d+$/, '');
                        const base = raw.split('__')[0];
                        const cleanVar = raw.replace(/__byowned:/g, '__by');
                        if (base) keepSet.add(base);
                        if (cleanVar && !cleanVar.includes('__byreserve:')) keepVariants.add(cleanVar);
                    }
                    for (const s of fp.coin_items || []) {
                        if (s.status === 'producing' && s.item_name) keepSet.add(s.item_name);
                    }
                    for (const [n] of LEVEL_UP_COSTS[toRv].items) keepSet.add(n);
                    for (const [n] of floors || []) keepSet.add(n);
                    for (const n of Object.keys(baseInput.season_crop_minimums || {})) keepSet.add(n);
                    const itemsByName = new Map(JSON.parse(pkg.get_all_items()).map(it => [it.name, it]));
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
                    const prunedInpJson = JSON.stringify({
                        ...futInput,
                        include_recipes: [...keepSet],
                        ...(keepVariants.size > 0 ? { include_variants: [...keepVariants] } : {}),
                    });
                    const prunedProb = JSON.parse(pkg.exact_problem(prunedInpJson, futStageJson));
                    if (prunedProb?.lp) {
                        const prunedRes = solveFutCandidate(prunedInpJson, prunedProb);
                        if (prunedRes) return prunedRes;
                    }
                }
            }
            const fullRes = solveFutCandidate(futInpJson, futProb);
            if (fullRes) return fullRes;
        } catch (_) { /* try slower pace or keep baseline */ }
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

export function augmentLpWith2PhaseControl(prob, itemsByName, { noReplant = true, switchPenalty = 1e-6 } = {}) {
    const groups = new Map();
    const keys = prob?.variable_keys || [];
    for (let v = 0; v < keys.length; v++) {
        const key = keys[v];
        if (!key) continue;
        const m = /^(s[01]):units:(.+)$/.exec(key);
        if (!m) continue;
        const sIdx = m[1] === 's0' ? 0 : 1;
        const recipeKey = cleanRecipeName(m[2]);
        const obj = itemsByName?.get(recipeKey) ?? (recipeKey.startsWith('quick_') ? itemsByName?.get(recipeKey.slice(6)) : null);
        const fac = obj?.facility ?? 'Unknown';
        const gk = `${fac}|${recipeKey}`;
        if (!groups.has(gk)) groups.set(gk, { fac, u0: [], u1: [] });
        if (sIdx === 0) groups.get(gk).u0.push(v);
        else groups.get(gk).u1.push(v);
    }

    let nextVar = prob.variables;
    const objTerms = [];
    const newCons = [];
    const newBounds = [];
    let conIdx = 0;

    for (const g of groups.values()) {
        const terms = [];
        for (const v of g.u1) terms.push(`+ 1 x${v}`);
        for (const v of g.u0) terms.push(`- 1 x${v}`);
        if (terms.length === 0) continue;

        if (noReplant && !NO_REPLANT_SWITCHABLE.has(g.fac)) {
            newCons.push(` sw_lock_${conIdx++}: ${terms.join(' ')} = 0`);
        } else {
            const xp = nextVar++;
            const xm = nextVar++;
            newBounds.push(` 0 <= x${xp} <= 1000`, ` 0 <= x${xm} <= 1000`);
            newCons.push(` sw_diff_${conIdx++}: ${terms.join(' ')} - 1 x${xp} + 1 x${xm} = 0`);
            if (switchPenalty > 0) objTerms.push(`- ${switchPenalty} x${xp} - ${switchPenalty} x${xm}`);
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

export function computePhaseTransitionSwitches(phase0Plan, phase1Plan, afterDays, { existingWorkshopSwitches = [] } = {}) {
    const mapFor = (pl) => {
        const m = new Map();
        for (const row of pl?.coin_items || []) {
            if (row.status !== 'producing' || !row.item_name || !row.facility) continue;
            const u = Math.round(row.facility_count ?? row.units ?? 0);
            if (u <= 0) continue;
            const k = `${row.facility}\0${row.item_name}`;
            m.set(k, (m.get(k) || 0) + u);
        }
        return m;
    };
    const m0 = mapFor(phase0Plan);
    const m1 = mapFor(phase1Plan);
    const allFacs = new Set([...m0.keys(), ...m1.keys()].map(k => k.split('\0')[0]));
    const afterHours = Math.max(1, Math.round((afterDays || 0) * 24));
    const switches = [];

    for (const facility of [...allFacs].sort()) {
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
            switches.push({
                afterDays,
                afterHours,
                facility,
                buildingNum: take === 1 ? nextSlot++ : 0,
                count: take,
                fromItem: decreases[i].item,
                toItem: increases[j].item,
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
                recurringDaily: false,
            });
            if (take > 1) nextSlot += take;
            i++;
        }
        while (j < increases.length) {
            const take = increases[j].rem;
            switches.push({
                afterDays,
                afterHours,
                facility,
                buildingNum: take === 1 ? nextSlot++ : 0,
                count: take,
                fromItem: null,
                toItem: increases[j].item,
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

function pruneFromProbe(probeProb, probeSol, stagesLen, itemsByName, baselinePlans, extraCount = 15) {
    const prunedLists = [];
    for (let idx = 0; idx < stagesLen; idx++) {
        const selected = new Set();
        const queue = [];
        const addRecipe = (rawName) => {
            const name = rawName ? cleanRecipeName(rawName) : '';
            if (!name || selected.has(name)) return;
            selected.add(name);
            queue.push(name);
        };
        const bp = baselinePlans[Math.min(idx, baselinePlans.length - 1)];
        for (const row of bp?.coin_items || []) {
            if (!row.status || row.status === 'producing') addRecipe(row.item_name);
        }
        for (const row of bp?.income_streams || []) addRecipe(row.name);
        if (idx > 0) {
            for (const [name, vIdx] of probeProb.inventory_vars?.[idx - 1] || []) {
                if ((probeSol.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) addRecipe(name);
            }
        }
        for (const [name, vIdx] of probeProb.inventory_vars?.[idx] || []) {
            if ((probeSol.Columns?.['x' + vIdx]?.Primal ?? 0) > 1e-6) addRecipe(name);
        }
        const candidates = [];
        for (const [name, vIdx] of probeProb.stage_recipe_vars?.[idx] || []) {
            const col = probeSol.Columns?.['x' + vIdx];
            const primal = col?.Primal ?? 0;
            const dual = col?.Dual ?? -1e9;
            if (primal > 1e-9) addRecipe(name);
            else candidates.push([name, dual]);
        }
        candidates.sort((a, b) => b[1] - a[1]);
        const seenBases = new Set();
        for (let i = 0; i < candidates.length && seenBases.size < extraCount; i++) {
            const base = cleanRecipeName(candidates[i][0]);
            if (seenBases.has(base)) continue;
            seenBases.add(base);
            addRecipe(base);
        }
        while (queue.length > 0) {
            const cur = queue.shift();
            const obj = itemsByName.get(cur);
            if (!obj?.raw_materials) continue;
            for (const mat of obj.raw_materials) {
                if (itemsByName.has(mat)) addRecipe(mat);
            }
        }
        prunedLists.push([...selected]);
    }
    return prunedLists;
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

function extractColValues(res, numVars) {
    const values = new Float64Array(numVars);
    if (!res?.Columns) return values;
    for (let i = 0; i < numVars; i++) {
        values[i] = res.Columns['x' + i]?.Primal ?? 0;
    }
    return Array.from(values);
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
}) {
    const D = stageSpec.duration_days;
    if (!Number.isFinite(D) || D <= 0.2 || typeof pkg?.exact_multi_stage_problem !== 'function') {
        return { improved: false, deltaCoins: 0 };
    }
    const mergedCost = mergeItemCosts(stageSpec.rv_cost, carryOut);
    const initStock = (carryIn || []).filter(([k, v]) => k !== 'coins' && v > 1e-5);
    const cleanStageInput = {
        ...stageSpec.input,
        compact_dispatch: true,
        level_up: null,
        level_up_preview: null,
    };

    // 1. Exact 1-stage baseline net coins under the same mergedCost & initStock
    const solveBase1 = () => {
        let checked = [];
        let last = null;
        const iters = alwaysRunning ? 3 : 1;
        for (let it = 0; it < iters; it++) {
            const p1 = JSON.stringify({
                stages: [{
                    ...stageSpec,
                    rv_cost: mergedCost,
                    input: {
                        ...cleanStageInput,
                        always_running: alwaysRunning,
                        always_running_recipes: alwaysRunning ? checked : [],
                    },
                }],
                initial_stock: initStock,
                relax_work_posts: false,
            });
            const prob = JSON.parse(pkg.exact_multi_stage_problem(p1));
            if (!prob?.lp) return null;
            const res = highs.solve(prob.lp, { mip_rel_gap: 0.001 });
            if (!res?.Columns || !['Optimal', 'Objective target reached', 'Solution limit reached'].includes(res.Status)) return null;
            const dec = JSON.parse(pkg.exact_multi_stage_plans(p1, JSON.stringify({
                values: extractColValues(res, prob.variables),
                proven: res.Status === 'Optimal',
                bound: res.ObjectiveValue ?? 0,
            })));
            if (!dec?.success) return null;
            last = dec;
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
        return last;
    };

    const base1Dec = solveBase1();
    if (!base1Dec) return { improved: false, deltaCoins: 0 };
    const baseNet = base1Dec.objective_coins;

    // 2. Fast 3-point LP probe to pick best split ratio
    const splits = [
        { tag: '33/67', f0: 1 / 3, f1: 2 / 3 },
        { tag: '50/50', f0: 0.5, f1: 0.5 },
        { tag: '67/33', f0: 2 / 3, f1: 1 / 3 },
    ];
    let bestSplit = null;
    for (const sp of splits) {
        const s2 = [
            { ...stageSpec, duration_days: D * sp.f0, rv_cost: [], rv_and_upgrade_coins: 0, input: { ...cleanStageInput, always_running: false, always_running_recipes: [] } },
            { ...stageSpec, duration_days: D * sp.f1, rv_cost: mergedCost, rv_and_upgrade_coins: stageSpec.rv_and_upgrade_coins || 0, input: { ...cleanStageInput, always_running: false, always_running_recipes: [] } },
        ];
        const prob = JSON.parse(pkg.exact_multi_stage_problem(JSON.stringify({ stages: s2, initial_stock: initStock, relax_work_posts: false })));
        if (!prob?.lp) continue;
        const augLp = augmentLpWith2PhaseControl(prob, itemsByName, { noReplant, switchPenalty: 1e-6 });
        const res = highs.solve(augLp.split('\nGeneral\n')[0] + '\nEnd\n');
        if (res?.Status === 'Optimal' && Number.isFinite(res.ObjectiveValue)) {
            const lpNet = res.ObjectiveValue * 86400;
            if (!bestSplit || lpNet > bestSplit.lpNet) {
                bestSplit = { ...sp, lpNet, prob, res };
            }
        }
    }
    if (!bestSplit || bestSplit.lpNet <= baseNet * 1.003) {
        return { improved: false, deltaCoins: 0 };
    }

    // 3. Pruned 2-phase MILP (with lazy always_running on Phase 0 when enabled)
    const prunedLists = pruneFromProbe(bestSplit.prob, bestSplit.res, 2, itemsByName, [basePlan, basePlan], 15);
    const keep0 = new Set(prunedLists[0]);
    const extraExclude0 = allBaseNames.filter(n => !keep0.has(n));
    let checkedP0 = [];
    let bestDecoded = null;
    const iters = alwaysRunning ? 3 : 1;

    for (let it = 0; it < iters; it++) {
        const mipStages = [
            {
                ...stageSpec,
                duration_days: D * bestSplit.f0,
                rv_cost: [],
                rv_and_upgrade_coins: 0,
                input: alwaysRunning
                    ? {
                        ...cleanStageInput,
                        always_running: true,
                        always_running_recipes: checkedP0,
                        restrict_to_checked_recipes: false,
                        exclude: [...new Set([...(cleanStageInput.exclude || []), ...extraExclude0])],
                    }
                    : {
                        ...cleanStageInput,
                        always_running: false,
                        always_running_recipes: prunedLists[0],
                        restrict_to_checked_recipes: true,
                    },
            },
            {
                ...stageSpec,
                duration_days: D * bestSplit.f1,
                rv_cost: mergedCost,
                rv_and_upgrade_coins: stageSpec.rv_and_upgrade_coins || 0,
                input: {
                    ...cleanStageInput,
                    always_running: false,
                    always_running_recipes: prunedLists[1],
                    restrict_to_checked_recipes: true,
                },
            },
        ];
        const mipPayload = JSON.stringify({ stages: mipStages, initial_stock: initStock, relax_work_posts: false });
        const mipProb = JSON.parse(pkg.exact_multi_stage_problem(mipPayload));
        if (!mipProb?.lp) break;
        const augMipLp = augmentLpWith2PhaseControl(mipProb, itemsByName, { noReplant, switchPenalty: 1e-6 });
        const mipRes = highs.solve(augMipLp, { mip_rel_gap: 0.001 });
        if (!mipRes?.Columns || !['Optimal', 'Objective target reached', 'Solution limit reached'].includes(mipRes.Status)) break;
        const dec = JSON.parse(pkg.exact_multi_stage_plans(mipPayload, JSON.stringify({
            values: extractColValues(mipRes, mipProb.variables),
            proven: mipRes.Status === 'Optimal',
            bound: mipRes.ObjectiveValue ?? 0,
        })));
        if (!dec?.success) break;
        bestDecoded = dec;
        if (!alwaysRunning) break;
        const next = new Set(checkedP0);
        let added = false;
        for (const row of dec.stages?.[0]?.coin_items || []) {
            if (row.status === 'producing' && !next.has(row.item_name)) {
                next.add(row.item_name);
                added = true;
            }
        }
        if (!added) break;
        checkedP0 = [...next];
    }

    if (!bestDecoded?.success || bestDecoded.stages?.length < 2) {
        return { improved: false, deltaCoins: 0 };
    }
    const deltaCoins = bestDecoded.objective_coins - baseNet;
    if (!(deltaCoins > Math.max(1, baseNet) * 0.001)) {
        return { improved: false, deltaCoins: 0 };
    }
    const afterDays = D * bestSplit.f0;
    const phase0Plan = bestDecoded.stages[0];
    const phase1Plan = bestDecoded.stages[1];
    const switches = computePhaseTransitionSwitches(phase0Plan, phase1Plan, afterDays);
    if (!switches.length) {
        return { improved: false, deltaCoins: 0 };
    }
    const avgRatePerSec = (basePlan.rate_per_second || 0) + deltaCoins / (D * 86400);
    return {
        improved: true,
        deltaCoins,
        split: bestSplit.tag,
        afterDays,
        phase0Plan,
        phase1Plan,
        switches,
        avgRatePerSec,
    };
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
    const requestedToRv = Math.min(22, targetRv ?? fromRv);
    const isFiniteHorizonOnly = micromanagement && requestedToRv <= fromRv;
    const toRv = isFiniteHorizonOnly ? fromRv : Math.min(22, Math.max(fromRv + 1, requestedToRv));
    const priorities = baseInput.priorities || ['level_up', 'coins'];
    const nonLevelPriorities = priorities.filter(p => p !== 'level_up');
    const primaryNonLevel = nonLevelPriorities[0] || 'coins';
    const totalSteps = isFiniteHorizonOnly ? 2 : (1 + (toRv - fromRv) + (includeProcessing ? 1 : 0) + (priorities.indexOf('level_up') > 0 ? 1 : 0) + (micromanagement ? 1 : 0));
    let doneSteps = 0;
    const report = (stage, label) => onProgress?.({ stage, label, done: doneSteps, total: totalSteps });

    const cleanBase = {
        ...baseInput,
        level_up: null,
        level_up_preview: null,
        level_up_strategy: false,
        prioritize_byproducts: false,
    };

    const allBaseNames = Array.from(new Set(Array.from(itemsByName.keys()).map(k => k.split('#')[0])));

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
        const baseCoinsPerDay = (basePlan.rate_per_second || 0) * 86400;
        const microBaseCoins = baseCoinsPerDay * D;
        const refined = await refineStageWithMicromanagement({
            pkg,
            highs,
            stageSpec: {
                input: { ...baseHorizonInput, priorities: ['coins'] },
                floors: [],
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
        });
        doneSteps++;
        const microNetGain = refined.improved ? refined.deltaCoins : 0;
        const stageSwitches = refined.improved
            ? computePhaseTransitionSwitches(refined.phase0Plan, refined.phase1Plan, refined.afterDays, {
                existingWorkshopSwitches: computeStageSwitches(basePlan, D),
            })
            : computeStageSwitches(basePlan, D);
        const stagePlan = refined.improved
            ? { ...refined.phase0Plan, rate_per_second: refined.avgRatePerSec }
            : basePlan;
        const stageObj = {
            id: `horizon_${fromRv}`,
            kind: 'horizon',
            rv: fromRv,
            fromRv,
            toRv: fromRv,
            days: D,
            dailyRate: (stagePlan.rate_per_second || 0) * 86400,
            plan: stagePlan,
            switches: stageSwitches,
            diff: { upgrades: [], recipes: [], team: [], switches: stageSwitches },
            microGain: microNetGain,
            microSplit: refined.improved ? refined.split : null,
            phases: refined.improved ? [refined.phase0Plan, refined.phase1Plan] : null,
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
                micromanagement: true,
                micromanagementIncludeFields: !!micromanagementIncludeFields,
                optimality: null,
                workshopSwitches: { totalSwitches: stageSwitches.reduce((n, sw) => n + (sw.count || 1), 0), stagesWithSwitches: stageSwitches.length ? 1 : 0, byFacility: {} },
            },
            strategyComparison: null,
        };
    }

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
    };
    const resolveFinalPlan = async (precomputedPlan) => {
        let fp = precomputedPlan ?? await solve(finalInput);
        if (!fp?.success) {
            return { error: fp?.error || `Failed to solve steady-state RV ${toRv}` };
        }
        let fpPrimaryRate = primaryRatePerDay(fp, primaryNonLevel);
        let fpCoinsPerDay = (fp.rate_per_second || 0) * 86400;
        const fpFloors = (fp.priorities || [])
            .filter(p => p.target && p.target !== 'level_up' && p.target !== 'coins' && (p.per_second || 0) > 1e-9
                && (beforeCoins.has(p.target) || p.target === 'Wood Blocks' || p.target === 'Mineral Sand'))
            .map(p => [p.target, beforeCoins.has(p.target) ? p.per_second : p.per_second * 0.999]);
        const skipRosterFut = toRv < 22 && isRosterPlan && ((fpFloors.some(([n]) => n === 'Wood Blocks') && fpFloors.some(([n]) => n === 'Mineral Sand')) || !fpFloors.some(([n]) => n === 'Wood Blocks' || n === 'Mineral Sand'));
        if (toRv >= 17 && !skipRosterFut) {
            const nextFp = applyFutureRvProcessing(pkg, highs, finalInput, fp, toRv, fpFloors);
            if (nextFp !== fp) {
                fp = nextFp;
                fpPrimaryRate = primaryRatePerDay(fp, primaryNonLevel);
                fpCoinsPerDay = (fp.rate_per_second || 0) * 86400;
            }
        }
        doneSteps++;
        return { finalPlan: fp, finalPrimaryRate: fpPrimaryRate, finalCoinsPerDay: fpCoinsPerDay, finalFloors: fpFloors };
    };
    const parallelFinal = Boolean(solveParallel && (useJointModel || !includeProcessing));
    const finalPromise = parallelFinal ? solveParallel(finalInput) : null;
    let finalPlan = null;
    let finalPrimaryRate = 0;
    let finalCoinsPerDay = 0;
    let finalFloors = [];
    if (!parallelFinal) {
        report(`final_${toRv}`, `Final RV ${toRv}`);
        const fin = await resolveFinalPlan(null);
        if (fin.error) return { success: false, error: fin.error };
        ({ finalPlan, finalPrimaryRate, finalCoinsPerDay, finalFloors } = fin);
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
            ...(useJointModel ? { maximize_material_work: false } : {}),
            daily_coin_expense: dailyCoinExpense,
        };

        const runCandidate = async (candFacilities, extraCoinCost) => {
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
            const plan = await solve(inp, useJointModel ? { skipStaffingRefine: true } : undefined);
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
                    const lpSol = highs.solve(prob.lp.split('\nGeneral\n')[0] + '\nEnd\n');
                    if (lpSol?.Status === 'Optimal') {
                        keep = new Set();
                        for (const [colName, col] of Object.entries(lpSol.Columns || {})) {
                            if ((col?.Primal || 0) <= 1e-7) continue;
                            const kName = prob.variable_keys?.[Number(colName.slice(1))];
                            if (kName?.startsWith('rate:')) keep.add(kName.slice(5).split('__')[0]);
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
                    if (p === 'level_up' || p === 'coins' || p === 'crop_variety') break;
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

        const lpCandidateDays = (candFacilities, extraCoinCost) => {
            if (typeof pkg?.exact_level_up_problem !== 'function') return NaN;
            try {
                const costList = [['coins', rvCost.coins + extraCoinCost], ...rvCost.items];
                const inp = {
                    ...baseStageInput,
                    compact_dispatch: true,
                    always_running_recipes: baseStageInput.always_running ? [] : undefined,
                    facilities: candFacilities,
                    level_up: { cost: costList, stock: stockToPairs(currentStock), no_sell_stock: true },
                };
                const prob = JSON.parse(pkg.exact_level_up_problem(JSON.stringify(inp)));
                if (!prob?.lp) return NaN;
                const sol = highs.solve(prob.lp.split('\nGeneral\n')[0] + '\nEnd\n');
                if (sol?.Status === 'Optimal' && sol.ObjectiveValue > 1e-9) return 1 / sol.ObjectiveValue;
            } catch (_) { /* ignore */ }
            return NaN;
        };

        const unlocked = simpleSetup(k).facilities;
        const sameFacs = facilitiesEqual(ownedFacilities, unlocked);
        const lp1 = !sameFacs ? lpCandidateDays(ownedFacilities, modStep.moduleCoins) : NaN;
        const lp2 = !sameFacs ? lpCandidateDays(unlocked, modStep.moduleCoins) : NaN;
        const skipCand1 = Number.isFinite(lp1) && Number.isFinite(lp2) && lp2 < lp1 - 1e-2;
        const skipCand2 = sameFacs || (Number.isFinite(lp1) && Number.isFinite(lp2) && lp1 <= lp2 + 1e-3);

        const buildCandInput = (candFacilities, extraCoinCost) => ({
            ...baseStageInput,
            facilities: candFacilities,
            level_up_preview: {
                cost: [['coins', rvCost.coins + extraCoinCost], ...rvCost.items],
                stock: stockToPairs(currentStock),
                no_sell_stock: true,
            },
        });
        const candParallelOpts = useJointModel ? { skipStaffingRefine: true } : undefined;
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
        if (!cand1 && !skipCand1 && !cand1Promise) cand1 = await runCandidate(ownedFacilities, modStep.moduleCoins);

        // Candidate 2: unlocked simpleSetup(k) caps + fixed-point building upgrade cost
        let cand2 = null;
        let cand2Cost = { totalCoins: modStep.moduleCoins, facilityCoins: 0, nextOwnedFacilities: ownedFacilities, upgrades: modStep.upgrades };
        if (!skipCand2) {
            cand2 = runFastCandidate(unlocked, modStep.moduleCoins) || await runCandidate(unlocked, modStep.moduleCoins);
            if (cand2.plan?.success) {
                let prevFacCoins = -1;
                for (let iter = 0; iter < 1; iter++) {
                    const usedFacs = extractUsedFacilities(cand2.plan, ownedFacilities, recipeLevelByName, unlocked);
                    cand2Cost = computeUpgradeCost(ownedFacilities, usedFacs, ownedModules, ownedModules, upgradesData);
                    if (cand2Cost.facilityCoins <= rvCost.coins * 0.005 || cand2Cost.facilityCoins === prevFacCoins) break;
                    if (useJointModel) {
                        const coinRatePerDay = (cand2.plan.rate_per_second || 0) * 86400 - dailyCoinExpense;
                        const totalCoinNeed = Math.max(0, rvCost.coins + modStep.moduleCoins + cand2Cost.facilityCoins - (currentStock.coins || 0));
                        const coinDays = totalCoinNeed <= 1e-6 ? 0 : (coinRatePerDay > 1e-6 ? totalCoinNeed / coinRatePerDay : Infinity);
                        if (Number.isFinite(coinDays) && coinDays <= cand2.days + 1e-4) break;
                    }
                    prevFacCoins = cand2Cost.facilityCoins;
                    const re = runFastCandidate(usedFacs, modStep.moduleCoins + cand2Cost.facilityCoins) || await runCandidate(usedFacs, modStep.moduleCoins + cand2Cost.facilityCoins);
                    if (!re.plan?.success || !Number.isFinite(re.days)) break;
                    cand2 = re;
                }
            }
        }
        if (cand1Promise) {
            cand1 = await cand1Promise;
            if (!cand1) cand1 = await runCandidate(ownedFacilities, modStep.moduleCoins);
        }
        if (skipCand1 && !cand2?.plan?.success) {
            cand1 = runFastCandidate(ownedFacilities, modStep.moduleCoins) || await runCandidate(ownedFacilities, modStep.moduleCoins);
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
                const swFacs = switchingWorkshops({ ...baseStageInput, facilities: ownedFacilities });
                if (swFacs.length > 0) {
                    const swInp = {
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
                    const swInpJson = JSON.stringify(swInp);
                    const swProb = JSON.parse(pkg.exact_priority_problem(swInpJson, JSON.stringify({ floors }), 'level_up'));
                    if (swProb?.lp) {
                        const lpSol = highs.solve(swProb.lp.split('\nGeneral\n')[0] + '\nEnd\n');
                        if (lpSol?.Status === 'Optimal' && lpSol.ObjectiveValue > 1e-9 && (1 / lpSol.ObjectiveValue) < stageDays - 0.05) {
                            const keepRecipes = new Set();
                            const keepVariants = new Set();
                            if (isRosterPlan) {
                                for (const rt of chosen.plan.roster_routes || []) {
                                    if (rt?.item && rt.member != null) keepVariants.add(`${rt.item}__by${rt.member}`);
                                }
                            }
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
                                swSol = solveLp(highs, swProb, {
                                    mip_rel_gap: isRosterPlan ? 0.005 : 0.0005,
                                    mip_max_nodes: 256,
                                    mip_heuristic_effort: 0.4,
                                    mipIterations: 120000,
                                });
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
            carry,
            diff,
        });

        prevPlan = finalStagePlan;
        doneSteps++;
    }

    if (parallelFinal) {
        const fin = await resolveFinalPlan(await finalPromise);
        if (fin.error) return { success: false, error: fin.error };
        ({ finalPlan, finalPrimaryRate, finalCoinsPerDay, finalFloors } = fin);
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
    const stayPromise = (solveParallel && stayInput && primaryNonLevel === 'coins') ? solveParallel(stayInput) : null;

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
                const stPlan = jm.decoded.stages[k];
                const carry = (jm.decoded.carry?.[k] || [])
                    .filter(([item, q]) => item !== 'coins' && q >= 1)
                    .map(([item, q]) => [item, Math.round(q)])
                    .sort((a, b) => b[1] - a[1]);
                const diff = computeStageDiff(prevPlan, stPlan, spec.upgrades, recipeLevelByName, cleanBase.roster?.members || null);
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
                const procPlan = jm.decoded.stages[S];
                const coinRate = (procPlan.rate_per_second || 0) * 86400;
                const netGain = (coinRate - finalCoinsPerDay) * jm.tProc;
                if (netGain > 1e-3 && coinRate > finalCoinsPerDay * 1.001) {
                    c6NetGain = netGain;
                    const procDiff = computeStageDiff(prevPlan, procPlan, finalUpgradeCost.upgrades, recipeLevelByName, cleanBase.roster?.members || null);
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

    const finalDiff = computeStageDiff(prevPlan, finalPlan, processingStages.length ? [] : finalUpgradeCost.upgrades, recipeLevelByName, cleanBase.roster?.members || null);
    const finalSwitches = computeStageSwitches(finalPlan, null);
    finalDiff.switches = finalSwitches;
    const finalStage = {
        id: `final_${toRv}`,
        kind: 'steady_state',
        rv: toRv,
        days: null,
        dailyRate: finalCoinsPerDay,
        plan: finalPlan,
        diff: finalDiff,
        switches: finalSwitches,
    };

    let microNetGain = 0;
    const coinsPerDayOf = (pl) => (pl?.rate_per_second || 0) * 86400;
    let totalCoinsOutput = rushStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * (Number.isFinite(st.days) ? st.days : 0), 0)
        + processingStages.reduce((s, st) => s + coinsPerDayOf(st.plan) * st.days, 0);
    const microBaseCoins = totalCoinsOutput;

    if (micromanagement && typeof pkg?.exact_multi_stage_problem === 'function') {
        report('micro', 'Micromanagement');
        const finiteStages = [...rushStages, ...processingStages];
        const jmCarry = jointSolved && jm?.decoded?.carry ? jm.decoded.carry : null;
        for (let k = 0; k < finiteStages.length; k++) {
            const st = finiteStages[k];
            if (!Number.isFinite(st.days) || st.days < 1.0) continue;
            const isProc = st.kind === 'processing';
            const spec = !isProc && stageSpecs[k]
                ? {
                    input: { ...stageSpecs[k].stageInput, priorities: ['coins'] },
                    floors: stageSpecs[k].floors || [],
                    duration_days: st.days,
                    rv_cost: stageSpecs[k].rvCostItems || [],
                    rv_and_upgrade_coins: (stageSpecs[k].rvCoinCost || 0) + (stageSpecs[k].upgradeCoinCost || 0),
                }
                : {
                    input: { ...finalInput, priorities: ['coins'] },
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
            const refined = await refineStageWithMicromanagement({
                pkg,
                highs,
                stageSpec: spec,
                carryIn,
                carryOut,
                basePlan: st.plan,
                itemsByName,
                allBaseNames,
                noReplant: !micromanagementIncludeFields,
                alwaysRunning: !!cleanBase.always_running,
            });
            if (refined.improved) {
                const existing = computeStageSwitches(st.plan, st.days, st.useWorkshopSwitching);
                const mergedSw = computePhaseTransitionSwitches(refined.phase0Plan, refined.phase1Plan, refined.afterDays, {
                    existingWorkshopSwitches: existing,
                });
                st.switches = mergedSw;
                if (st.diff) st.diff.switches = mergedSw;
                st.microGain = refined.deltaCoins;
                st.microSplit = refined.split;
                st.phases = [refined.phase0Plan, refined.phase1Plan];
                st.plan = { ...refined.phase0Plan, rate_per_second: refined.avgRatePerSec };
                microNetGain += refined.deltaCoins;
            }
        }
        totalCoinsOutput += microNetGain;
        doneSteps++;
    }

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
    const avgIncomePerDay = finiteDays > 0 ? totalCoinsOutput / finiteDays : 0;
    if (processingStages.length > 0 || jointSolved) {
        const baselineTotalCoins = baselineRushCoins + finalCoinsPerDay * (Number.isFinite(procDays) ? procDays : 0);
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
            const stayPlan = await solve(stayInput, { skipStaffingRefine: true });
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
            microNetGain,
            microBaseCoins,
            micromanagement: !!micromanagement,
            micromanagementIncludeFields: !!micromanagementIncludeFields,
            finalDailyRate: finalCoinsPerDay,
            optimality,
            workshopSwitches,
        },
        strategyComparison,
    };
}
