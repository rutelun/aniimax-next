import { FACILITIES, PERSONALITY_PAIRS } from './facility-config.js';
import { isRareEntry } from './roster-swaps.js';
import { buildReactiveDispatch, measuredDispatchWork, permanentWorkers } from './reactive-dispatch.js';
import { computeRouteFacilityLocks, isLockableFacility, isPlotFacility } from './facility-locks.js';
import { cropPeakInput, keepsGrowerAvailability, selectCropPeakTeam } from './crop-peaks.js';
import {
    compactMeasuredTeam,
    dispatchClose,
    fixedProduction,
    routeRequirements,
    tightenCompactedCurrencyBound,
} from './measured-team.js';
import { productionObjective } from './priority-search.js';
import { priorityCeiling } from './priority-ceilings.js';

const EPS = 1e-8;
const slots = load => Math.max(0, Math.ceil(load - 1e-6));
const ENVIRONMENT_BUILDING_ABILITY = { 'Heat Furnace': 'Fire', 'Cooling Unit': 'Ice', 'Sunlamp': 'Light' };
const RESIDENT_FACILITIES = new Set(FACILITIES.filter(f => f.category === 'Aniimo Materials').map(f => f.name));
const FACILITY_BY_NAME = new Map(FACILITIES.map(f => [f.name, f]));
const WORKSHOP_ABILITIES = new Set(['Artisanship', 'Fire', 'Wind', 'Lightning', 'Perfumery']);
const PLOT_ABILITIES = new Set(['Grass', 'Water', 'Earth', 'Dark']);
const OPPOSED_TRAIT = new Map(PERSONALITY_PAIRS.flatMap(({ names: [a, b] }) => [[a, b], [b, a]]));

const formDisplayName = entry => entry.form ? `${entry.name} (${entry.form})` : entry.name;

function maxBuiltLevel(facilities, name) {
    if (!facilities) return 99;
    const tiers = facilities[name];
    if (!Array.isArray(tiers)) return 0;
    let best = 0;
    for (const tier of tiers) {
        if ((tier?.count || 0) > 0) best = Math.max(best, tier.level || 1);
    }
    return best;
}

// Pack a set of facility personalities into the minimum number of conflict-free
// personality sets (using PERSONALITY_PAIRS). Only opposed pairs (e.g. Nimble
// vs Practical on Fire, or Faithful vs Tenacious on Wind) split into 2 sets.
function packTraitSets(traits) {
    const unique = [...new Set(traits.filter(Boolean))];
    if (!unique.length) return [[]];
    const sets = [];
    for (const trait of unique) {
        const opp = OPPOSED_TRAIT.get(trait);
        let placed = false;
        for (const set of sets) {
            if (!set.includes(opp)) {
                set.push(trait);
                placed = true;
            }
        }
        if (!placed) {
            // Seed a new set with all non-conflicting traits already seen.
            const fresh = [trait];
            for (const other of unique) {
                if (other === trait || other === opp) continue;
                if (!fresh.includes(OPPOSED_TRAIT.get(other))) fresh.push(other);
            }
            sets.push(fresh);
        }
    }
    return sets.map(s => [...new Set(s)].sort());
}

function mergeCompatibleTraits(a, b) {
    const out = [...(a || [])];
    for (const trait of b || []) {
        if (out.includes(trait)) continue;
        if (out.includes(OPPOSED_TRAIT.get(trait))) return null;
        out.push(trait);
    }
    return out.sort();
}

function pickCleanestCatalogEntry(nonPrismana, ability, { family = null, avoidWorkshops = false } = {}) {
    let best = null;
    let bestScore = null;
    for (const entry of nonPrismana) {
        if (family && entry.family !== family) continue;
        const lv = entry.abilities?.[ability] ?? 0;
        if (lv <= 0) continue;
        const extras = Object.entries(entry.abilities).filter(([a, v]) => a !== ability && v > 0);
        const workshopExtras = avoidWorkshops
            ? extras.filter(([a]) => WORKSHOP_ABILITIES.has(a)).length
            : 0;
        const score = [
            -lv,
            workshopExtras,
            extras.length,
            entry.family && !family ? 1 : 0,
            entry.form ? 1 : 0,
        ];
        const cmp = !best ? -1 : (() => {
            for (let i = 0; i < score.length; i++) {
                if (score[i] !== bestScore[i]) return score[i] - bestScore[i];
            }
            return formDisplayName(entry).localeCompare(formDisplayName(best));
        })();
        if (cmp < 0) {
            best = entry;
            bestScore = score;
        }
    }
    return best;
}

// Compute all relevant built-facility personality bonuses an owned Aniimo card
// can benefit from based on its abilities and Leisure family.
export function bestPersonalitiesForCard(card, {
    facilities = null,
    recipes = [],
    exclude = [],
    season = null,
} = {}) {
    const abilities = card?.abilities || {};
    const traits = new Set();
    const excluded = new Set(exclude || []);
    const family = card?.family || null;

    if ((abilities.Leisure || 0) > 0 && family) {
        let matchedRecipe = false;
        for (const r of recipes || []) {
            if (excluded.has(r.name)) continue;
            if (r.season && r.season !== season) continue;
            if (!RESIDENT_FACILITIES.has(r.facility) || r.family !== family) continue;
            matchedRecipe = true;
            const builtLv = maxBuiltLevel(facilities, r.facility);
            if (builtLv <= 0 || (r.facility_level || 1) > builtLv) continue;
            const trait = FACILITY_BY_NAME.get(r.facility)?.personality;
            if (trait) traits.add(trait);
        }
        if (!matchedRecipe && !(recipes || []).length) {
            for (const fac of FACILITIES) {
                if (!RESIDENT_FACILITIES.has(fac.name) || !fac.personality) continue;
                if (maxBuiltLevel(facilities, fac.name) <= 0) continue;
                traits.add(fac.personality);
            }
        }
    }

    for (const fac of FACILITIES) {
        if (!fac.personality || RESIDENT_FACILITIES.has(fac.name)) continue;
        if (!fac.ability || !((abilities[fac.ability] || 0) > 0)) continue;
        if (maxBuiltLevel(facilities, fac.name) <= 0) continue;
        traits.add(fac.personality);
    }

    return [...traits].sort();
}

// Stage 1: Build the solver roster that keeps the user's owned rare (Prismana / Legendary)
// Aniimo at their exact original indices (zeroing owned regular Aniimo so indices never shift)
// and appends a compact set of optimal non-rare catalog templates with optimal traits.
export function buildPrismanaSearchRoster({
    userRoster = [],
    catalog = [],
    facilities = null,
    recipes = [],
    exclude = [],
    limit = 26,
    season = null,
    useBestPersonalities = false,
} = {}) {
    const excluded = new Set(exclude || []);
    const nonPrismana = (catalog || []).filter(e => e?.abilities && !isRareEntry(e));
    const maxCopies = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 12, 12));

    // Preserve exact userRoster indices 0..N-1: owned Prismanas and Legendaries keep
    // their real count, while owned regular Aniimo get count 0 during Stage 1 so
    // Stage 2 can activate them in place.
    const members = userRoster.map(card => ({
        count: isRareEntry(card) ? (card.count || 0) : 0,
        abilities: { ...(card.abilities || {}) },
        personalities: useBestPersonalities
            ? bestPersonalitiesForCard(card, { facilities, recipes, exclude, season })
            : (card.personalities || []).filter(Boolean),
        family: card.family || null,
        ...(card.locked_facilities?.length ? { locked_facilities: [...card.locked_facilities] } : {}),
    }));

    if (!nonPrismana.length) return { members, templates: {} };

    const templateList = [];
    const addTemplate = (entry, traits, countCap = maxCopies) => {
        if (!entry) return;
        const cleanTraits = [...new Set((traits || []).filter(Boolean))].sort();
        const family = entry.family || null;
        const abKey = JSON.stringify(Object.entries(entry.abilities).filter(([, v]) => v > 0).sort(([a], [b]) => a.localeCompare(b)));
        for (const existing of templateList) {
            if (existing.abKey === abKey && existing.family === family) {
                const merged = mergeCompatibleTraits(existing.personalities, cleanTraits);
                if (merged) {
                    existing.personalities = merged;
                    existing.count = Math.max(existing.count, countCap);
                    return;
                }
            }
        }
        templateList.push({
            abKey,
            catalogId: entry.id,
            name: formDisplayName(entry),
            abilities: { ...entry.abilities },
            personalities: cleanTraits,
            family,
            count: countCap,
        });
    };

    // Collect active abilities, traits, and Leisure families from built facilities & recipes.
    const traitsByAbility = new Map();
    const residentFamilies = new Map(); // family -> Set<personality>
    const addAbilityTrait = (ability, trait) => {
        if (!traitsByAbility.has(ability)) traitsByAbility.set(ability, new Set());
        if (trait) traitsByAbility.get(ability).add(trait);
    };

    const hasPlots = maxBuiltLevel(facilities, 'Farmland') > 0 || maxBuiltLevel(facilities, 'Woodland') > 0;

    for (const fac of FACILITIES) {
        const lv = maxBuiltLevel(facilities, fac.name);
        if (lv <= 0) continue;
        if (ENVIRONMENT_BUILDING_ABILITY[fac.name]) {
            addAbilityTrait(ENVIRONMENT_BUILDING_ABILITY[fac.name], null);
        }
        if (fac.name === 'Crackle Generator') {
            addAbilityTrait('Lightning', null);
        }
    }

    for (const r of recipes || []) {
        if (excluded.has(r.name)) continue;
        if (r.season && r.season !== season) continue;
        const builtLv = maxBuiltLevel(facilities, r.facility);
        if (builtLv <= 0 || (r.facility_level || 1) > builtLv) continue;
        const fac = FACILITY_BY_NAME.get(r.facility);
        const trait = fac?.personality || null;
        if (RESIDENT_FACILITIES.has(r.facility) && r.family) {
            if (!residentFamilies.has(r.family)) residentFamilies.set(r.family, new Set());
            if (trait) residentFamilies.get(r.family).add(trait);
            continue;
        }
        if (r.aniimo) {
            addAbilityTrait(r.aniimo[0], trait);
        } else if (Array.isArray(r.jobs)) {
            for (const [, ab] of r.jobs) addAbilityTrait(ab, null);
        }
    }
    if (traitsByAbility.size > 0 || residentFamilies.size > 0) {
        addAbilityTrait('Hauling', null);
    }

    // 1. Built resident Leisure families (exact best non-Prismana per family + facility trait).
    for (const [family, traits] of residentFamilies) {
        const entry = pickCleanestCatalogEntry(nonPrismana, 'Leisure', { family, avoidWorkshops: true });
        for (const traitSet of packTraitSets([...traits])) {
            addTemplate(entry, traitSet, Math.min(maxCopies, 6));
        }
    }

    // 2. Cleanest highest-level non-Prismana per active non-resident ability (+ conflict-free traits).
    for (const [ability, traits] of traitsByAbility) {
        if (ability === 'Leisure') continue;
        const avoidWorkshops = !WORKSHOP_ABILITIES.has(ability);
        const entry = pickCleanestCatalogEntry(nonPrismana, ability, { avoidWorkshops });
        if (!entry) continue;
        for (const traitSet of packTraitSets([...traits])) {
            addTemplate(entry, traitSet, maxCopies);
        }
    }

    // 3. Multi-skill non-Prismana crop/hauling consolidators when plots are built,
    // allowing tight RV caps to merge light crop + hauling tasks into one Aniimo.
    if (hasPlots) {
        const byId = new Map(nonPrismana.map(e => [e.id, e]));
        addTemplate(byId.get('shrubclaw'), ['Playful'], Math.min(maxCopies, 4));
        addTemplate(byId.get('crocobask'), [], Math.min(maxCopies, 4));
        addTemplate(byId.get('stellarys-rainfall'), ['Faithful', 'Nimble', 'Playful'], Math.min(maxCopies, 4));
    }

    const templates = {};
    for (const tpl of templateList) {
        const idx = members.length;
        members.push({
            count: tpl.count,
            abilities: tpl.abilities,
            personalities: tpl.personalities,
            family: tpl.family,
            suggested: true,
        });
        templates[idx] = {
            catalogId: tpl.catalogId,
            name: tpl.name,
            abilities: tpl.abilities,
            personalities: tpl.personalities,
            family: tpl.family,
            count: tpl.count,
            assumed: true,
            catalogTemplate: true,
        };
    }
    return { members, templates };
}

function buildBaselineTimes(pkg, input, dispatch, plan = null) {
    const activeSet = new Set();
    if (plan) {
        for (const r of plan.active_continuous_recipes || []) activeSet.add(r);
        for (const s of plan.coin_items || []) if (s.status === 'producing' && s.item_name) activeSet.add(s.item_name);
        for (const r of plan.roster_routes || []) if (r.job_rate > 0 && r.item) activeSet.add(r.item);
        for (const name of Object.keys(input.season_crop_minimums || {})) activeSet.add(name);
    }
    const useRestricted = activeSet.size > 0 && !plan?.recipe_schedule;
    const baseline = JSON.parse(pkg.exact_problem(JSON.stringify({
        ...input,
        ...(useRestricted ? { always_running_recipes: [...activeSet], restrict_to_checked_recipes: true } : {}),
        ...(Object.keys(dispatch || {}).length > 0 ? { compact_dispatch: true } : {}),
        roster: { ...input.roster, dispatch },
    }), '{}'));
    const baselineTimes = new Map();
    const dispatchMap = dispatch || {};
    for (const [v, name, facility, gathering, electric, seconds] of baseline.recipe_options || []) {
        if (!gathering && !electric && dispatchMap[facility + '|' + name + '|Production']?.length) {
            baselineTimes.set(baseline.variable_keys[v], seconds);
        }
    }
    return baselineTimes;
}

function totalDeployed(counts) {
    return (counts || []).reduce((s, n) => s + (n || 0), 0);
}

const CROP_PEAK_JITTER = 0.5;
const CROP_P95_JITTER = 2.0;

function cropPeaksMet(peaks) {
    if (!peaks || !Number.isFinite(peaks.completion)) return true;
    if (peaks.targetMet != null) return Boolean(peaks.targetMet);
    const p95Ok = !peaks.recurring || !Number.isFinite(peaks.p95TargetSeconds)
        || !Number.isFinite(peaks.p95) || peaks.p95 < peaks.p95TargetSeconds;
    return peaks.completion < peaks.targetSeconds && p95Ok;
}

function keepsCropPeaks(peaks, basePeaks, { sameSpeed = false } = {}) {
    if (!basePeaks || !Number.isFinite(basePeaks.completion)) return true;
    const refOutside = (basePeaks.growerOutsideLoad || 0) > 0.10 + 1e-6
        ? basePeaks.growerOutsideLoad + 1e-3
        : basePeaks.growerOutsideLoad;
    if (!keepsGrowerAvailability(peaks.growerOutsideLoad, refOutside)) return false;
    // 8-sample recurring-crop phase hashing depends on worker.id and jitters
    // identical-speed owned swaps by ~0.1-0.3 s (and p95 by ~2-4 s when another
    // grower is stuck on a busy workshop). Do not let id-hash noise reject an
    // identical-or-faster owned replacement for a Suggested Aniimo template.
    const meanJitter = sameSpeed
        ? Math.max(CROP_PEAK_JITTER, 1.0)
        : CROP_PEAK_JITTER;
    const meanOk = basePeaks.completion < basePeaks.targetSeconds
        ? (peaks.completion < basePeaks.targetSeconds || peaks.completion <= basePeaks.completion + meanJitter)
        : peaks.completion <= basePeaks.completion + meanJitter;
    if (!meanOk) return false;
    if (basePeaks.recurring && Number.isFinite(basePeaks.p95TargetSeconds) && Number.isFinite(basePeaks.p95) && Number.isFinite(peaks.p95)) {
        const p95Jitter = sameSpeed
            ? Math.max(CROP_P95_JITTER, 0.12 * basePeaks.p95)
            : CROP_P95_JITTER;
        const p95Ok = basePeaks.p95 < basePeaks.p95TargetSeconds
            ? (peaks.p95 < basePeaks.p95TargetSeconds || peaks.p95 <= basePeaks.p95 + p95Jitter)
            : peaks.p95 <= basePeaks.p95 + p95Jitter;
        if (!p95Ok) return false;
    }
    return true;
}

// Active non-electric ingredient-fed processors whose operators are NOT locked to that facility
// (unlocked multi-task stations can still be picked up by free mobile workers; dedicated
// single-facility specialists are locked in-game and cannot be stolen by Dark/crop workers).
function activeOpenProcessors(plan, byRecipe, members = null, perm = null) {
    const list = [];
    const keys = new Set();
    let lockedKeys = new Map();
    if (members?.length) {
        lockedKeys = computeRouteFacilityLocks(members, plan?.roster_routes || [], perm || []).lockedKeys;
    } else if (plan?.roster_routes?.length) {
        // Fallback when member capacities aren't passed: a key is locked if every active operator
        // works exclusively at that single lockable facility (no plots, hauling, or other facility).
        const memberFacs = new Map();
        const memberDirty = new Set();
        const keyOps = new Map();
        for (const r of plan.roster_routes) {
            if (!(r.job_rate > 1e-8) || r.member == null) continue;
            if (isPlotFacility(r.facility) || r.jobs?.some(([n]) => n) || (r.hauling || 0) > 1e-6) {
                memberDirty.add(r.member);
                continue;
            }
            if (!isLockableFacility(r.facility)) { memberDirty.add(r.member); continue; }
            if (!memberFacs.has(r.member)) memberFacs.set(r.member, new Set());
            memberFacs.get(r.member).add(r.facility);
            const k = `${r.facility}|${r.item}|Production`;
            if (!keyOps.has(k)) keyOps.set(k, new Set());
            keyOps.get(k).add(r.member);
        }
        for (const [k, ops] of keyOps) {
            if (ops.size > 0 && [...ops].every(m => !memberDirty.has(m) && (memberFacs.get(m)?.size === 1))) {
                lockedKeys.set(k, ops);
            }
        }
    }
    for (const step of plan?.coin_items || []) {
        if (step.status !== 'producing' || !((step.busy_units ?? step.facility_count) > 0)) continue;
        if (step.electric_level != null) continue;
        const r = byRecipe.get(`${step.facility}|${step.item_name}`);
        if (!r?.ingredients?.length || !r.aniimo) continue;
        const key = `${step.facility}|${step.item_name}|Production`;
        if (keys.has(key) || lockedKeys.has(key)) continue;
        keys.add(key);
        list.push({
            key,
            facility: step.facility,
            item: step.item_name,
            ability: r.aniimo[0],
            level: r.aniimo[1],
            family: r.family ?? null,
        });
    }
    return { list, keys };
}

function matchesOpenProcessor(member, openProcs) {
    if (!member || !openProcs?.list?.length) return false;
    const abs = member.abilities || {};
    return openProcs.list.some(p => (abs[p.ability] || 0) > 0 && (!p.family || member.family === p.family));
}

function isCleanCropWorker(member, openProcs) {
    const abs = member?.abilities || {};
    if (Object.entries(abs).some(([ab, lv]) => lv > 0 && WORKSHOP_ABILITIES.has(ab))) return false;
    return !matchesOpenProcessor(member, openProcs);
}

function openProcessorDrifted(a, b, openKeys) {
    for (const key of openKeys || []) {
        const listA = (a?.[key] || []).filter(e => e.share > 1e-6);
        const listB = (b?.[key] || []).filter(e => e.share > 1e-6);
        if (listA.length !== listB.length) return true;
        const mapA = new Map(listA.map(e => [e.member, e.share]));
        for (const e of listB) {
            if (!mapA.has(e.member) || Math.abs(mapA.get(e.member) - e.share) > 1e-2) return true;
        }
    }
    return false;
}

function affectedOpenProcessorKeys(plan, byRecipe, dispatch, members, touchedIds) {
    const { list } = activeOpenProcessors(plan, byRecipe);
    if (!list.length) return new Set();
    if (!touchedIds) return new Set(list.map(p => p.key));
    const touched = new Set(touchedIds);
    const keys = new Set();
    for (const p of list) {
        const inDispatch = (dispatch?.[p.key] || []).some(e => e.share > EPS && touched.has(e.member));
        const qualifies = [...touched].some(id => {
            const m = members[id];
            return m && (m.abilities?.[p.ability] || 0) > 0 && (!p.family || m.family === p.family);
        });
        if (inDispatch || qualifies) keys.add(p.key);
    }
    return keys;
}

function withoutOpenProcessors(previous, openKeys) {
    if (!previous || !openKeys?.size) return previous;
    let copied = null;
    for (const key of openKeys) {
        if (previous[key]) {
            if (!copied) copied = { ...previous };
            delete copied[key];
        }
    }
    return copied || previous;
}

function buildDispatchTransfer(previous, fromId, toId, remainingFromMobile, { keepOnFrom = null, moveAllOthers = false, moveCopies = 1 } = {}) {
    const out = {};
    for (const [key, entries] of Object.entries(previous || {})) {
        if (!Array.isArray(entries) || !entries.length) continue;
        const fromEntry = entries.find(e => e.member === fromId && e.share > 0);
        if (!fromEntry) {
            out[key] = entries;
            continue;
        }
        if (keepOnFrom && keepOnFrom(key)) {
            out[key] = entries;
            continue;
        }
        const others = entries.filter(e => e.member !== fromId && e.member !== toId);
        const existingTo = entries.find(e => e.member === toId);
        const movedShare = (remainingFromMobile <= 0 || moveAllOthers)
            ? fromEntry.share
            : fromEntry.share * moveCopies / (remainingFromMobile + moveCopies);
        const keptShare = fromEntry.share - movedShare;
        const next = [...others];
        if (keptShare > EPS) next.push({ ...fromEntry, share: keptShare });
        next.push({
            member: toId,
            share: (existingTo?.share || 0) + movedShare,
            travel_seconds: existingTo?.travel_seconds ?? fromEntry.travel_seconds ?? 0,
        });
        out[key] = next;
    }
    return out;
}

// Trim unused personalities from any remaining active catalog templates so the UI
// only displays trait badges that are genuinely required for the plan's income/priorities.
export function trimSuggestedTraits(pkg, highs, { input, plan, templates, activeOwnedCounts, baselineTimes, checkPlan = null, out = null }) {
    if (!templates || !Object.keys(templates).length) return templates;
    const delivery = new Map(plan.delivery_assignments ?? plan.hauling_staffing);
    const len = Math.max(
        input.roster.members.length,
        plan.crop_peaks?.counts?.length || 0,
        plan.roster_workload?.length || 0,
    );
    const perm = permanentWorkers(plan, Array.from({ length: len }, (_, i) => input.roster.members[i] || { count: 0 }), RESIDENT_FACILITIES);
    const deployed = Array.from({ length: len }, (_, i) => Math.max(
        plan.crop_peaks?.counts?.[i] || 0,
        slots((plan.roster_workload?.[i] || 0) + (delivery.get(i) || 0)),
        perm[i] || 0,
    ));

    const trimmed = {};
    const retired = new Set();
    const capacities = deployed.slice();
    let curPlan = plan;
    let curMembers = input.roster.members.map(m => ({ ...m, personalities: [...(m.personalities || [])] }));
    let curBaselineTimes = baselineTimes;

    for (const [idStr, tpl] of Object.entries(templates)) {
        const id = Number(idStr);
        const activeCount = deployed[id] || 0;
        if (activeCount <= 0) {
            trimmed[id] = { ...tpl, count: 0, personalities: [] };
            continue;
        }
        const traits = [...(tpl.personalities || [])];
        if (!traits.length) {
            trimmed[id] = { ...tpl, count: activeCount, personalities: [] };
            continue;
        }
        // Only traits matching a facility this worker actually staffs or visits can matter.
        const usedFacs = new Set();
        for (const [building, m, cnt] of curPlan.staffing || []) {
            if (m === id && cnt > 0) usedFacs.add(building);
        }
        for (const step of curPlan.coin_items || []) {
            if (step.status === 'producing' && step.crew === id && step.electric_level == null) usedFacs.add(step.facility);
        }
        for (const route of curPlan.roster_routes || []) {
            if (route.member === id && route.job_rate > EPS) usedFacs.add(route.facility);
        }
        const relevant = traits.filter(t => [...usedFacs].some(fac => FACILITY_BY_NAME.get(fac)?.personality === t));
        let kept = [...relevant];
        // Irrelevant traits (matching no facility this worker staffs/visits) never
        // affect any LP coefficient and are always dropped unconditionally without solving.
        if (kept.length < traits.length) {
            curMembers = curMembers.map((m, i) => i === id ? { ...m, personalities: kept } : m);
        }
        // Try dropping all remaining relevant traits at once when there are 2+,
        // before testing them individually.
        const tryDropTraits = (trialTraits, droppedTraits) => {
            const testMembers = curMembers.map((m, i) => i === id ? { ...m, personalities: trialTraits } : m);
            const testInput = { ...input, roster: { ...input.roster, members: testMembers } };
            const curDispatch = curPlan.roster_dispatch || input.roster?.dispatch || {};
            let ok = fixedProduction(pkg, highs, testInput, curPlan, curDispatch, retired, capacities, curBaselineTimes);
            if (!ok) {
                const droppedSet = new Set(droppedTraits);
                const traitRecipes = new Set();
                for (const step of curPlan.coin_items || []) {
                    if (step.status === 'producing' && step.crew === id && step.electric_level == null
                        && droppedSet.has(FACILITY_BY_NAME.get(step.facility)?.personality)) {
                        traitRecipes.add(step.item_name);
                    }
                }
                for (const route of curPlan.roster_routes || []) {
                    if (route.member === id && route.job_rate > EPS
                        && droppedSet.has(FACILITY_BY_NAME.get(route.facility)?.personality)) {
                        traitRecipes.add(route.item);
                    }
                }
                if (traitRecipes.size) {
                    const unlockRate = firstKey => {
                        const prefix = firstKey.startsWith('rate:') ? 5
                            : firstKey.startsWith('units:') ? 6
                            : /^site:\d+:/.test(firstKey) ? firstKey.indexOf(':', 5) + 1 : -1;
                        if (prefix < 0) return false;
                        const rest = firstKey.slice(prefix);
                        const end = rest.indexOf('__by');
                        const name = (end >= 0 ? rest.slice(0, end) : rest).replace(/#\d+$/, '');
                        return traitRecipes.has(name);
                    };
                    ok = fixedProduction(pkg, highs, testInput, curPlan, curDispatch, retired, capacities, curBaselineTimes, null, null, unlockRate);
                }
            }
            if (ok && (!checkPlan || checkPlan(ok, testMembers, curDispatch))) {
                kept = trialTraits;
                curMembers = testMembers;
                curPlan = ok;
                if (ok._baselineTimes) curBaselineTimes = ok._baselineTimes;
                return true;
            }
            return false;
        };
        if (kept.length >= 2 && tryDropTraits([], kept)) {
            // All relevant traits dropped in one solve.
        } else {
            for (const trait of [...kept]) {
                tryDropTraits(kept.filter(t => t !== trait), [trait]);
            }
        }
        trimmed[id] = { ...tpl, count: activeCount, personalities: kept };
    }
    if (out) {
        out.plan = curPlan;
        out.changed = curPlan !== plan;
        out.baselineTimes = curBaselineTimes;
    }
    return trimmed;
}

// Stage 2: Given an optimal Stage-1 plan (owned Prismanas + catalog non-Prismanas),
// substitute the user's owned non-Prismanas from My Aniimo into active catalog template
// slots wherever income, priorities, level-up pace, and crop regrowth peaks do not degrade.
export function substituteOwnedNonPrismanas(pkg, highs, {
    plan,
    context,
    input,
    userRoster,
    templates,
    limit,
}) {
    if (!plan?.continuous_production_checked || !plan.comparison_seed || !plan.crop_peaks || plan.recipe_schedule) {
        return null;
    }
    const ownedLen = userRoster.length;
    const templateIds = Object.keys(templates || {}).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
    if (!templateIds.length) return null;

    const byRecipe = new Map(context.recipes.map(r => [r.facility + '|' + r.name, r]));
    const basePeaks = plan.crop_peaks;
    const baseRate = plan.rate_per_second;

    // Active owned counts start from actual Stage-1 deployed copies for Prismanas
    // (leaving spare copies of owned Prismanas available to replace Suggested Aniimo
    // after owned non-Prismanas) and 0 for owned non-Prismanas.
    const initialDeliv = new Map(plan.delivery_assignments ?? plan.hauling_staffing);
    const usedOwned = userRoster.map((m, i) => {
        if (!isRareEntry(m)) return 0;
        const dep = Math.max(
            plan.crop_peaks?.counts?.[i] || 0,
            slots((plan.roster_workload?.[i] || 0) + (initialDeliv.get(i) || 0)),
        );
        return Math.min(m.count || 0, dep);
    });
    const remainingOwned = u => Math.max(0, (userRoster[u].count || 0) - usedOwned[u]);

    let curPlan = plan;
    let curDispatch = plan.roster_dispatch || plan.reactive_dispatch || {};
    let curMembers = input.roster.members.map((m, i) => ({
        ...m,
        count: i < ownedLen ? usedOwned[i] : (m.count || 0),
        personalities: [...(m.personalities || [])],
        ...(templates[i] ? { assumed: true, catalogTemplate: true } : {}),
    }));
    let baselineTimes = buildBaselineTimes(pkg, { ...input, roster: { ...input.roster, members: curMembers } }, curDispatch, plan);

    const padMembersWithAssumed = (list, p) => {
        const out = list.map(m => m ? { ...m } : { count: 0, abilities: {}, personalities: [], assumed: true });
        for (const [id, ability, level, capacity = 1, family = null] of p?.assumed_aniimo || []) {
            if (!out[id]) out[id] = { count: capacity, abilities: { [ability]: level }, personalities: [], assumed: true, family };
        }
        const len = Math.max(out.length, p?.roster_workload?.length || 0);
        for (let i = 0; i < len; i++) {
            if (!out[i]) out[i] = { count: 0, abilities: {}, personalities: [], assumed: true };
        }
        return out;
    };
    const assumedWorkingCount = p => (p?.assumed_aniimo || [])
        .reduce((sum, [id]) => sum + slots(p?.roster_workload?.[id] || 0), 0);

    const buildContextMembers = (membersList, curCounts, p = curPlan) => padMembersWithAssumed(membersList.map((m, i) => {
        if (i < ownedLen) return { ...m, assumed: false };
        if (templates[i]) return { ...templates[i], count: curCounts[i] ?? m.count, assumed: true, catalogTemplate: true };
        return m;
    }), p);

    const getDeployed = p => {
        const deliv = new Map(p.delivery_assignments ?? p.hauling_staffing);
        const len = Math.max(
            curMembers.length,
            p.crop_peaks?.counts?.length || 0,
            p.roster_workload?.length || 0,
        );
        return Array.from({ length: len }, (_, i) => Math.max(
            p.crop_peaks?.counts?.[i] || 0,
            slots((p.roster_workload?.[i] || 0) + (deliv.get(i) || 0)),
        ));
    };

    const preserveDispatchedProduction = (policy, baseline) => {
        if (!baseline || !Object.keys(baseline).length) return policy;
        const out = { ...policy };
        for (const key of Object.keys(out)) {
            if ((key.endsWith('|Production') || key.endsWith('|Hauling')) && !(baseline[key]?.length > 0)) {
                delete out[key];
            }
        }
        return out;
    };

    const effectiveBasePeaks = { ...basePeaks };

    const getPermanentMap = p => {
        const byBuilding = new Map();
        const total = permanentWorkers(p, padMembersWithAssumed(curMembers, p), RESIDENT_FACILITIES);
        for (const [building, member, count] of p.staffing || []) {
            if (!(count > 0)) continue;
            if (!byBuilding.has(member)) byBuilding.set(member, []);
            byBuilding.get(member).push([building, count]);
        }
        return { byBuilding, total };
    };

    let changed = false;

    const syncLayoutCrew = (baseLayout, p) => {
        if (!baseLayout?.pieces?.length || !p?.coin_items?.length) return baseLayout;
        const crewsByKey = new Map();
        for (const step of p.coin_items) {
            if (step.status !== 'producing' || step.electric_level != null || step.crew == null) continue;
            const key = `${step.facility}|${step.item_name}`;
            if (!crewsByKey.has(key)) crewsByKey.set(key, []);
            const list = crewsByKey.get(key);
            const n = Math.max(0, Math.round(step.facility_count || 0));
            for (let k = 0; k < n; k++) list.push(step.crew);
        }
        if (!crewsByKey.size) return baseLayout;
        const remaining = new Map([...crewsByKey].map(([k, v]) => [k, v.slice()]));
        const pieces = baseLayout.pieces.map(piece => ({
            ...piece,
            members: (piece.members || []).map(site => {
                if (site.electric_level != null || !site.crop) return site;
                const bucket = remaining.get(`${site.facility}|${site.crop}`);
                if (!bucket?.length) return site;
                const keepIdx = site.crew != null ? bucket.indexOf(site.crew) : -1;
                const nextCrew = keepIdx >= 0 ? bucket.splice(keepIdx, 1)[0] : bucket.shift();
                return nextCrew === site.crew ? site : { ...site, crew: nextCrew };
            }),
        }));
        return { ...baseLayout, pieces };
    };

    const buildActiveMembers = (membersList, capacities, p) => padMembersWithAssumed(membersList, p).map((m, i) => {
        if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
        if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
        return m;
    });

    // Recompute productionPickup for all active open ingredient-fed processors
    // against the solved workloads so newly activated or newly freed eligible
    // workers (e.g. Dark >= 3 on Jukebox Dryer) are honestly accounted for,
    // then run an exact travel-only pass so returned routes match travel_seconds.
    const repriceOpenProcessors = (nextPlan, initialPolicy, {
        nextInput,
        nextMembers,
        retired,
        capacities,
        baseline,
        postOverrides = null,
        unlockAnchor = null,
        basePolicy = curDispatch,
        membersOverride = null,
        touchedIds = null,
        allowShareFallback = false,
    }) => {
        let cur = nextPlan;
        let curPol = initialPolicy;
        const activeFor = p => membersOverride
            ? membersOverride(p)
            : buildActiveMembers(nextMembers, capacities, p);

        // Stage A: Converge open-processor membership & shares (>1% change)
        // for processors affected by the touched workers (or all if touchedIds is null).
        for (let iter = 0; iter < 3; iter++) {
            const active = activeFor(cur);
            const openKeys = affectedOpenProcessorKeys(cur, byRecipe, curPol, active, touchedIds);
            if (!openKeys.size) break;
            const refreshed = preserveDispatchedProduction(buildReactiveDispatch({
                ...context,
                layout: syncLayoutCrew(context.layout, cur),
                members: active,
                busy: cur.roster_workload,
                permanent: permanentWorkers(cur, active, RESIDENT_FACILITIES),
                routes: cur.roster_routes,
                previous: withoutOpenProcessors(curPol, openKeys),
            }), basePolicy);
            if (!openProcessorDrifted(curPol, refreshed, openKeys)) break;
            const refit = fixedProduction(pkg, highs, nextInput, curPlan, refreshed, retired, capacities, baseline, postOverrides, unlockAnchor);
            if (!refit || refit.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(refit) > assumedWorkingCount(curPlan)) {
                if (allowShareFallback) break;
                return null;
            }
            cur = refit;
            curPol = refreshed;
        }

        // Stage B: Exact travel-only reconciliation holding converged shares fixed,
        // guaranteeing `walkOk` in post-compact layout verification.
        for (let iter = 0; iter < 2; iter++) {
            const active = activeFor(cur);
            const priced = preserveDispatchedProduction(buildReactiveDispatch({
                ...context,
                layout: syncLayoutCrew(context.layout, cur),
                members: active,
                busy: cur.roster_workload,
                permanent: permanentWorkers(cur, active, RESIDENT_FACILITIES),
                routes: cur.roster_routes,
                previous: curPol,
            }), basePolicy);
            if (dispatchClose(curPol, priced)) {
                return { next: cur, priced, activeNext: active };
            }
            const refit = fixedProduction(pkg, highs, nextInput, curPlan, priced, retired, capacities, baseline, postOverrides, unlockAnchor);
            if (!refit || refit.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(refit) > assumedWorkingCount(curPlan)) {
                return null;
            }
            cur = refit;
            curPol = priced;
        }
        return { next: cur, priced: curPol, activeNext: activeFor(cur) };
    };

    const tryPermanentSwap = (t, building, u, isResident = false) => {
        const deployed = getDeployed(curPlan);
        const oldTPost = isResident
            ? (curPlan.coin_items || []).filter(s => s.status === 'producing' && s.facility === building && s.crew === t).reduce((sum, s) => sum + (s.facility_count || 0), 0)
            : (curPlan.staffing || []).find(([b, m]) => b === building && m === t)?.[2] || 0;
        const oldUPost = isResident
            ? (curPlan.coin_items || []).filter(s => s.status === 'producing' && s.facility === building && s.crew === u).reduce((sum, s) => sum + (s.facility_count || 0), 0)
            : (curPlan.staffing || []).find(([b, m]) => b === building && m === u)?.[2] || 0;
        if (oldTPost <= 0) return false;

        const nextUsedU = usedOwned[u] + 1;
        const nextTCount = Math.max(0, deployed[t] - 1);
        const nextMembers = curMembers.map((m, i) => {
            if (i === u) return {
                count: nextUsedU,
                abilities: { ...(userRoster[u].abilities || {}) },
                personalities: (userRoster[u].personalities || []).filter(Boolean),
                family: userRoster[u].family || null,
            };
            if (i === t) return { ...m, count: nextTCount };
            return m;
        });
        const capacities = deployed.slice();
        capacities[u] = nextUsedU;
        capacities[t] = nextTCount;
        const retired = new Set();
        if (nextTCount === 0) retired.add(t);

        const postOverrides = isResident ? null : new Map();
        if (postOverrides) {
            postOverrides.set(`staff:${building}:owned:${t}`, Math.max(0, oldTPost - 1));
            postOverrides.set(`staff:${building}:owned:${u}`, oldUPost + 1);
        }
        const unlockAnchor = isResident
            ? (baseKey, _k, i) => (i === t || i === u) && baseKey.startsWith('units:')
            : null;

        const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };
        const next = fixedProduction(pkg, highs, nextInput, curPlan, curDispatch, retired, capacities, baselineTimes, postOverrides, unlockAnchor);
        if (!next || next.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(next) > assumedWorkingCount(curPlan)) {
            return false;
        }

        const nextWithAssumed = padMembersWithAssumed(nextMembers, next);
        const nextPerm = permanentWorkers(next, nextWithAssumed, RESIDENT_FACILITIES);
        const activeMembers = nextWithAssumed.map((m, i) => {
            if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
            if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
            return m;
        });
        // A pure permanent post swap (where neither t nor u has mobile work in dispatch)
        // does not alter mobile routes or crop queues; keep curDispatch intact to avoid
        // spurious delivery repricing drift on unrelated workers.
        const touchesDispatch = Object.values(curDispatch).some(entries =>
            entries?.some(e => (e.member === t || e.member === u) && e.share > EPS));
        const hasNewMobile = (nextUsedU - (nextPerm[u] || 0)) > 0 || (nextTCount - (nextPerm[t] || 0)) > 0;
        let verified = next;
        let priced = curDispatch;
        if (touchesDispatch || hasNewMobile) {
            const conv = repriceOpenProcessors(next, curDispatch, {
                nextInput, nextMembers, retired, capacities, baseline: baselineTimes,
                postOverrides, unlockAnchor, touchedIds: [t, u],
            });
            if (!conv) return false;
            verified = conv.next;
            priced = conv.priced;
        }
        const measured = measuredDispatchWork(verified, priced, context.recipes);
        let peaks;
        if (!touchesDispatch && !hasNewMobile && curPlan.crop_peaks?.counts) {
            const nextCounts = curPlan.crop_peaks.counts.slice();
            while (nextCounts.length < nextWithAssumed.length) nextCounts.push(0);
            nextCounts[u] = Math.max(nextCounts[u] || 0, nextUsedU);
            nextCounts[t] = Math.min(nextCounts[t] || 0, nextTCount);
            const nextBaseCounts = curPlan.crop_peaks.baseCounts ? curPlan.crop_peaks.baseCounts.slice() : null;
            if (nextBaseCounts) {
                while (nextBaseCounts.length < nextWithAssumed.length) nextBaseCounts.push(0);
                nextBaseCounts[u] = Math.max(nextBaseCounts[u] || 0, nextUsedU);
                nextBaseCounts[t] = Math.min(nextBaseCounts[t] || 0, nextTCount);
            }
            peaks = {
                ...curPlan.crop_peaks,
                counts: nextCounts,
                ...(nextBaseCounts ? { baseCounts: nextBaseCounts } : {}),
            };
        } else {
            const ctxMembers = buildContextMembers(nextMembers, capacities, verified);
            peaks = selectCropPeakTeam({
                ...cropPeakInput({
                    ...context,
                    members: ctxMembers,
                    busy: verified.roster_workload,
                    permanent: permanentWorkers(verified, ctxMembers, RESIDENT_FACILITIES),
                    routes: verified.roster_routes,
                    delivery: measured.delivery,
                    limit,
                }),
                recommend: false,
            });
        }
        if (!keepsCropPeaks(peaks, effectiveBasePeaks)) return false;
        if (totalDeployed(peaks.counts) > totalDeployed(curPlan.crop_peaks.counts)) return false;
        if ((peaks.counts[t] || 0) > nextTCount) return false;

        usedOwned[u] = nextUsedU;
        curMembers = nextMembers;
        curDispatch = priced;
        curPlan = {
            ...verified,
            crop_peaks: peaks,
            reactive_dispatch: priced,
            roster_dispatch: priced,
            layout_walking: measured.walking,
            delivery_assignments: measured.delivery,
            hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
        };
        if (verified._baselineTimes) baselineTimes = verified._baselineTimes;
        changed = true;
        return true;
    };

    const tryMobileSwap = (t, u, swapCount = 1, ownedAddCount = swapCount) => {
        const deployed = getDeployed(curPlan);
        const { total: perm } = getPermanentMap(curPlan);
        const mobileT = deployed[t] - (perm[t] || 0);
        const countToSwap = Math.min(swapCount, mobileT);
        const addCount = Math.min(Math.max(countToSwap, ownedAddCount), remainingOwned(u));
        if (countToSwap <= 0 || addCount < countToSwap) return false;
        const extraOwned = addCount - countToSwap;
        const curPeakTotal = totalDeployed(curPlan.crop_peaks.counts);
        if (extraOwned > 0 && Number.isFinite(limit) && curPeakTotal + extraOwned > limit) return false;

        const nextUsedU = usedOwned[u] + addCount;
        const nextTCount = Math.max(perm[t] || 0, deployed[t] - countToSwap);
        const nextMembers = curMembers.map((m, i) => {
            if (i === u) return {
                count: nextUsedU,
                abilities: { ...(userRoster[u].abilities || {}) },
                personalities: (userRoster[u].personalities || []).filter(Boolean),
                family: userRoster[u].family || null,
            };
            if (i === t) return { ...m, count: nextTCount };
            return m;
        });
        const capacities = deployed.slice();
        capacities[u] = nextUsedU;
        capacities[t] = nextTCount;
        const retired = new Set();
        if (nextTCount === 0) retired.add(t);

        const unlockAnchor = (baseKey, _k, i) => (i === t || i === u) && baseKey.startsWith('post:');
        const activeMembers = padMembersWithAssumed(nextMembers, curPlan).map((m, i) => {
            if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
            if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
            return m;
        });
        const nextPerm = activeMembers.map((_, i) => perm[i] || 0);
        const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };

        // Full-time (>=100%) jobs (Mine, Well, full workshops) and trait-boosted jobs
        // do not split across copies when the template keeps >= 1 copy. Keep them intact
        // on the template and move the mobile workload (Hauling, plots, fractional work) first.
        const fullTimeKeys = mobileT > 1 ? fullTimeDispatchKeys(curPlan, t) : new Set();
        const tTraits = new Set(curMembers[t]?.personalities || []);
        const uTraits = new Set(userRoster[u]?.personalities || []);
        const uAbilities = userRoster[u]?.abilities || {};
        const uFamily = userRoster[u]?.family || null;
        const canUCoverKey = key => {
            const [fac, item, role] = key.split('|');
            if (role === 'Hauling') return (uAbilities.Hauling || 0) >= 1;
            const rec = byRecipe.get(`${fac}|${item}`);
            if (fac === 'Farmland' || fac === 'Woodland') {
                const jobs = (rec?.jobs || []).filter(([, ab]) => ab === role);
                return jobs.length > 0 && jobs.every(([, ab, lv]) => (uAbilities[ab] || 0) >= lv);
            }
            if (!rec?.aniimo) return false;
            const [ab, lv] = rec.aniimo;
            const minLv = (rec.raw_materials?.length || rec.ingredients?.length) ? 1 : lv;
            return (uAbilities[ab] || 0) >= minLv && (!rec.family || uFamily === rec.family);
        };
        const isDedicatedOnT = key => {
            if (fullTimeKeys.has(key)) return true;
            if (!canUCoverKey(key)) return true;
            const [fac, , role] = key.split('|');
            if (role === 'Hauling') return false;
            const tr = FACILITY_BY_NAME.get(fac)?.personality;
            return Boolean(tr && tTraits.has(tr) && !uTraits.has(tr));
        };
        const hasDedicatedOnT = nextTCount > (perm[t] || 0) && Object.entries(curDispatch).some(([key, entries]) =>
            isDedicatedOnT(key) && entries?.some(e => e.member === t && e.share > EPS));
        let dedicatedCopies = 0;
        if (hasDedicatedOnT) {
            let dedLoad = 0;
            for (const r of curPlan.roster_routes || []) {
                if (r.member !== t || !(r.job_rate > EPS)) continue;
                if (r.facility === 'Farmland' || r.facility === 'Woodland') {
                    const rReqs = routeRequirements(r, byRecipe) || [];
                    if (rReqs.some(([ab]) => isDedicatedOnT(`${r.facility}|${r.item}|${ab}`))) {
                        dedLoad += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
                    }
                } else if (isDedicatedOnT(`${r.facility}|${r.item}|Production`)) {
                    dedLoad += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
                }
            }
            dedicatedCopies = Math.min(mobileT - 1, Math.max(1, Math.ceil(dedLoad - 1e-6)));
        }
        const remainingNonDed = Math.max(0, mobileT - dedicatedCopies - countToSwap);

        const transferVariants = [];
        if (hasDedicatedOnT) {
            transferVariants.push(buildDispatchTransfer(curDispatch, t, u, remainingNonDed, {
                keepOnFrom: isDedicatedOnT,
                moveAllOthers: true,
                moveCopies: addCount,
            }));
            if (remainingNonDed > 0) {
                transferVariants.push(buildDispatchTransfer(curDispatch, t, u, remainingNonDed, {
                    keepOnFrom: isDedicatedOnT,
                    moveAllOthers: false,
                    moveCopies: addCount,
                }));
            }
        }
        transferVariants.push(buildDispatchTransfer(curDispatch, t, u, mobileT - countToSwap, { moveCopies: addCount }));

        // When substituting a clean pure-crop owned worker (no workshop or active open
        // processor abilities), also try letting preferCropWorkers move plot jobs off
        // workshop-sharing growers (or overloaded growers when crop regrowth is above target).
        const openProcs = activeOpenProcessors(curPlan, byRecipe);
        const uCleanCrop = isCleanCropWorker(userRoster[u], openProcs);
        if (uCleanCrop && [...PLOT_ABILITIES].some(ab => (userRoster[u]?.abilities?.[ab] || 0) > 0)) {
            const workshopMembers = new Set();
            for (const r of curPlan.roster_routes || []) {
                if (r.job_rate > EPS && r.facility !== 'Farmland' && r.facility !== 'Woodland') {
                    workshopMembers.add(r.member);
                }
            }
            const needsCropHelp = !cropPeaksMet(curPlan.crop_peaks);
            const baseSeed = transferVariants[0];
            const relieved = { ...baseSeed };
            let clearedAny = false;
            for (const [key, entries] of Object.entries(baseSeed)) {
                const [fac, , role] = key.split('|');
                if ((fac !== 'Farmland' && fac !== 'Woodland') || role === 'Hauling') continue;
                if (!((userRoster[u]?.abilities?.[role] || 0) > 0)) continue;
                if (needsCropHelp || entries?.some(e => e.share > EPS && workshopMembers.has(e.member))) {
                    delete relieved[key];
                    clearedAny = true;
                }
            }
            if (clearedAny) transferVariants.unshift(relieved);
        }

        for (const seededPolicy of transferVariants) {
            // Drop routes on `t` whose dispatch keys were transferred off `t` in `seededPolicy`
            // so a template dropping from 2 -> 1 copy (e.g. a lone Mine worker after moving
            // Hauling/Reclaiming to an owned Shrubclaw) is recognized as focused with 0 walking.
            const routeKept = r => {
                if (r.member !== t) return true;
                if (nextTCount === 0) return false;
                if (r.facility === 'Farmland' || r.facility === 'Woodland') {
                    const rReqs = routeRequirements(r, byRecipe) || [];
                    return rReqs.some(([ab]) => seededPolicy[`${r.facility}|${r.item}|${ab}`]?.some(e => e.member === t && e.share > EPS));
                }
                const prodKey = `${r.facility}|${r.item}|Production`;
                return !seededPolicy[prodKey] || seededPolicy[prodKey].some(e => e.member === t && e.share > EPS);
            };
            const policy = preserveDispatchedProduction(buildReactiveDispatch({
                ...context,
                layout: syncLayoutCrew(context.layout, curPlan),
                members: activeMembers,
                busy: curPlan.roster_workload.map((w, i) => i === t && nextTCount === 0 ? 0 : w),
                permanent: nextPerm,
                routes: curPlan.roster_routes.filter(routeKept),
                previous: seededPolicy,
            }), curDispatch);

            let next = fixedProduction(pkg, highs, nextInput, curPlan, policy, retired, capacities, baselineTimes, null, unlockAnchor);
            if (!next || next.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(next) > assumedWorkingCount(curPlan)) {
                continue;
            }

            const conv = repriceOpenProcessors(next, policy, {
                nextInput, nextMembers, retired, capacities, baseline: baselineTimes,
                unlockAnchor, touchedIds: [t, u],
            });
            if (!conv) continue;
            next = conv.next;
            const priced = conv.priced;
            const measured = measuredDispatchWork(next, priced, context.recipes);
            const ctxMembers = buildContextMembers(nextMembers, capacities, next);
            let peaks = selectCropPeakTeam({
                ...cropPeakInput({
                    ...context,
                    members: ctxMembers,
                    busy: next.roster_workload,
                    permanent: permanentWorkers(next, ctxMembers, RESIDENT_FACILITIES),
                    routes: next.roster_routes,
                    delivery: measured.delivery,
                    limit,
                }),
                recommend: false,
            });
            const tAbs = curMembers[t]?.abilities || {};
            const sameSpeedCropSwap = [...PLOT_ABILITIES].every(ab =>
                !(tAbs[ab] > 0) || (uAbilities[ab] || 0) >= tAbs[ab]
            ) && (!(uAbilities.Hauling > 0) || (tAbs.Hauling || 0) > 0)
                && (!matchesOpenProcessor(userRoster[u], openProcs) || matchesOpenProcessor(curMembers[t], openProcs))
                && !Object.entries(uAbilities).some(([ab, lv]) => lv > 0 && WORKSHOP_ABILITIES.has(ab) && !(tAbs[ab] > 0));
            // An owned Aniimo with identical abilities, family, and required traits
            // to the Suggested template behaves identically in-game; never reject it
            // due to Monte Carlo worker.id-hash jitter after prior swaps.
            const allAbsKeys = new Set([...Object.keys(tAbs), ...Object.keys(uAbilities)]);
            const tUsedTraits = new Set((curPlan.roster_routes || [])
                .filter(r => r.member === t && r.job_rate > EPS)
                .map(r => FACILITY_BY_NAME.get(r.facility)?.personality)
                .filter(tr => tr && tTraits.has(tr)));
            const exactCloneSwap = nextTCount === 0
                && [...allAbsKeys].every(ab => (tAbs[ab] || 0) === (uAbilities[ab] || 0))
                && (curMembers[t]?.family || null) === uFamily
                && [...tUsedTraits].every(tr => uTraits.has(tr));
            if (exactCloneSwap && totalDeployed(peaks.counts) > totalDeployed(curPlan.crop_peaks.counts)
                && totalDeployed(peaks.baseCounts || peaks.counts) <= totalDeployed(curPlan.crop_peaks.counts)) {
                peaks = selectCropPeakTeam({
                    ...cropPeakInput({
                        ...context,
                        members: ctxMembers,
                        busy: next.roster_workload,
                        permanent: permanentWorkers(next, ctxMembers, RESIDENT_FACILITIES),
                        routes: next.roster_routes,
                        delivery: measured.delivery,
                        limit: totalDeployed(curPlan.crop_peaks.counts),
                    }),
                    recommend: false,
                });
            }
            if (!exactCloneSwap && !keepsCropPeaks(peaks, effectiveBasePeaks, { sameSpeed: sameSpeedCropSwap })) continue;
            const maxTotal = curPeakTotal + extraOwned;
            if (totalDeployed(peaks.counts) > maxTotal) continue;
            if (Number.isFinite(limit) && totalDeployed(peaks.counts) > limit) continue;
            if ((peaks.counts[t] || 0) > nextTCount) continue;

            const committedU = extraOwned > 0
                ? Math.min(nextUsedU, Math.max(usedOwned[u] + countToSwap, peaks.counts[u] || 0))
                : nextUsedU;
            usedOwned[u] = committedU;
            curMembers = committedU === nextUsedU
                ? nextMembers
                : nextMembers.map((m, i) => i === u ? { ...m, count: committedU } : m);
            curDispatch = priced;
            curPlan = {
                ...next,
                crop_peaks: peaks,
                reactive_dispatch: priced,
                roster_dispatch: priced,
                layout_walking: measured.walking,
                delivery_assignments: measured.delivery,
                hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
            };
            if (next._baselineTimes) baselineTimes = next._baselineTimes;
            changed = true;
            return true;
        }
        return false;
    };

    const fullTimeDispatchKeys = (p, member) => {
        const loadByKey = new Map();
        for (const r of p.roster_routes || []) {
            if (r.member !== member || !(r.job_rate > EPS)) continue;
            if (r.facility === 'Farmland' || r.facility === 'Woodland') continue;
            const load = (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
            const key = `${r.facility}|${r.item}|Production`;
            loadByKey.set(key, (loadByKey.get(key) || 0) + load);
        }
        const full = new Set();
        for (const [key, load] of loadByKey) {
            if (load >= 0.99) full.add(key);
        }
        return full;
    };

    // Phase 2A: Permanent posts (Climate -> Generators -> Residents).
    const runPermanentSwaps = () => {
        const postKindRank = b => ENVIRONMENT_BUILDING_ABILITY[b] ? 0 : b === 'Crackle Generator' ? 1 : 2;
        const permSlots = [];
        for (const [building, member, count] of curPlan.staffing || []) {
            if (!templates[member] || !(count > 0)) continue;
            for (let k = 0; k < count; k++) permSlots.push({ building, member, isResident: false });
        }
        for (const step of curPlan.coin_items || []) {
            if (step.status !== 'producing' || !RESIDENT_FACILITIES.has(step.facility) || step.crew == null) continue;
            if (!templates[step.crew] || !(step.facility_count > 0)) continue;
            for (let k = 0; k < step.facility_count; k++) permSlots.push({ building: step.facility, member: step.crew, isResident: true });
        }
        permSlots.sort((a, b) => postKindRank(a.building) - postKindRank(b.building) || a.member - b.member);

        // Fast batch pass for independent non-resident climate/generator posts:
        // greedily pair lowest-utility idle owned non-rare workers (with >= template level)
        // and verify all paired swaps in a single fixedProduction solve before falling back.
        const dispatchedMembers = new Set();
        for (const entries of Object.values(curDispatch)) {
            for (const e of entries || []) if (e.share > EPS) dispatchedMembers.add(e.member);
        }
        const batchPairs = [];
        const batchUsed = usedOwned.slice();
        const batchRem = u => Math.max(0, (userRoster[u].count || 0) - batchUsed[u]);
        for (const { building, member: t, isResident } of permSlots) {
            if (isResident || RESIDENT_FACILITIES.has(building)) continue;
            if (dispatchedMembers.has(t)) continue;
            const tpl = templates[t];
            const envAb = ENVIRONMENT_BUILDING_ABILITY[building];
            const isGen = building === 'Crackle Generator';
            const neededAb = envAb || (isGen ? 'Lightning' : null);
            const neededLv = isGen ? (tpl.abilities?.Lightning || 1) : (tpl.abilities?.[envAb] || 1);
            if (!neededAb) continue;
            const cands = [];
            for (let u = 0; u < ownedLen; u++) {
                if (batchRem(u) <= 0 || dispatchedMembers.has(u)) continue;
                const m = userRoster[u];
                if (!((m.abilities?.[neededAb] || 0) >= neededLv)) continue;
                const skillSum = Object.values(m.abilities || {}).reduce((s, lv) => s + lv * lv, 0);
                cands.push({ u, isPris: isRareEntry(m) ? 1 : 0, skillSum });
            }
            cands.sort((a, b) => a.isPris - b.isPris || a.skillSum - b.skillSum || a.u - b.u);
            if (cands.length) {
                const u = cands[0].u;
                batchUsed[u]++;
                batchPairs.push({ building, t, u });
            }
        }
        if (batchPairs.length >= 2) {
            const deployed = getDeployed(curPlan);
            const postOverrides = new Map();
            const staffCount = (b, m) => (curPlan.staffing || []).find(([fb, fm]) => fb === b && fm === m)?.[2] || 0;
            const nextDeployed = deployed.slice();
            for (const { building, t, u } of batchPairs) {
                const tKey = `staff:${building}:owned:${t}`;
                const uKey = `staff:${building}:owned:${u}`;
                const curT = postOverrides.has(tKey) ? postOverrides.get(tKey) : staffCount(building, t);
                const curU = postOverrides.has(uKey) ? postOverrides.get(uKey) : staffCount(building, u);
                postOverrides.set(tKey, Math.max(0, curT - 1));
                postOverrides.set(uKey, curU + 1);
                nextDeployed[t] = Math.max(0, (nextDeployed[t] || 0) - 1);
                nextDeployed[u] = batchUsed[u];
            }
            const nextMembers = curMembers.map((m, i) => {
                if (i < ownedLen && batchUsed[i] !== usedOwned[i]) {
                    return {
                        count: batchUsed[i],
                        abilities: { ...(userRoster[i].abilities || {}) },
                        personalities: (userRoster[i].personalities || []).filter(Boolean),
                        family: userRoster[i].family || null,
                    };
                }
                if (templates[i] && nextDeployed[i] !== deployed[i]) {
                    return { ...m, count: nextDeployed[i] };
                }
                return m;
            });
            const retired = new Set();
            for (const { t } of batchPairs) if (nextDeployed[t] === 0) retired.add(t);
            const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };
            const batchNext = fixedProduction(pkg, highs, nextInput, curPlan, curDispatch, retired, nextDeployed, baselineTimes, postOverrides);
            if (batchNext && batchNext.rate_per_second + 1e-9 >= baseRate && assumedWorkingCount(batchNext) <= assumedWorkingCount(curPlan)) {
                const nextWithAssumed = padMembersWithAssumed(nextMembers, batchNext);
                const nextPerm = permanentWorkers(batchNext, nextWithAssumed, RESIDENT_FACILITIES);
                const noNewMobile = batchPairs.every(({ t, u }) =>
                    (batchUsed[u] - (nextPerm[u] || 0)) <= 0 && (nextDeployed[t] - (nextPerm[t] || 0)) <= 0);
                if (noNewMobile && curPlan.crop_peaks?.counts) {
                    const nextCounts = curPlan.crop_peaks.counts.slice();
                    while (nextCounts.length < nextWithAssumed.length) nextCounts.push(0);
                    const nextBaseCounts = curPlan.crop_peaks.baseCounts ? curPlan.crop_peaks.baseCounts.slice() : null;
                    if (nextBaseCounts) while (nextBaseCounts.length < nextWithAssumed.length) nextBaseCounts.push(0);
                    for (const { t, u } of batchPairs) {
                        nextCounts[u] = Math.max(nextCounts[u] || 0, batchUsed[u]);
                        nextCounts[t] = Math.min(nextCounts[t] || 0, nextDeployed[t]);
                        if (nextBaseCounts) {
                            nextBaseCounts[u] = Math.max(nextBaseCounts[u] || 0, batchUsed[u]);
                            nextBaseCounts[t] = Math.min(nextBaseCounts[t] || 0, nextDeployed[t]);
                        }
                    }
                    const peaks = { ...curPlan.crop_peaks, counts: nextCounts, ...(nextBaseCounts ? { baseCounts: nextBaseCounts } : {}) };
                    if (keepsCropPeaks(peaks, effectiveBasePeaks) && totalDeployed(peaks.counts) <= totalDeployed(curPlan.crop_peaks.counts)) {
                        const measured = measuredDispatchWork(batchNext, curDispatch, context.recipes);
                        for (let i = 0; i < ownedLen; i++) usedOwned[i] = batchUsed[i];
                        curMembers = nextMembers;
                        curPlan = {
                            ...batchNext,
                            crop_peaks: peaks,
                            reactive_dispatch: curDispatch,
                            roster_dispatch: curDispatch,
                            layout_walking: measured.walking,
                            delivery_assignments: measured.delivery,
                            hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
                        };
                        if (batchNext._baselineTimes) baselineTimes = batchNext._baselineTimes;
                        changed = true;
                        // Remove swapped posts from permSlots so only remaining posts run one-by-one.
                        for (const { building, t } of batchPairs) {
                            const idx = permSlots.findIndex(s => !s.isResident && s.building === building && s.member === t);
                            if (idx >= 0) permSlots.splice(idx, 1);
                        }
                    }
                }
            }
        }

        for (const { building, member: t, isResident } of permSlots) {
            const tpl = templates[t];
            const envAb = ENVIRONMENT_BUILDING_ABILITY[building];
            const isGen = building === 'Crackle Generator';
            const isRes = isResident || RESIDENT_FACILITIES.has(building);
            const facTrait = FACILITY_BY_NAME.get(building)?.personality || null;

            const candidates = [];
            for (let u = 0; u < ownedLen; u++) {
                if (remainingOwned(u) <= 0) continue;
                const m = userRoster[u];
                if (envAb && !((m.abilities?.[envAb] || 0) >= 1)) continue;
                if (isGen && !((m.abilities?.Lightning || 0) >= (tpl.abilities?.Lightning || 1))) continue;
                if (isRes && (m.family !== tpl.family || !((m.abilities?.Leisure || 0) >= 1))) continue;
                const skillSum = Object.values(m.abilities || {}).reduce((s, lv) => s + lv * lv, 0);
                const hasTrait = facTrait && (m.personalities || []).includes(facTrait) ? 1 : 0;
                const leisLv = m.abilities?.Leisure || 0;
                const isPris = isRareEntry(m) ? 1 : 0;
                candidates.push({ u, isPris, skillSum, hasTrait, leisLv });
            }
            // For climate/generators, prefer lowest-utility owned non-Prismanas first (then idle
            // Prismana copies if needed) so stronger workers remain available for residents/crops/workshops.
            if (envAb || isGen) {
                candidates.sort((a, b) => a.isPris - b.isPris || a.skillSum - b.skillSum || a.u - b.u);
            } else {
                candidates.sort((a, b) => b.hasTrait - a.hasTrait || b.leisLv - a.leisLv || a.isPris - b.isPris || a.skillSum - b.skillSum || a.u - b.u);
            }
            for (const { u } of candidates) {
                if (tryPermanentSwap(t, building, u, isRes)) break;
            }
        }
    };
    runPermanentSwaps();

    // Sync travel_seconds & baseline crop peaks on the exact post-permanent-swap
    // active team before Phase 2B mobile swaps so any Stage-1 vs Stage-2 travel
    // adjustment on unrelated workshop growers is already reflected in `effectiveBasePeaks`.
    {
        const syncDeployed = getDeployed(curPlan);
        const syncCaps = syncDeployed.slice();
        const syncRetired = new Set();
        for (let i = 0; i < syncCaps.length; i++) if (!(syncCaps[i] > 0)) syncRetired.add(i);
        const syncActive = buildActiveMembers(curMembers, syncCaps, curPlan);
        const syncPolicy = preserveDispatchedProduction(buildReactiveDispatch({
            ...context,
            layout: syncLayoutCrew(context.layout, curPlan),
            members: syncActive,
            busy: curPlan.roster_workload,
            permanent: permanentWorkers(curPlan, syncActive, RESIDENT_FACILITIES),
            routes: curPlan.roster_routes,
            previous: curDispatch,
        }), curDispatch);
        if (!dispatchClose(curDispatch, syncPolicy)) {
            const syncInput = { ...input, roster: { ...input.roster, members: curMembers } };
            const synced = fixedProduction(pkg, highs, syncInput, curPlan, syncPolicy, syncRetired, syncCaps, baselineTimes);
            if (synced && synced.rate_per_second + 1e-9 >= baseRate && assumedWorkingCount(synced) <= assumedWorkingCount(curPlan)) {
                const syncMeasured = measuredDispatchWork(synced, syncPolicy, context.recipes);
                const syncCtx = buildContextMembers(curMembers, syncCaps, synced);
                const syncPeaks = selectCropPeakTeam({
                    ...cropPeakInput({
                        ...context,
                        members: syncCtx,
                        busy: synced.roster_workload,
                        permanent: permanentWorkers(synced, syncCtx, RESIDENT_FACILITIES),
                        routes: synced.roster_routes,
                        delivery: syncMeasured.delivery,
                        limit,
                    }),
                    recommend: false,
                });
                if (totalDeployed(syncPeaks.counts) <= totalDeployed(curPlan.crop_peaks.counts)) {
                    curDispatch = syncPolicy;
                    curPlan = {
                        ...synced,
                        crop_peaks: syncPeaks,
                        reactive_dispatch: syncPolicy,
                        roster_dispatch: syncPolicy,
                        layout_walking: syncMeasured.walking,
                        delivery_assignments: syncMeasured.delivery,
                        hauling_busy: syncMeasured.delivery.reduce((s, [, n]) => s + n, 0),
                    };
                    if (synced._baselineTimes) baselineTimes = synced._baselineTimes;
                    effectiveBasePeaks.growerOutsideLoad = Math.max(
                        effectiveBasePeaks.growerOutsideLoad || 0,
                        syncPeaks.growerOutsideLoad || 0,
                    );
                }
            }
        }
    }

    // Phase 2B: Mobile catalog template slots (workshops, gathering, crops, hauling).
    const runMobileSwaps = () => {
        let swappedAny = false;
        for (const t of templateIds) {
            for (let guard = 0; guard < 12; guard++) {
                const deployed = getDeployed(curPlan);
                const { total: perm } = getPermanentMap(curPlan);
                const mobileCount = deployed[t] - (perm[t] || 0);
                if (mobileCount <= 0) break;

                const tpl = templates[t];
                const delivery = new Map(curPlan.delivery_assignments ?? curPlan.hauling_staffing);
                const delivLoad = delivery.get(t) || 0;
                const activeRoutes = (curPlan.roster_routes || []).filter(r => r.member === t && r.job_rate > EPS);
                const fullTimeKeys = mobileCount > 1 ? fullTimeDispatchKeys(curPlan, t) : new Set();
                const reqs = [];
                const mobileReqs = [];
                const activeAbilities = new Set();
                const activeFacs = new Set();
                let isCropWorker = false;
                for (const r of activeRoutes) {
                    activeFacs.add(r.facility);
                    if (r.facility === 'Farmland' || r.facility === 'Woodland') isCropWorker = true;
                    const rKey = `${r.facility}|${r.item}|Production`;
                    const isFull = fullTimeKeys.has(rKey);
                    const rReqs = routeRequirements(r, byRecipe);
                    if (rReqs) {
                        for (const req of rReqs) {
                            reqs.push(req);
                            if (!isFull) mobileReqs.push(req);
                            activeAbilities.add(req[0]);
                        }
                    }
                }
                if (delivLoad > EPS) {
                    reqs.push(['Hauling', 1, null]);
                    mobileReqs.push(['Hauling', 1, null]);
                    activeAbilities.add('Hauling');
                }

                const neededTraits = [...activeFacs].map(f => FACILITY_BY_NAME.get(f)?.personality).filter(Boolean);
                // Any non-workshop mobile role (crops or pure Hauling/Earth support) benefits
                // from versatile pure-crop owned workers (e.g. a 2nd Shrubclaw with Grass 2 +
                // Earth 3 + Hauling 3 over a narrower Bailite with only Earth 3 + Hauling 3).
                const hasMobileWorkshop = activeRoutes.some(r =>
                    r.facility !== 'Farmland' && r.facility !== 'Woodland'
                    && !fullTimeKeys.has(`${r.facility}|${r.item}|Production`));
                const prefersCropVersatility = isCropWorker || (activeAbilities.has('Hauling') && !hasMobileWorkshop);
                const openProcs = activeOpenProcessors(curPlan, byRecipe);
                const tProdKeys = new Set(activeRoutes
                    .filter(r => r.facility !== 'Farmland' && r.facility !== 'Woodland')
                    .map(r => `${r.facility}|${r.item}|Production`));
                // Track plot abilities currently missing a clean (non-workshop, non-open-processor)
                // active grower so multi-crop substitution fills uncovered crop gaps instead of
                // duplicating already-covered abilities.
                const cleanCoveredPlotAbilities = new Set();
                if (prefersCropVersatility) {
                    const nonPlotLoad = new Map();
                    for (const r of curPlan.roster_routes || []) {
                        if (r.job_rate > EPS && r.facility !== 'Farmland' && r.facility !== 'Woodland') {
                            const load = (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
                            nonPlotLoad.set(r.member, (nonPlotLoad.get(r.member) || 0) + load);
                        }
                    }
                    for (let i = 0; i < curMembers.length; i++) {
                        const mobile = (deployed[i] || 0) - (perm[i] || 0);
                        if (i === t || mobile <= 0) continue;
                        const nonPlot = nonPlotLoad.get(i) || 0;
                        const full = Math.min(mobile, Math.floor(nonPlot + 1e-9));
                        const cleanCopies = mobile - full - Number(nonPlot - full > 0.10 + 1e-9);
                        if (cleanCopies <= 0) continue;
                        const cm = curMembers[i];
                        if (!isCleanCropWorker(cm, openProcs)) continue;
                        for (const ab of PLOT_ABILITIES) {
                            if ((cm?.abilities?.[ab] || 0) > 0) cleanCoveredPlotAbilities.add(ab);
                        }
                    }
                }
                // Track highest workshop skill among active mobile workers (including active
                // open ingredient-fed processors like Jukebox Dryer / Dark 3) so we avoid
                // bringing in a lower-level worker that would steal processor batches from
                // a faster specialist (e.g. Dark 3 Stellarys stealing Jukebox Dryer from Dark 4).
                const maxActiveWorkshop = new Map();
                for (let i = 0; i < curMembers.length; i++) {
                    if (i === t || !((deployed[i] || 0) > (perm[i] || 0))) continue;
                    for (const [ab, lv] of Object.entries(curMembers[i]?.abilities || {})) {
                        if (lv > 0 && WORKSHOP_ABILITIES.has(ab)) {
                            maxActiveWorkshop.set(ab, Math.max(maxActiveWorkshop.get(ab) || 0, lv));
                        }
                    }
                }
                const maxActiveProcLevel = new Map();
                for (const p of openProcs.list) {
                    let bestLv = 0;
                    for (const e of curDispatch[p.key] || []) {
                        if (!(e.share > EPS) || e.member === t) continue;
                        bestLv = Math.max(bestLv, curMembers[e.member]?.abilities?.[p.ability] || 0);
                    }
                    maxActiveProcLevel.set(p.key, bestLv);
                }
                const candidates = [];
                const coversList = (m, list) => list.every(([ab, lv, fam]) =>
                    (m.abilities?.[ab] || 0) >= lv && (!fam || m.family === fam));
                for (let u = 0; u < ownedLen; u++) {
                    if (remainingOwned(u) <= 0) continue;
                    const m = userRoster[u];
                    const coversAll = coversList(m, reqs);
                    const coversMobile = fullTimeKeys.size > 0 && mobileReqs.length > 0 && coversList(m, mobileReqs);
                    const coversPartial = !coversAll && !coversMobile && mobileCount > 1
                        && mobileReqs.some(([ab, lv, fam]) => (m.abilities?.[ab] || 0) >= lv && (!fam || m.family === fam));
                    if (!coversAll && !coversMobile && !coversPartial) continue;
                    const coverRank = coversAll ? 2 : coversMobile ? 1 : 0;
                    const staticSteal = Object.entries(m.abilities || {})
                        .filter(([ab, lv]) => lv > 0 && WORKSHOP_ABILITIES.has(ab) && !activeAbilities.has(ab) && (maxActiveWorkshop.get(ab) || 0) > lv)
                        .length;
                    const procSteal = openProcs.list.filter(p => {
                        if (tProdKeys.has(p.key)) return false;
                        const lv = m.abilities?.[p.ability] || 0;
                        return lv > 0 && (!p.family || m.family === p.family)
                            && (maxActiveProcLevel.get(p.key) || 0) > lv;
                    }).length;
                    const workshopSteal = staticSteal + procSteal;
                    const staticDistract = prefersCropVersatility
                        ? Object.entries(m.abilities || {}).filter(([ab, lv]) => lv > 0 && WORKSHOP_ABILITIES.has(ab) && !activeAbilities.has(ab)).length
                        : 0;
                    const procDistract = prefersCropVersatility
                        ? openProcs.list.filter(p => !tProdKeys.has(p.key) && (m.abilities?.[p.ability] || 0) > 0 && (!p.family || m.family === p.family)).length
                        : 0;
                    const workshopDistract = staticDistract + procDistract;
                    const uncoveredCropHits = prefersCropVersatility
                        ? [...PLOT_ABILITIES].filter(ab => !cleanCoveredPlotAbilities.has(ab) && (m.abilities?.[ab] || 0) > 0).length
                        : 0;
                    const cropAbilityCount = prefersCropVersatility
                        ? [...PLOT_ABILITIES].filter(ab => (m.abilities?.[ab] || 0) > 0).length
                        : 0;
                    const cropSkillSum = prefersCropVersatility
                        ? [...PLOT_ABILITIES].reduce((s, ab) => s + (m.abilities?.[ab] || 0), 0) + (m.abilities?.Hauling || 0) * 0.5
                        : 0;
                    const traitScore = neededTraits.filter(tr => (m.personalities || []).includes(tr)).length;
                    const levelScore = [...activeAbilities].reduce((s, ab) => s + (m.abilities?.[ab] || 0), 0);
                    const extraAbilities = Object.entries(m.abilities || {}).filter(([ab, lv]) => lv > 0 && !activeAbilities.has(ab)).length;
                    const exactCatalog = m.catalogId === tpl.catalogId ? 1 : 0;
                    const isPris = isRareEntry(m) ? 1 : 0;
                    candidates.push({ u, coversAll: coversAll ? 1 : 0, coverRank, isPris, workshopSteal, workshopDistract, uncoveredCropHits, cropAbilityCount, cropSkillSum, traitScore, levelScore, extraAbilities, exactCatalog });
                }
                const waterOnlySlot = activeAbilities.size === 1 && activeAbilities.has('Water');
                candidates.sort((a, b) =>
                    a.workshopSteal - b.workshopSteal
                    || a.workshopDistract - b.workshopDistract
                    || b.traitScore - a.traitScore
                    || b.coverRank - a.coverRank
                    || (prefersCropVersatility ? (b.uncoveredCropHits - a.uncoveredCropHits) : 0)
                    || (waterOnlySlot ? (b.levelScore - a.levelScore) : 0)
                    || (prefersCropVersatility ? (b.cropSkillSum - a.cropSkillSum || b.cropAbilityCount - a.cropAbilityCount) : 0)
                    || b.levelScore - a.levelScore
                    || a.isPris - b.isPris
                    || a.extraAbilities - b.extraAbilities
                    || b.exactCatalog - a.exactCatalog
                    || a.u - b.u
                );

                let swapped = false;
                let dedicatedOnT = 0;
                if (fullTimeKeys.size > 0 && mobileCount > 1) {
                    let dedLoad = 0;
                    for (const r of activeRoutes) {
                        if (r.facility === 'Farmland' || r.facility === 'Woodland') continue;
                        if (fullTimeKeys.has(`${r.facility}|${r.item}|Production`)) {
                            dedLoad += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
                        }
                    }
                    dedicatedOnT = Math.min(mobileCount - 1, Math.max(1, Math.ceil(dedLoad - 1e-6)));
                }
                const nonDedMobile = Math.max(0, mobileCount - dedicatedOnT);
                for (const { u, coversAll } of candidates) {
                    const avail = remainingOwned(u);
                    const batchCounts = [];
                    if (dedicatedOnT > 0 && nonDedMobile > 1 && avail >= nonDedMobile) {
                        batchCounts.push(nonDedMobile);
                    } else if (dedicatedOnT === 0 && coversAll && mobileCount > 1 && avail >= mobileCount) {
                        batchCounts.push(mobileCount);
                    }
                    batchCounts.push(1);
                    for (const swapN of batchCounts) {
                        if (tryMobileSwap(t, u, swapN)) {
                            swapped = true;
                            swappedAny = true;
                            break;
                        }
                    }
                    if (swapped) break;
                }
                // If a pure Suggested crop worker (e.g. Grass 3 Irisal) could not be
                // replaced 1-for-1 because the owned substitute is slower or shares
                // Hauling (e.g. Grass 2 + Hauling 3 Shrubclaw), allow using 1-2 extra
                // idle owned copies within the RV limit to eliminate the Suggested slot.
                if (!swapped && isCropWorker && !hasMobileWorkshop) {
                    const curTotal = totalDeployed(curPlan.crop_peaks.counts);
                    const rvHeadroom = Number.isFinite(limit) ? Math.max(0, limit - curTotal) : 2;
                    if (rvHeadroom > 0) {
                        for (const { u, coversAll } of candidates) {
                            if (!coversAll) continue;
                            const avail = remainingOwned(u);
                            const tryPairs = [];
                            if (mobileCount > 1 && avail > mobileCount) {
                                tryPairs.push([mobileCount, Math.min(avail, mobileCount + Math.min(2, rvHeadroom))]);
                            }
                            if (avail >= 2) {
                                tryPairs.push([1, 2]);
                            }
                            if (avail >= 3 && rvHeadroom >= 2 && mobileCount === 1) {
                                tryPairs.push([1, 3]);
                            }
                            for (const [swapN, addN] of tryPairs) {
                                if (tryMobileSwap(t, u, swapN, addN)) {
                                    swapped = true;
                                    swappedAny = true;
                                    break;
                                }
                            }
                            if (swapped) break;
                        }
                    }
                }
                if (!swapped) break;
            }
        }
        return swappedAny;
    };
    runMobileSwaps();

    // Phase 2D: Relieve workshop-distracted crop growers (e.g. Hexxin sharing Artisanship
    // workshops while holding Dark/Grass crops) using clean pure-crop owned Aniimo (already
    // active or idle in Unassigned within the RV limit) so crops never stall on workshop batches.
    // Run atomically across all distracted plot abilities so multi-ability growers (holding both
    // Dark and Grass) can be relieved step-by-step, rolling back only if the combined result fails
    // to improve growerOutsideLoad / crop completion or exceeds the RV limit.
    const MAX_CLEAN_OUTSIDE = 0.10;
    const phase2DSnap = {
        curPlan,
        curMembers,
        curDispatch,
        usedOwned: usedOwned.slice(),
        baselineTimes,
        changed,
    };
    let phase2DApplied = false;
    for (let reliefPass = 0; reliefPass < 4; reliefPass++) {
        const curPeaks = curPlan.crop_peaks;
        const needsRelief = (curPeaks?.growerOutsideLoad || 0) > MAX_CLEAN_OUTSIDE + 1e-6
            || !cropPeaksMet(curPeaks);
        if (!needsRelief) break;

        const deployed = getDeployed(curPlan);
        const { total: perm } = getPermanentMap(curPlan);
        const openProcs = activeOpenProcessors(curPlan, byRecipe);
        // Compute outside (non-plot) workshop load per member.
        const outsideLoad = curMembers.map(() => 0);
        for (const r of curPlan.roster_routes || []) {
            if (!(r.job_rate > EPS) || r.facility === 'Farmland' || r.facility === 'Woodland') continue;
            outsideLoad[r.member] += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
        }
        // Find plot abilities currently held by workshop-distracted members (>10% outside load).
        const distractedAbilities = new Map(); // ability -> max outside load of its grower
        for (const [key, entries] of Object.entries(curDispatch)) {
            const [fac, , role] = key.split('|');
            if ((fac !== 'Farmland' && fac !== 'Woodland') || !PLOT_ABILITIES.has(role)) continue;
            for (const e of entries || []) {
                if (!(e.share > EPS)) continue;
                const mobile = Math.max(1, (deployed[e.member] || 0) - (perm[e.member] || 0));
                const perCopyOutside = (outsideLoad[e.member] || 0) / mobile;
                if (perCopyOutside > MAX_CLEAN_OUTSIDE + 1e-6) {
                    distractedAbilities.set(role, Math.max(distractedAbilities.get(role) || 0, perCopyOutside));
                }
            }
        }
        if (!distractedAbilities.size) break;

        const targetAbilities = [...distractedAbilities.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([ab]) => ab);

        let relievedOne = false;
        const curBaseTotal = totalDeployed(deployed);
        const curPeakTotal = totalDeployed(curPeaks?.counts || deployed);

        for (const ab of targetAbilities) {
            // Candidates: owned Aniimo with 0 static workshop abilities that have `ab`.
            // Prefer clean workers (no active open-processor match) first; only allow
            // an open-processor match when the open processor itself uses `ab` (e.g.
            // Dark on Pickling Jar when relieving a heavily workshop-busy Dark grower
            // like Hexxin on Artisanship + Dark, never pulling Dark into Water relief).
            const abHasOpenProc = openProcs.list.some(p => p.ability === ab);
            const cands = [];
            for (let u = 0; u < ownedLen; u++) {
                const m = userRoster[u];
                const lv = m.abilities?.[ab] || 0;
                if (lv <= 0) continue;
                if (Object.entries(m.abilities || {}).some(([k, v]) => v > 0 && WORKSHOP_ABILITIES.has(k))) continue;
                const procMatch = openProcs.list.filter(p => (m.abilities?.[p.ability] || 0) > 0 && (!p.family || m.family === p.family));
                if (procMatch.length > 0 && (!abHasOpenProc || procMatch.some(p => p.ability !== ab))) continue;
                const procConflict = procMatch.length > 0 ? 1 : 0;
                const activeMobile = Math.max(0, (deployed[u] || 0) - (perm[u] || 0));
                const canActivate = remainingOwned(u) > 0 && (!Number.isFinite(limit) || curBaseTotal < limit);
                if (activeMobile > 0) {
                    cands.push({ u, addCopy: false, procConflict, lv, plotCount: [...PLOT_ABILITIES].filter(a => (m.abilities?.[a] || 0) > 0).length, isPris: isRareEntry(m) ? 1 : 0 });
                } else if (canActivate) {
                    cands.push({ u, addCopy: true, procConflict, lv, plotCount: [...PLOT_ABILITIES].filter(a => (m.abilities?.[a] || 0) > 0).length, isPris: isRareEntry(m) ? 1 : 0 });
                }
            }
            cands.sort((a, b) =>
                a.procConflict - b.procConflict
                || Number(a.addCopy) - Number(b.addCopy)
                || b.lv - a.lv
                || b.plotCount - a.plotCount
                || a.isPris - b.isPris
                || a.u - b.u
            );

            for (const { u, addCopy } of cands) {
                const nextUsedU = addCopy ? usedOwned[u] + 1 : usedOwned[u];
                const nextMembers = curMembers.map((m, i) => i === u
                    ? {
                        count: nextUsedU,
                        abilities: { ...(userRoster[u].abilities || {}) },
                        personalities: (userRoster[u].personalities || []).filter(Boolean),
                        family: userRoster[u].family || null,
                    }
                    : m);
                const capacities = deployed.slice();
                if (addCopy) capacities[u] = nextUsedU;
                const retired = new Set();

                // Clear distracted `ab` crop keys (and hauling keys if newly activated worker
                // can haul, so hauling shares stay realistic).
                const seed = { ...curDispatch };
                const clearHauling = addCopy && (userRoster[u].abilities?.Hauling || 0) > 0;
                let cleared = false;
                for (const key of Object.keys(seed)) {
                    const [fac, , role] = key.split('|');
                    if ((fac === 'Farmland' || fac === 'Woodland') && role === ab) {
                        delete seed[key];
                        cleared = true;
                    } else if (clearHauling && role === 'Hauling') {
                        delete seed[key];
                    }
                }
                if (!cleared) continue;

                const activeMembers = padMembersWithAssumed(nextMembers, curPlan).map((m, i) => {
                    if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
                    if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
                    return m;
                });
                const nextPerm = permanentWorkers(curPlan, activeMembers, RESIDENT_FACILITIES);
                const policy = preserveDispatchedProduction(buildReactiveDispatch({
                    ...context,
                    layout: syncLayoutCrew(context.layout, curPlan),
                    members: activeMembers,
                    busy: curPlan.roster_workload,
                    permanent: nextPerm,
                    routes: curPlan.roster_routes,
                    previous: seed,
                }), curDispatch);
                const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };
                const unlockAnchor = (baseKey, _k, i) => (i === u || (outsideLoad[i] || 0) > MAX_CLEAN_OUTSIDE) && baseKey.startsWith('post:');
                let next = fixedProduction(pkg, highs, nextInput, curPlan, policy, retired, capacities, baselineTimes, null, unlockAnchor);
                if (!next || next.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(next) > assumedWorkingCount(curPlan)) {
                    continue;
                }
                const conv = repriceOpenProcessors(next, policy, {
                    nextInput, nextMembers, retired, capacities, baseline: baselineTimes,
                    unlockAnchor, touchedIds: [u],
                });
                if (!conv) continue;
                next = conv.next;
                const priced = conv.priced;
                const activeNext = conv.activeNext;
                const measured = measuredDispatchWork(next, priced, context.recipes);
                const ctxMembers = buildContextMembers(nextMembers, capacities, next);
                const peaks = selectCropPeakTeam({
                    ...cropPeakInput({
                        ...context,
                        members: ctxMembers,
                        busy: next.roster_workload,
                        permanent: permanentWorkers(next, ctxMembers, RESIDENT_FACILITIES),
                        routes: next.roster_routes,
                        delivery: measured.delivery,
                        limit,
                    }),
                    recommend: false,
                });
                if (Number.isFinite(limit) && totalDeployed(peaks.counts) > Math.max(limit, curPeakTotal + 1)) continue;
                const nextOutLoad = activeNext.map(() => 0);
                for (const r of next.roster_routes || []) {
                    if (!(r.job_rate > EPS) || r.facility === 'Farmland' || r.facility === 'Woodland') continue;
                    nextOutLoad[r.member] += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
                }
                const nextPermMap = permanentWorkers(next, activeNext, RESIDENT_FACILITIES);
                const abStillDistracted = Object.entries(priced).some(([k, entries]) => {
                    const [fac, , role] = k.split('|');
                    if ((fac !== 'Farmland' && fac !== 'Woodland') || role !== ab) return false;
                    return (entries || []).some(e => {
                        if (!(e.share > EPS)) return false;
                        const mob = Math.max(1, (capacities[e.member] || 0) - (nextPermMap[e.member] || 0));
                        return (nextOutLoad[e.member] || 0) / mob > MAX_CLEAN_OUTSIDE + 1e-6;
                    });
                });
                const oldOut = curPeaks?.growerOutsideLoad || 0;
                const newOut = peaks.growerOutsideLoad || 0;
                const oldComp = curPeaks?.completion ?? Infinity;
                const newComp = peaks.completion ?? Infinity;
                if (abStillDistracted && !(newOut < oldOut - 0.02) && !(newComp < oldComp - 0.25)) continue;

                usedOwned[u] = nextUsedU;
                curMembers = nextMembers;
                curDispatch = priced;
                curPlan = {
                    ...next,
                    crop_peaks: peaks,
                    reactive_dispatch: priced,
                    roster_dispatch: priced,
                    layout_walking: measured.walking,
                    delivery_assignments: measured.delivery,
                    hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
                };
                baselineTimes = next._baselineTimes || buildBaselineTimes(pkg, nextInput, curDispatch, curPlan);
                changed = true;
                phase2DApplied = true;
                relievedOne = true;
                break;
            }
            if (relievedOne) break;
        }
        if (!relievedOne) break;
    }
    if (phase2DApplied) {
        const snapPeaks = phase2DSnap.curPlan.crop_peaks;
        const finPeaks = curPlan.crop_peaks;
        const snapOut = snapPeaks?.growerOutsideLoad || 0;
        const finOut = finPeaks?.growerOutsideLoad || 0;
        const snapComp = snapPeaks?.completion ?? Infinity;
        const finComp = finPeaks?.completion ?? Infinity;
        const snapP95 = snapPeaks?.p95 ?? Infinity;
        const finP95 = finPeaks?.p95 ?? Infinity;
        const withinLimit = !Number.isFinite(limit) || totalDeployed(finPeaks?.counts || getDeployed(curPlan)) <= limit;
        const improved = withinLimit && (
            (finOut < snapOut - 0.02 && (cropPeaksMet(finPeaks) || finComp <= snapComp + 0.5))
            || (finComp < snapComp - 0.25 && finOut <= snapOut + 1e-6)
            || (finP95 < snapP95 - 0.5 && finComp <= snapComp + 0.5 && finOut <= snapOut + 1e-6)
        );
        if (!improved) {
            curPlan = phase2DSnap.curPlan;
            curMembers = phase2DSnap.curMembers;
            curDispatch = phase2DSnap.curDispatch;
            for (let i = 0; i < usedOwned.length; i++) usedOwned[i] = phase2DSnap.usedOwned[i];
            baselineTimes = phase2DSnap.baselineTimes;
            changed = phase2DSnap.changed;
        } else {
            // Refresh effectiveBasePeaks when Phase 2D improved crop peaks so mobile swaps
            // can replace remaining Suggested crop templates using the new headroom.
            if (curPlan.crop_peaks) {
                Object.assign(effectiveBasePeaks, curPlan.crop_peaks);
            }
            // Re-run mobile swaps now that crop peak panic copies have cleared (e.g. Shrubclaw
            // can now replace Bailite's mobile copy without exceeding peak count).
            runMobileSwaps();
        }
    }

    // Reconcile open-processor shares on the current deployed team before Phase 2E
    // so newly freed growers picking up open workshops (e.g. Dark >= 3 on Jukebox Dryer)
    // are visible to Phase 2E before deciding whether crop support is needed.
    const reconcileOpenBeforeBoost = () => {
        const dep = getDeployed(curPlan);
        const recMembers = curMembers.map((m, i) => ({
            count: i < ownedLen ? usedOwned[i] : (dep[i] || 0),
            abilities: m.abilities,
            personalities: (m.personalities || []).filter(Boolean),
            family: m.family || null,
        }));
        const recCaps = Array.from({ length: Math.max(curMembers.length, dep.length) }, (_, i) =>
            i < ownedLen ? usedOwned[i] : (dep[i] || 0));
        const recRetired = new Set();
        for (let i = 0; i < recCaps.length; i++) if (!(recCaps[i] > 0)) recRetired.add(i);
        const recInput = { ...input, roster: { ...input.roster, members: recMembers } };
        const recMembersFor = p => padMembersWithAssumed(recMembers.map((m, i) => (
            i < ownedLen ? { ...m, assumed: false } : (templates[i] ? { ...templates[i], count: recCaps[i] || 0, assumed: true, catalogTemplate: true } : m)
        )), p);
        const conv = repriceOpenProcessors(curPlan, curDispatch, {
            nextInput: recInput,
            nextMembers: recMembers,
            retired: recRetired,
            capacities: recCaps,
            baseline: curPlan._baselineTimes || baselineTimes,
            basePolicy: curDispatch,
            membersOverride: recMembersFor,
            allowShareFallback: true,
        });
        if (!conv || conv.next === curPlan) return false;
        const measured = measuredDispatchWork(conv.next, conv.priced, context.recipes);
        const ctxM = recMembersFor(conv.next);
        const peaks = selectCropPeakTeam(cropPeakInput({
            ...context,
            members: ctxM,
            busy: conv.next.roster_workload,
            permanent: permanentWorkers(conv.next, ctxM, RESIDENT_FACILITIES),
            routes: conv.next.roster_routes,
            delivery: measured.delivery,
            limit,
        }));
        curDispatch = conv.priced;
        curPlan = {
            ...conv.next,
            crop_peaks: peaks,
            reactive_dispatch: conv.priced,
            roster_dispatch: conv.priced,
            layout_walking: measured.walking,
            delivery_assignments: measured.delivery,
            hauling_busy: measured.delivery.reduce((s, [, n]) => s + n, 0),
        };
        if (conv.next._baselineTimes) baselineTimes = conv.next._baselineTimes;
        changed = true;
        return true;
    };
    reconcileOpenBeforeBoost();

    // Phase 2E: If crop regrowth is still above target (mean >= 21 s or p95 >= 35 s) and RV slots
    // remain, pull in idle clean pure-crop owned Aniimo from Unassigned (0 workshop abilities)
    // to share critical plot stages (Dark/Grass/Earth) or offload Watering until target is met.
    const runCropPeakBoost = () => {
    let phase2EApplied = false;
    for (let boostPass = 0; boostPass < 4; boostPass++) {
        const curPeaks = curPlan.crop_peaks;
        if (!Number.isFinite(curPeaks?.completion) || cropPeaksMet(curPeaks)) break;
        const deployed = getDeployed(curPlan);
        const curPeakTotal = totalDeployed(curPeaks.counts || deployed);
        if (Number.isFinite(limit) && curPeakTotal >= limit) break;

        const { total: perm } = getPermanentMap(curPlan);
        const openProcs = activeOpenProcessors(curPlan, byRecipe);
        const curDeliv = new Map(curPlan.delivery_assignments ?? curPlan.hauling_staffing);
        const activePlotAbilities = new Set();
        const activePlotMembers = new Set();
        for (const r of curPlan.roster_routes || []) {
            if (!(r.job_rate > EPS) || (r.facility !== 'Farmland' && r.facility !== 'Woodland')) continue;
            activePlotMembers.add(r.member);
            const reqs = routeRequirements(r, byRecipe) || [];
            for (const [ab] of reqs) if (PLOT_ABILITIES.has(ab)) activePlotAbilities.add(ab);
        }
        if (!activePlotAbilities.size) break;
        const growerHasHauling = [...activePlotMembers].some(id => (curDeliv.get(id) || 0) > 0.05);

        // Track current non-plot workshop load per member so we share only with clean growers.
        const outsideLoad = curMembers.map(() => 0);
        for (const r of curPlan.roster_routes || []) {
            if (!(r.job_rate > EPS) || r.facility === 'Farmland' || r.facility === 'Woodland') continue;
            outsideLoad[r.member] += (r.jobs || []).reduce((s, [, w]) => s + w, 0) + (r.walking || 0);
        }

        const CRIT_PLOT_ABILITIES = ['Dark', 'Grass', 'Earth'];
        const bottleneckMembers = new Set((curPeaks.additions || []).map(a => a.member));
        const bottleneckAbilities = new Set();
        for (const [key, entries] of Object.entries(curDispatch)) {
            const [fac, , role] = key.split('|');
            if ((fac !== 'Farmland' && fac !== 'Woodland') || !CRIT_PLOT_ABILITIES.includes(role)) continue;
            if ((entries || []).some(e => e.share > EPS && bottleneckMembers.has(e.member))) {
                bottleneckAbilities.add(role);
            }
        }
        if (!bottleneckAbilities.size) {
            for (const [key, entries] of Object.entries(curDispatch)) {
                const [fac, , role] = key.split('|');
                if ((fac !== 'Farmland' && fac !== 'Woodland') || !CRIT_PLOT_ABILITIES.includes(role)) continue;
                if ((entries || []).some(e => {
                    if (!(e.share > EPS)) return false;
                    const mobile = Math.max(1, (deployed[e.member] || 0) - (perm[e.member] || 0));
                    return (outsideLoad[e.member] || 0) / mobile > MAX_CLEAN_OUTSIDE + 1e-6;
                })) {
                    bottleneckAbilities.add(role);
                }
            }
        }

        const cands = [];
        for (let u = 0; u < ownedLen; u++) {
            const m = userRoster[u];
            const hasWs = Object.entries(m.abilities || {}).some(([k, v]) => v > 0 && WORKSHOP_ABILITIES.has(k));
            if (!hasWs) {
                if (remainingOwned(u) <= 0) continue;
                const matchingPlotAbs = [...activePlotAbilities].filter(ab => (m.abilities?.[ab] || 0) > 0);
                const haulLv = m.abilities?.Hauling || 0;
                if (!matchingPlotAbs.length && !(growerHasHauling && haulLv > 0)) continue;
                const critCount = matchingPlotAbs.filter(ab => ab !== 'Water').length;
                const skillSum = matchingPlotAbs.reduce((s, ab) => s + (m.abilities?.[ab] || 0), 0) + (growerHasHauling ? haulLv : 0);
                const procConflict = matchesOpenProcessor(m, openProcs) ? 1 : 0;
                cands.push({
                    u,
                    matchingPlotAbs,
                    critCount,
                    plotCount: matchingPlotAbs.length,
                    haulLv,
                    skillSum,
                    procConflict,
                    tier: procConflict,
                    addCopy: true,
                    onlyBottleneck: false,
                    helpsBottleneck: matchingPlotAbs.some(ab => bottleneckAbilities.has(ab)),
                    bottleneckSkill: 0,
                    isPris: isRareEntry(m) ? 1 : 0,
                });
            } else if (bottleneckAbilities.size > 0) {
                const matchingBottleneckAbs = [...bottleneckAbilities].filter(ab => (m.abilities?.[ab] || 0) > 0);
                if (!matchingBottleneckAbs.length) continue;
                const bottleneckSkill = matchingBottleneckAbs.reduce((s, ab) => s + (m.abilities?.[ab] || 0), 0);
                const matchingPlotAbs = [...activePlotAbilities].filter(ab => (m.abilities?.[ab] || 0) > 0);
                const critCount = matchingPlotAbs.filter(ab => ab !== 'Water').length;
                const haulLv = m.abilities?.Hauling || 0;
                const skillSum = matchingPlotAbs.reduce((s, ab) => s + (m.abilities?.[ab] || 0), 0);
                const procConflict = matchesOpenProcessor(m, openProcs) ? 1 : 0;
                const canShareActive = usedOwned[u] > (perm[u] || 0) && Object.entries(curDispatch).some(([key, entries]) => {
                    const [fac, , role] = key.split('|');
                    return (fac === 'Farmland' || fac === 'Woodland')
                        && bottleneckAbilities.has(role)
                        && (m.abilities?.[role] || 0) > 0
                        && !(entries || []).some(e => e.member === u && e.share > EPS);
                });
                const pushWorkshopCand = addCopy => cands.push({
                    u,
                    matchingPlotAbs,
                    critCount,
                    plotCount: matchingPlotAbs.length,
                    haulLv,
                    skillSum,
                    procConflict,
                    tier: 2,
                    addCopy,
                    onlyBottleneck: true,
                    helpsBottleneck: true,
                    bottleneckSkill,
                    isPris: isRareEntry(m) ? 1 : 0,
                });
                if (canShareActive) pushWorkshopCand(false);
                if (remainingOwned(u) > 0) pushWorkshopCand(true);
            }
        }
        if (!cands.length) break;
        cands.sort((a, b) =>
            a.tier - b.tier
            || (a.tier === 2 ? (Number(a.addCopy) - Number(b.addCopy) || b.bottleneckSkill - a.bottleneckSkill) : 0)
            || b.critCount - a.critCount
            || b.plotCount - a.plotCount
            || b.haulLv - a.haulLv
            || b.skillSum - a.skillSum
            || a.isPris - b.isPris
            || a.u - b.u
        );

        let best = null;
        for (const cand of cands) {
            if (best && cropPeaksMet(best.peaks) && cand.tier > best.cand.tier) break;
            const { u } = cand;
            const nextUsedU = cand.addCopy ? usedOwned[u] + 1 : usedOwned[u];
            const nextMembers = cand.addCopy
                ? curMembers.map((m, i) => i === u
                    ? {
                        count: nextUsedU,
                        abilities: { ...(userRoster[u].abilities || {}) },
                        personalities: (userRoster[u].personalities || []).filter(Boolean),
                        family: userRoster[u].family || null,
                    }
                    : m)
                : curMembers;
            const capacities = deployed.slice();
            if (cand.addCopy) capacities[u] = Math.max(capacities[u] || 0, nextUsedU);
            const retired = new Set();

            const seed = { ...curDispatch };
            const uAbs = userRoster[u].abilities || {};
            const isNewSpecies = usedOwned[u] === 0;
            const hasCritPlot = ['Dark', 'Grass', 'Earth'].some(ab => (uAbs[ab] || 0) > 0);
            for (const [key, entries] of Object.entries(curDispatch)) {
                const [fac, , role] = key.split('|');
                if ((fac === 'Farmland' || fac === 'Woodland') && (uAbs[role] || 0) > 0) {
                    if (cand.onlyBottleneck && !bottleneckAbilities.has(role)) continue;
                    const needsCropSeed = cand.onlyBottleneck
                        ? !(entries || []).some(e => e.member === u && e.share > EPS)
                        : (isNewSpecies || !(entries || []).some(e => e.member === u && e.share > EPS));
                    if (needsCropSeed) {
                        if (role === 'Water') {
                            if (!hasCritPlot) {
                                // Pure Water helper (e.g. Sherro): take Water off critical growers.
                                seed[key] = [{ member: u, share: 1, travel_seconds: 0 }];
                            } else {
                                // Multi-crop helper with Water (e.g. Glameep): share Water evenly with clean peers.
                                const peers = (entries || []).filter(e => e.share > EPS && (outsideLoad[e.member] || 0) <= MAX_CLEAN_OUTSIDE + 1e-6);
                                const ids = [...new Set([...peers.map(e => e.member), u])];
                                const weights = ids.map(id => 1 + 0.5 * ((id === u ? uAbs[role] : curMembers[id]?.abilities?.[role]) || 1));
                                const sum = weights.reduce((s, w) => s + w, 0);
                                seed[key] = ids.map((id, idx) => ({ member: id, share: weights[idx] / sum, travel_seconds: 0 }));
                            }
                        } else {
                            // Critical stage (Dark / Grass / Earth): include u alongside clean peers
                            // so both participate in crop-peak harvest queues in parallel. When u also
                            // matches an active open processor and no clean peer exists (e.g. owned
                            // Stellarys (Rainfall Form) on Dark alongside workshop-busy Ignitis), share
                            // the stage with existing peers rather than putting 100% on one distracted worker.
                            const cleanPeers = cand.onlyBottleneck
                                ? []
                                : (entries || []).filter(e => e.share > EPS && (outsideLoad[e.member] || 0) <= MAX_CLEAN_OUTSIDE + 1e-6);
                            const peers = cleanPeers.length || (!cand.procConflict && !cand.onlyBottleneck)
                                ? cleanPeers
                                : (entries || []).filter(e => e.share > EPS);
                            const ids = [...new Set([...peers.map(e => e.member), u])];
                            const weights = ids.map(id => 1 + 0.5 * ((id === u ? uAbs[role] : curMembers[id]?.abilities?.[role]) || 1));
                            const sum = weights.reduce((s, w) => s + w, 0);
                            seed[key] = ids.map((id, idx) => ({ member: id, share: weights[idx] / sum, travel_seconds: 0 }));
                        }
                    }
                } else if (role === 'Hauling' && cand.addCopy && (uAbs.Hauling || 0) > 0) {
                    delete seed[key];
                }
            }

            const activeMembers = padMembersWithAssumed(nextMembers, curPlan).map((m, i) => {
                if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
                if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
                return m;
            });
            const nextPerm = permanentWorkers(curPlan, activeMembers, RESIDENT_FACILITIES);
            const policy = preserveDispatchedProduction(buildReactiveDispatch({
                ...context,
                layout: syncLayoutCrew(context.layout, curPlan),
                members: activeMembers,
                busy: curPlan.roster_workload,
                permanent: nextPerm,
                routes: curPlan.roster_routes,
                previous: seed,
            }), curDispatch);
            const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };
            const unlockAnchor = (baseKey, _k, i) => i === u && baseKey.startsWith('post:');
            let next = fixedProduction(pkg, highs, nextInput, curPlan, policy, retired, capacities, baselineTimes, null, unlockAnchor);
            if (!next || next.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(next) > assumedWorkingCount(curPlan)) {
                continue;
            }
            const conv = repriceOpenProcessors(next, policy, {
                nextInput, nextMembers, retired, capacities, baseline: baselineTimes,
                unlockAnchor, touchedIds: [u],
                allowShareFallback: !cand.addCopy,
            });
            if (!conv) continue;
            next = conv.next;
            const priced = conv.priced;
            const measured = measuredDispatchWork(next, priced, context.recipes);
            const ctxMembers = buildContextMembers(nextMembers, capacities, next);
            const peaks = selectCropPeakTeam({
                ...cropPeakInput({
                    ...context,
                    members: ctxMembers,
                    busy: next.roster_workload,
                    permanent: permanentWorkers(next, ctxMembers, RESIDENT_FACILITIES),
                    routes: next.roster_routes,
                    delivery: measured.delivery,
                    limit,
                }),
                recommend: Boolean(curPeaks.additions?.length),
            });
            if (Number.isFinite(limit) && totalDeployed(peaks.counts) > limit) continue;
            const gainedPlotWork = Object.entries(priced).some(([key, entries]) => {
                const [fac, , role] = key.split('|');
                if ((fac !== 'Farmland' && fac !== 'Woodland') || role === 'Hauling') return false;
                const hadBefore = (curDispatch[key] || []).some(e => e.member === u && e.share > EPS);
                return !hadBefore && (entries || []).some(e => e.member === u && e.share > EPS);
            });
            const actualUsedU = Math.min(nextUsedU, Math.max(cand.addCopy ? usedOwned[u] : 0, peaks.counts[u] || 0));
            if (cand.addCopy && actualUsedU < nextUsedU && !gainedPlotWork) continue;
            if (!cand.addCopy && !gainedPlotWork) continue;
            const eliminatesSuggested = (peaks.additions?.length || 0) < (curPeaks.additions?.length || 0);
            if (cand.tier < 2 && bottleneckAbilities.size > 0 && !cand.helpsBottleneck
                && !cropPeaksMet(peaks) && !eliminatesSuggested) continue;
            const majorZeroSlotWin = !cand.addCopy && (
                peaks.completion < curPeaks.completion - 1.0
                || (Number.isFinite(peaks.p95) && Number.isFinite(curPeaks.p95) && peaks.p95 < curPeaks.p95 - 5.0)
            );
            if (cand.tier === 2 && !cropPeaksMet(peaks) && !eliminatesSuggested && !majorZeroSlotWin) continue;
            if (!cropPeaksMet(peaks) && !eliminatesSuggested && !majorZeroSlotWin
                && (peaks.growerOutsideLoad || 0) > (curPeaks.growerOutsideLoad || 0) + 0.01) continue;
            const meanAlreadyMet = curPeaks.completion < curPeaks.targetSeconds;
            const meanImproved = peaks.completion < curPeaks.completion - 0.15;
            const p95Improved = meanAlreadyMet && Number.isFinite(peaks.p95) && Number.isFinite(curPeaks.p95)
                && peaks.completion < curPeaks.targetSeconds
                && (peaks.p95 < curPeaks.p95 - 0.5 || cropPeaksMet(peaks));
            if (!meanImproved && !p95Improved) continue;

            const better = !best || (() => {
                const cMet = cropPeaksMet(peaks);
                const bMet = cropPeaksMet(best.peaks);
                if (cMet !== bMet) return cMet;
                if (meanAlreadyMet) {
                    if (Number.isFinite(peaks.p95) && Number.isFinite(best.peaks.p95)
                        && Math.abs(peaks.p95 - best.peaks.p95) > 0.25) {
                        return peaks.p95 < best.peaks.p95;
                    }
                }
                return peaks.completion < best.peaks.completion - 0.15
                    || (Math.abs(peaks.completion - best.peaks.completion) <= 0.15 && (
                        cand.procConflict < best.cand.procConflict
                        || (cand.procConflict === best.cand.procConflict && (
                            cand.plotCount > best.cand.plotCount
                            || (cand.plotCount === best.cand.plotCount && cand.skillSum > best.cand.skillSum)
                        ))
                    ));
            })();
            if (better) {
                const committedMembers = (!cand.addCopy || actualUsedU === nextUsedU)
                    ? nextMembers
                    : nextMembers.map((m, i) => i === u ? { ...m, count: actualUsedU } : m);
                best = { cand, u, nextUsedU: cand.addCopy ? actualUsedU : usedOwned[u], nextMembers: committedMembers, nextInput, next, priced, measured, peaks };
            }
        }
        if (!best) break;
        usedOwned[best.u] = best.nextUsedU;
        curMembers = best.nextMembers;
        curDispatch = best.priced;
        curPlan = {
            ...best.next,
            crop_peaks: best.peaks,
            reactive_dispatch: best.priced,
            roster_dispatch: best.priced,
            layout_walking: best.measured.walking,
            delivery_assignments: best.measured.delivery,
            hauling_busy: best.measured.delivery.reduce((s, [, n]) => s + n, 0),
        };
        if (best.next._baselineTimes) baselineTimes = best.next._baselineTimes;
        const postDep = getDeployed(curPlan);
        for (let i = 0; i < ownedLen; i++) {
            const nextCnt = Math.min(usedOwned[i], postDep[i] || 0);
            if (nextCnt < usedOwned[i]) {
                usedOwned[i] = nextCnt;
                curMembers[i] = { ...curMembers[i], count: nextCnt };
            }
        }
        changed = true;
        phase2EApplied = true;
    }
    if (phase2EApplied) {
        if (curPlan.crop_peaks) Object.assign(effectiveBasePeaks, curPlan.crop_peaks);
        runMobileSwaps();
    }
    return phase2EApplied;
    };
    runCropPeakBoost();

    // Relieve Watering workers above 80% utilization by sharing Watering with an idle
    // owned Water worker when RV slots allow.
    const runWateringRelief = () => {
        for (let pass = 0; pass < 2; pass++) {
            const deployed = getDeployed(curPlan);
            const curTotal = totalDeployed(curPlan.crop_peaks?.counts || deployed);
            if (Number.isFinite(limit) && curTotal >= limit) break;

            const { total: perm } = getPermanentMap(curPlan);
            const openProcs = activeOpenProcessors(curPlan, byRecipe);
            const curDeliv = new Map(curPlan.delivery_assignments ?? curPlan.hauling_staffing);
            const waterKeys = [];
            const activeWaterMembers = new Set();
            for (const [key, entries] of Object.entries(curDispatch)) {
                const [fac, , role] = key.split('|');
                if ((fac !== 'Farmland' && fac !== 'Woodland') || role !== 'Water') continue;
                waterKeys.push(key);
                for (const e of entries || []) if (e.share > EPS) activeWaterMembers.add(e.member);
            }
            if (!waterKeys.length || !activeWaterMembers.size) break;

            const waterLoadOf = (planObj, delivMap, id) => {
                const dep = getDeployed(planObj);
                const { total: pMap } = getPermanentMap(planObj);
                const mobile = Math.max(1, (dep[id] || 0) - (pMap[id] || 0));
                return Math.max(0, (planObj.roster_workload?.[id] || 0) + (delivMap.get(id) || 0) - (pMap[id] || 0)) / mobile;
            };
            const overloaded = new Set();
            let prevMaxWaterLoad = 0;
            for (const id of activeWaterMembers) {
                const ld = waterLoadOf(curPlan, curDeliv, id);
                prevMaxWaterLoad = Math.max(prevMaxWaterLoad, ld);
                if (ld > 0.80 + 1e-6) overloaded.add(id);
            }
            if (!overloaded.size) break;

            const cands = [];
            for (let u = 0; u < ownedLen; u++) {
                if (remainingOwned(u) <= 0) continue;
                const m = userRoster[u];
                if (!((m.abilities?.Water || 0) > 0)) continue;
                if (Object.entries(m.abilities || {}).some(([k, v]) => v > 0 && WORKSHOP_ABILITIES.has(k))) continue;
                cands.push({
                    u,
                    procConflict: matchesOpenProcessor(m, openProcs) ? 1 : 0,
                    waterLv: m.abilities?.Water || 0,
                    isPris: isRareEntry(m) ? 1 : 0,
                });
            }
            if (!cands.length) break;
            cands.sort((a, b) =>
                a.procConflict - b.procConflict
                || b.waterLv - a.waterLv
                || a.isPris - b.isPris
                || a.u - b.u
            );

            let best = null;
            for (const cand of cands) {
                const u = cand.u;
                const nextUsedU = usedOwned[u] + 1;
                const nextMembers = curMembers.map((m, i) => i === u
                    ? {
                        count: nextUsedU,
                        abilities: { ...(userRoster[u].abilities || {}) },
                        personalities: (userRoster[u].personalities || []).filter(Boolean),
                        family: userRoster[u].family || null,
                    }
                    : m);
                const capacities = deployed.slice();
                capacities[u] = Math.max(capacities[u] || 0, nextUsedU);
                const retired = new Set();
                const seed = { ...curDispatch };
                for (const key of waterKeys) {
                    const peers = (curDispatch[key] || []).filter(e => e.share > EPS && !overloaded.has(e.member));
                    const ids = [...new Set([...peers.map(e => e.member), u])];
                    const weights = ids.map(id => 1 + 0.5 * ((id === u ? userRoster[u].abilities?.Water : curMembers[id]?.abilities?.Water) || 1));
                    const sum = weights.reduce((s, w) => s + w, 0);
                    seed[key] = ids.map((id, idx) => ({ member: id, share: weights[idx] / sum, travel_seconds: 0 }));
                }
                const activeMembers = padMembersWithAssumed(nextMembers, curPlan).map((m, i) => {
                    if (i < ownedLen) return m.count > 0 ? m : { ...m, count: 0 };
                    if (templates[i]) return (capacities[i] || 0) > 0 ? { ...m, count: capacities[i], assumed: true, catalogTemplate: true } : { ...m, count: 0, assumed: false };
                    return m;
                });
                const nextPerm = permanentWorkers(curPlan, activeMembers, RESIDENT_FACILITIES);
                const policy = preserveDispatchedProduction(buildReactiveDispatch({
                    ...context,
                    layout: syncLayoutCrew(context.layout, curPlan),
                    members: activeMembers,
                    busy: curPlan.roster_workload,
                    permanent: nextPerm,
                    routes: curPlan.roster_routes,
                    previous: seed,
                }), curDispatch);
                const nextInput = { ...input, roster: { ...input.roster, members: nextMembers } };
                const unlockAnchor = (baseKey, _k, i) => i === u && baseKey.startsWith('post:');
                let next = fixedProduction(pkg, highs, nextInput, curPlan, policy, retired, capacities, baselineTimes, null, unlockAnchor);
                if (!next || next.rate_per_second + 1e-9 < baseRate || assumedWorkingCount(next) > assumedWorkingCount(curPlan)) continue;
                const conv = repriceOpenProcessors(next, policy, {
                    nextInput, nextMembers, retired, capacities, baseline: baselineTimes,
                    unlockAnchor, touchedIds: [u], allowShareFallback: false,
                });
                if (!conv) continue;
                next = conv.next;
                const priced = conv.priced;
                const measured = measuredDispatchWork(next, priced, context.recipes);
                const ctxMembers = buildContextMembers(nextMembers, capacities, next);
                const peaks = selectCropPeakTeam(cropPeakInput({
                    ...context,
                    members: ctxMembers,
                    busy: next.roster_workload,
                    permanent: permanentWorkers(next, ctxMembers, RESIDENT_FACILITIES),
                    routes: next.roster_routes,
                    delivery: measured.delivery,
                    limit,
                }));
                if (Number.isFinite(limit) && totalDeployed(peaks.counts) > limit) continue;
                if (!keepsCropPeaks(peaks, effectiveBasePeaks)) continue;

                const nextDeliv = new Map(measured.delivery);
                let newMaxWaterLoad = 0;
                for (const key of waterKeys) {
                    for (const e of priced[key] || []) {
                        if (e.share > EPS) newMaxWaterLoad = Math.max(newMaxWaterLoad, waterLoadOf(next, nextDeliv, e.member));
                    }
                }
                if (newMaxWaterLoad >= prevMaxWaterLoad - 0.05) continue;
                if (!best || newMaxWaterLoad < best.newMaxWaterLoad - 1e-4) {
                    best = { u, nextUsedU, nextMembers, next, priced, measured, peaks, newMaxWaterLoad };
                }
            }
            if (!best) break;
            usedOwned[best.u] = best.nextUsedU;
            curMembers = best.nextMembers;
            curDispatch = best.priced;
            curPlan = {
                ...best.next,
                crop_peaks: best.peaks,
                reactive_dispatch: best.priced,
                roster_dispatch: best.priced,
                layout_walking: best.measured.walking,
                delivery_assignments: best.measured.delivery,
                hauling_busy: best.measured.delivery.reduce((s, [, n]) => s + n, 0),
            };
            if (best.next._baselineTimes) baselineTimes = best.next._baselineTimes;
            if (curPlan.crop_peaks) Object.assign(effectiveBasePeaks, curPlan.crop_peaks);
            changed = true;
            if (best.newMaxWaterLoad <= 0.80 + 1e-6) break;
        }
    };
    runWateringRelief();

    // Phase 2C: Try compacting once more if substituted multi-skill owned workers
    // can now absorb another redundant slot without degrading income or crops.
    const finalDeployed = getDeployed(curPlan);
    const activeMembersForCompact = padMembersWithAssumed(curMembers.map((m, i) => {
        if (i < ownedLen) return { ...m, count: usedOwned[i], assumed: false };
        if (templates[i]) return { ...templates[i], count: finalDeployed[i] || 0, assumed: true, catalogTemplate: true };
        return { ...m, count: finalDeployed[i] || 0 };
    }), curPlan);
    const compactInput = {
        ...input,
        roster: {
            ...input.roster,
            members: curMembers.map((m, i) => ({
                count: i < ownedLen ? usedOwned[i] : (finalDeployed[i] || 0),
                abilities: m.abilities,
                personalities: (m.personalities || []).filter(Boolean),
                family: m.family || null,
            })),
        },
    };
    const compactContext = {
        ...context,
        layout: syncLayoutCrew(context.layout, curPlan),
        members: activeMembersForCompact,
        busy: curPlan.roster_workload,
        permanent: permanentWorkers(curPlan, activeMembersForCompact, RESIDENT_FACILITIES),
        routes: curPlan.roster_routes || [],
    };
    const compacted = compactMeasuredTeam(pkg, highs, {
        plan: curPlan,
        context: compactContext,
        input: compactInput,
        limit,
        recommend: false,
        skipReprice: Number.isFinite(plan.upper_bound) && plan.upper_bound >= curPlan.rate_per_second - 1e-7,
    });
    if (compacted) {
        curPlan = compacted;
        curDispatch = compacted.roster_dispatch;
        if (compacted._baselineTimes) baselineTimes = compacted._baselineTimes;
        const postCompactDeployed = getDeployed(curPlan);
        let freedOwned = false;
        for (let i = 0; i < ownedLen; i++) {
            const nextCount = Math.min(usedOwned[i], postCompactDeployed[i] || 0);
            if (nextCount < usedOwned[i]) freedOwned = true;
            usedOwned[i] = nextCount;
        }
        curMembers = curMembers.map((m, i) => ({
            ...m,
            count: i < ownedLen ? usedOwned[i] : (postCompactDeployed[i] || 0),
        }));
        changed = true;
        if (freedOwned) runPermanentSwaps();
    }

    // Trim unneeded personalities from any remaining active catalog templates.
    const postTrimDeployed = getDeployed(curPlan);
    const trimInput = {
        ...input,
        roster: {
            ...input.roster,
            members: curMembers.map((m, i) => ({
                count: i < ownedLen ? usedOwned[i] : (postTrimDeployed[i] || 0),
                abilities: m.abilities,
                personalities: (m.personalities || []).filter(Boolean),
                family: m.family || null,
            })),
        },
    };
    const trimBaselineTimes = curPlan._baselineTimes || baselineTimes;
    const trimOut = { plan: curPlan, changed: false, baselineTimes: trimBaselineTimes };
    const trimmedTemplates = trimSuggestedTraits(pkg, highs, {
        input: trimInput,
        plan: curPlan,
        templates,
        activeOwnedCounts: usedOwned,
        baselineTimes: trimBaselineTimes,
        checkPlan: (nextPlan, testMembers, testDispatch) => {
            const measured = measuredDispatchWork(nextPlan, testDispatch, context.recipes);
            const padded = padMembersWithAssumed(testMembers.map((m, i) => (
                i < ownedLen ? { ...m, assumed: false } : (templates[i] ? { ...templates[i], ...m, assumed: true, catalogTemplate: true } : m)
            )), nextPlan);
            const perm = permanentWorkers(nextPlan, padded, RESIDENT_FACILITIES);
            const nextPeaks = selectCropPeakTeam({
                ...cropPeakInput({
                    ...context,
                    members: padded,
                    busy: nextPlan.roster_workload,
                    permanent: perm,
                    routes: nextPlan.roster_routes,
                    delivery: measured.delivery,
                    limit,
                }),
                recommend: false,
            });
            return keepsCropPeaks(nextPeaks, effectiveBasePeaks);
        },
        out: trimOut,
    });
    const trimRefitPlan = trimOut.changed && trimOut.plan ? trimOut.plan : null;
    if (trimRefitPlan) {
        curPlan = trimRefitPlan;
        if (trimOut.baselineTimes) baselineTimes = trimOut.baselineTimes;
    }

    // Reconcile the returned dispatch/walking/delivery against the exact final
    // `dispatchMembersFor` counts and active open ingredient-fed processors
    // (e.g. templates tightened to activeCount=1 dropping walking, or newly freed
    // eligible workers picking up open processors), so app.js's post-compact
    // verification matches without silent rejection.
    const finalInput = {
        ...input,
        roster: {
            ...input.roster,
            members: curMembers.map((m, i) => ({
                count: i < ownedLen ? usedOwned[i] : (trimmedTemplates[i]?.count ?? postTrimDeployed[i] ?? 0),
                abilities: m.abilities,
                personalities: i < ownedLen
                    ? (m.personalities || []).filter(Boolean)
                    : (trimmedTemplates[i]?.personalities || []).filter(Boolean),
                family: m.family || null,
            })),
        },
    };
    const finalRetired = new Set();
    const finalCaps = Array.from({ length: Math.max(curMembers.length, postTrimDeployed.length) }, (_, i) =>
        i < ownedLen ? usedOwned[i] : (trimmedTemplates[i]?.count ?? postTrimDeployed[i] ?? 0));
    for (let i = 0; i < finalCaps.length; i++) if (!(finalCaps[i] > 0)) finalRetired.add(i);
    const finalMembersFor = p => padMembersWithAssumed(finalInput.roster.members.map((m, i) => (
        i < ownedLen ? { ...m, assumed: false } : (trimmedTemplates[i] ? { ...trimmedTemplates[i], assumed: true, catalogTemplate: true } : m)
    )), p);
    const finalConv = repriceOpenProcessors(curPlan, curDispatch, {
        nextInput: finalInput,
        nextMembers: finalInput.roster.members,
        retired: finalRetired,
        capacities: finalCaps,
        baseline: curPlan._baselineTimes || trimBaselineTimes,
        basePolicy: curDispatch,
        membersOverride: finalMembersFor,
        allowShareFallback: true,
    });
    const promoteOwnedCropAdditions = (planObj, membersList, deliveryList) => {
        const permList = permanentWorkers(planObj, membersList, RESIDENT_FACILITIES);
        const evalPeaks = mems => selectCropPeakTeam(cropPeakInput({
            ...context,
            members: mems,
            busy: planObj.roster_workload,
            permanent: permList,
            routes: planObj.roster_routes,
            delivery: deliveryList,
            limit,
        }));
        let peaks = evalPeaks(membersList);
        if (!peaks.additions?.length) return peaks;
        const openProcs = activeOpenProcessors(planObj, byRecipe);
        let bumped = false;
        const boosted = membersList.map((m, i) => {
            if (i >= ownedLen) return m;
            const add = peaks.additions.find(a => a.member === i);
            if (!add || !(add.count > 0)) return m;
            const ownedMax = userRoster[i]?.count || 0;
            const curCnt = Math.max(m.count || 0, peaks.counts?.[i] || 0);
            if (ownedMax <= curCnt) return m;
            const hasWs = Object.entries(userRoster[i].abilities || {}).some(([k, v]) => v > 0 && WORKSHOP_ABILITIES.has(k));
            if (hasWs || matchesOpenProcessor(userRoster[i], openProcs)) return m;
            bumped = true;
            return { ...m, count: Math.min(ownedMax, curCnt + add.count) };
        });
        if (!bumped) return peaks;
        peaks = evalPeaks(boosted);
        for (let i = 0; i < ownedLen; i++) {
            const cnt = peaks.counts?.[i] || 0;
            if (cnt > usedOwned[i] && cnt <= (userRoster[i]?.count || 0)) usedOwned[i] = cnt;
        }
        return peaks;
    };
    if ((finalConv && finalConv.next !== curPlan) || trimRefitPlan) {
        const refit = finalConv?.next ?? curPlan;
        const finalProjected = finalConv?.priced ?? curDispatch;
        const refitMeasured = measuredDispatchWork(refit, finalProjected, context.recipes);
        const refitMembers = finalMembersFor(refit);
        const refitPerm = permanentWorkers(refit, refitMembers, RESIDENT_FACILITIES);
        const refitPeaks = promoteOwnedCropAdditions(refit, refitMembers, refitMeasured.delivery);
        const refitDeliv = new Map(refitMeasured.delivery);
        for (const [idStr, tpl] of Object.entries(trimmedTemplates)) {
            const id = Number(idStr);
            const needed = Math.max(
                tpl.count || 0,
                refitPeaks.counts?.[id] || 0,
                slots((refit.roster_workload?.[id] || 0) + (refitDeliv.get(id) || 0)),
                refitPerm[id] || 0,
            );
            if (needed !== tpl.count) trimmedTemplates[id] = { ...tpl, count: needed };
        }
        curDispatch = finalProjected;
        curPlan = {
            ...refit,
            crop_peaks: refitPeaks,
            reactive_dispatch: finalProjected,
            roster_dispatch: finalProjected,
            layout_walking: refitMeasured.walking,
            delivery_assignments: refitMeasured.delivery,
            hauling_busy: refitMeasured.delivery.reduce((s, [, n]) => s + n, 0),
        };
        changed = true;
    } else if (changed) {
        // Materialize full crop-peak recommendations/shortfall once on the final accepted team.
        const finMembers = finalMembersFor(curPlan);
        const finDeliv = curPlan.delivery_assignments ?? curPlan.hauling_staffing ?? [];
        const finPeaks = promoteOwnedCropAdditions(curPlan, finMembers, finDeliv);
        curPlan = { ...curPlan, crop_peaks: finPeaks };
    }

    // Stage 1 proved `plan.upper_bound` over all owned Prismanas + optimal catalog non-Prismanas,
    // which dominates the substituted Stage-2 team. Reuse Stage 1's proven bound whenever valid
    // instead of repeating multi-round economic MIP proofs inside single-threaded Stage 2.
    const stage1UpperValid = Number.isFinite(plan.upper_bound) && plan.upper_bound >= curPlan.rate_per_second - 1e-7;
    if (changed && !compacted && !stage1UpperValid) {
        const goals = curPlan.comparison_goals;
        const actualFloors = new Map(goals.floors);
        const pricedInput = { ...compactInput, roster: { ...compactInput.roster, dispatch: curDispatch } };
        const relaxed = JSON.stringify({ ...pricedInput, always_running_recipes: [], restrict_to_checked_recipes: false });
        const bounds = [];
        const priorSales = new Set();
        let upper, top;
        for (const [key] of curPlan.continuous_upper_bounds || []) {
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
                const initialScope = [...new Set([...Object.keys(input.season_crop_minimums ?? {}), ...priorSales])];
                ceiling = tightenCompactedCurrencyBound(pkg, highs, pricedInput, prefix, target, ceiling, curPlan.rate_per_second, initialScope);
                upper = ceiling;
            }
            bounds.push([key, ceiling]);
            if (target === curPlan.measure_top?.measure) top = ceiling;
        }
        if (upper >= curPlan.rate_per_second - 1e-7) {
            curPlan = {
                ...curPlan,
                upper_bound: Math.max(upper, curPlan.rate_per_second),
                continuous_upper_bounds: bounds,
                measure_top: curPlan.measure_top
                    ? { ...curPlan.measure_top, proven: Number.isFinite(top) && Math.abs(top - curPlan.measure_top.objective) <= EPS }
                    : undefined,
            };
        }
    } else if (stage1UpperValid) {
        curPlan = {
            ...curPlan,
            upper_bound: Math.max(plan.upper_bound, curPlan.rate_per_second),
            continuous_upper_bounds: plan.continuous_upper_bounds ?? curPlan.continuous_upper_bounds,
            proven_optimal: plan.proven_optimal ?? curPlan.proven_optimal,
            measure_top: plan.measure_top ?? curPlan.measure_top,
        };
    }

    return {
        ...curPlan,
        suggested_templates: trimmedTemplates,
        active_owned_counts: usedOwned,
    };
}

// Fast, mathematically lossless owned-Aniimo substitution for decoded multi-stage plans
// (including joint MILP / stockpile stages and RV 22 future-processing upgrades that lack
// a single-stage comparison_seed). Replaces catalog template slots with unused owned
// non-Prismanas (and idle owned Prismanas) wherever abilities, traits, machine slack,
// and team headcount guarantee zero degradation in output or speed.
export function substituteOwnedInPlan(plan, userRoster = [], templates = {}, teamLimit = Infinity) {
    if (!plan?.success) return plan;
    const tplMap = templates && Object.keys(templates).length ? templates : (plan.suggested_templates || {});
    const tplIds = Object.keys(tplMap).map(Number).filter(Number.isInteger).sort((a, b) => a - b);
    if (!tplIds.length || !Array.isArray(userRoster) || !userRoster.length) {
        return tplIds.length && !plan.suggested_templates
            ? { ...plan, suggested_templates: { ...tplMap } }
            : plan;
    }

    const ownedLen = userRoster.length;
    const maxIdx = Math.max(
        ownedLen,
        plan.roster_workload?.length || 0,
        ...tplIds.map(i => i + 1),
    );
    const workload = Array.from({ length: maxIdx }, (_, i) => plan.roster_workload?.[i] || 0);
    const staffing = (plan.staffing || []).map(e => [...e]);
    const coinItems = (plan.coin_items || []).map(s => ({ ...s }));
    const rosterPosts = (plan.roster_posts || []).map(e => [...e]);
    const workplaceAnchors = (plan.workplace_anchors || []).map(e => [...e]);
    const rosterRoutes = (plan.roster_routes || []).map(r => ({
        ...r,
        jobs: (r.jobs || []).map(j => [...j]),
    }));
    const haulingStaffing = (plan.hauling_staffing || []).map(e => [...e]);
    const deliveryAssignments = plan.delivery_assignments
        ? plan.delivery_assignments.map(e => [...e])
        : null;
    const cropAssignments = (plan.crop_assignments || []).map(e => [...e]);
    const movementStaffing = (plan.movement_staffing || []).map(e => [...e]);
    const mobileWork = (plan.mobile_work || []).map(e => [...e]);
    const fixedSiteJobs = (plan.fixed_site_jobs || []).map(j => ({ ...j }));
    const scheduleSources = (plan.schedule_sources || []).map(s => (
        s.hauling_seconds ? { ...s, hauling_seconds: [...s.hauling_seconds] } : s
    ));
    const recipeSchedule = plan.recipe_schedule ? {
        ...plan.recipe_schedule,
        jobs: (plan.recipe_schedule.jobs || []).map(j => (
            j.haulingWorkers ? { ...j, haulingWorkers: { ...j.haulingWorkers } } : j
        )),
        fixedProduction: (plan.recipe_schedule.fixedProduction || []).map(j => (
            j.haulingWorkers ? { ...j, haulingWorkers: { ...j.haulingWorkers } } : j
        )),
        workerProfiles: plan.recipe_schedule.workerProfiles
            ? Object.fromEntries(Object.entries(plan.recipe_schedule.workerProfiles).map(([k, v]) => [k, [...v]]))
            : undefined,
        haulingProfiles: plan.recipe_schedule.haulingProfiles
            ? Object.fromEntries(Object.entries(plan.recipe_schedule.haulingProfiles).map(([k, v]) => [k, [...v]]))
            : undefined,
    } : null;

    const permCount = (m) => {
        let total = 0;
        for (const [, mem, cnt] of staffing) if (mem === m && cnt > 0) total += cnt;
        for (const s of coinItems) {
            if (s.status === 'producing' && RESIDENT_FACILITIES.has(s.facility) && s.crew === m && s.facility_count > 0) {
                total += s.facility_count;
            }
        }
        return total;
    };
    const haulList = () => deliveryAssignments ?? haulingStaffing;
    const haulLoad = (m) => {
        let total = 0;
        for (const [mem, load] of haulList()) if (mem === m && load > 0) total += load;
        return total;
    };
    const mobileNonHaul = (m) => Math.max(0, (workload[m] || 0) - permCount(m));
    const mobileTotal = (m) => mobileNonHaul(m) + haulLoad(m);
    const deployedOf = (m) => Math.max(permCount(m), slots((workload[m] || 0) + haulLoad(m)));
    const canFitPermanent = (u) => (permCount(u) + 1 + slots(mobileTotal(u))) <= (userRoster[u].count || 0);
    const canFitMobile = (u, added) => (permCount(u) + slots(mobileTotal(u) + added)) <= (userRoster[u].count || 0);
    const skillSum = (m) => Object.values(m?.abilities || {}).reduce((s, lv) => s + lv * lv, 0);

    const transferPost = (stationNames, fromM, toM, amt) => {
        if (!(amt > 0)) return;
        for (let i = 0; i < rosterPosts.length; i++) {
            const [st, mem, cnt] = rosterPosts[i];
            if (mem === fromM && stationNames.has(st) && cnt > 1e-6) {
                const take = Math.min(cnt, amt);
                if (cnt - take <= 1e-6) rosterPosts.splice(i, 1);
                else rosterPosts[i][2] = cnt - take;
                const existing = rosterPosts.find(([es, em]) => es === st && em === toM);
                if (existing) existing[2] += take;
                else rosterPosts.push([st, toM, take]);
                break;
            }
        }
        for (let i = 0; i < workplaceAnchors.length; i++) {
            const [mem, cnt] = workplaceAnchors[i];
            if (mem === fromM && cnt > 1e-6) {
                const take = Math.min(cnt, amt);
                if (cnt - take <= 1e-6) workplaceAnchors.splice(i, 1);
                else workplaceAnchors[i][1] = cnt - take;
                const existing = workplaceAnchors.find(([em]) => em === toM);
                if (existing) existing[1] += take;
                else workplaceAnchors.push([toM, take]);
                break;
            }
        }
    };

    const mergePairList = (list, fromM, toM) => {
        let moved = 0;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i][0] === fromM) {
                moved += list[i][1] || 0;
                list.splice(i, 1);
            }
        }
        if (moved > 1e-9) {
            const existing = list.find(([em]) => em === toM);
            if (existing) existing[1] += moved;
            else list.push([toM, moved]);
        }
    };

    const postKindRank = (b) => (ENVIRONMENT_BUILDING_ABILITY[b] ? 0 : b === 'Crackle Generator' ? 1 : 2);
    const memberAllows = (m, target) => !m?.locked_facilities?.length || m.locked_facilities.includes(target);
    let changed = false;

    // Pass 1: Permanent Climate (Heat Furnace, Cooling Unit, Sunlamp) & Generator posts.
    // These have no personality trait multiplier and depend strictly on ability level.
    const staffJobs = [];
    for (const [building, member, count] of staffing) {
        if (!tplMap[member] || !(count > 0)) continue;
        const n = Math.round(count);
        for (let k = 0; k < n; k++) staffJobs.push({ building, member });
    }
    staffJobs.sort((a, b) => postKindRank(a.building) - postKindRank(b.building) || a.member - b.member);
    for (const { building, member: t } of staffJobs) {
        const tpl = tplMap[t];
        const envAb = ENVIRONMENT_BUILDING_ABILITY[building];
        const isGen = building === 'Crackle Generator';
        const neededAb = envAb || (isGen ? 'Lightning' : null);
        if (!neededAb) continue;
        const neededLv = tpl.abilities?.[neededAb] || 1;
        const cands = [];
        for (let u = 0; u < ownedLen; u++) {
            if (!canFitPermanent(u)) continue;
            const m = userRoster[u];
            if (!memberAllows(m, building)) continue;
            if (!((m.abilities?.[neededAb] || 0) >= neededLv)) continue;
            cands.push({ u, isPris: isRareEntry(m) ? 1 : 0, skill: skillSum(m) });
        }
        cands.sort((a, b) => a.isPris - b.isPris || a.skill - b.skill || a.u - b.u);
        if (!cands.length) continue;
        const u = cands[0].u;
        const srcIdx = staffing.findIndex(([b, m, c]) => b === building && m === t && c > 1e-6);
        if (srcIdx < 0) continue;
        if (staffing[srcIdx][2] - 1 <= 1e-6) staffing.splice(srcIdx, 1);
        else staffing[srcIdx][2] -= 1;
        const dst = staffing.find(([b, m]) => b === building && m === u);
        if (dst) dst[2] += 1;
        else staffing.push([building, u, 1]);
        transferPost(new Set([building]), t, u, 1);
        workload[t] = Math.max(0, workload[t] - 1);
        workload[u] = (workload[u] || 0) + 1;
        changed = true;
    }

    // Pass 2: Permanent Resident posts (Aniimo Materials / Leisure facilities).
    // Requires matching species family, Leisure >= template level, and the facility's
    // personality trait whenever the template carries it (strict 0%-loss).
    const resJobs = [];
    for (let idx = 0; idx < coinItems.length; idx++) {
        const s = coinItems[idx];
        if (s.status !== 'producing' || !RESIDENT_FACILITIES.has(s.facility) || s.crew == null) continue;
        if (!tplMap[s.crew] || !(s.facility_count > 0)) continue;
        const n = Math.round(s.facility_count);
        for (let k = 0; k < n; k++) resJobs.push({ facility: s.facility, itemName: s.item_name, member: s.crew });
    }
    resJobs.sort((a, b) => a.member - b.member);
    for (const { facility, itemName, member: t } of resJobs) {
        const tpl = tplMap[t];
        const facTrait = FACILITY_BY_NAME.get(facility)?.personality || null;
        const tplHasTrait = Boolean(facTrait && (tpl.personalities || []).includes(facTrait));
        const neededLv = tpl.abilities?.Leisure || 1;
        const cands = [];
        for (let u = 0; u < ownedLen; u++) {
            if (!canFitPermanent(u)) continue;
            const m = userRoster[u];
            if (!memberAllows(m, facility)) continue;
            if (m.family !== tpl.family) continue;
            if (!((m.abilities?.Leisure || 0) >= neededLv)) continue;
            const hasTrait = Boolean(facTrait && (m.personalities || []).includes(facTrait));
            if (tplHasTrait && !hasTrait) continue;
            cands.push({
                u,
                hasTrait: hasTrait ? 1 : 0,
                leisLv: m.abilities?.Leisure || 0,
                isPris: isRareEntry(m) ? 1 : 0,
                skill: skillSum(m),
            });
        }
        cands.sort((a, b) => b.hasTrait - a.hasTrait || b.leisLv - a.leisLv || a.isPris - b.isPris || a.skill - b.skill || a.u - b.u);
        if (!cands.length) continue;
        const u = cands[0].u;
        const srcIdx = coinItems.findIndex(s => s.status === 'producing' && s.facility === facility && s.item_name === itemName && s.crew === t && s.facility_count > 1e-6);
        if (srcIdx < 0) continue;
        const src = coinItems[srcIdx];
        const totalCnt = src.facility_count;
        const frac = 1 / totalCnt;
        const dst = coinItems.find(s => s.status === 'producing' && s.facility === facility && s.item_name === itemName && s.crew === u);
        if (dst) {
            dst.facility_count = (dst.facility_count || 0) + 1;
            if (dst.busy_units != null && src.busy_units != null) dst.busy_units += src.busy_units * frac;
            if (dst.output_per_second != null && src.output_per_second != null) dst.output_per_second += src.output_per_second * frac;
        } else {
            coinItems.push({
                ...src,
                crew: u,
                facility_count: 1,
                ...(src.busy_units != null ? { busy_units: src.busy_units * frac } : {}),
                ...(src.output_per_second != null ? { output_per_second: src.output_per_second * frac } : {}),
            });
        }
        if (totalCnt - 1 <= 1e-6) {
            coinItems.splice(srcIdx, 1);
        } else {
            const remFrac = (totalCnt - 1) / totalCnt;
            src.facility_count = totalCnt - 1;
            if (src.busy_units != null) src.busy_units *= remFrac;
            if (src.output_per_second != null) src.output_per_second *= remFrac;
        }
        transferPost(new Set([facility, `recipe:${itemName}`]), t, u, 1);
        workload[t] = Math.max(0, workload[t] - 1);
        workload[u] = (workload[u] || 0) + 1;
        changed = true;
    }

    // Pass 3: Mobile jobs of catalog templates (crops, workshops, hauling).
    // Moves all mobile jobs of template `t` onto an owned Aniimo `u` when `u` matches
    // all required abilities (for pure crop jobs, allowing safe lower-level pure crop
    // workers with scaled job time, offloading incidental solver hauling onto an owned
    // hauler when capacity permits, and preferring non-hauling / Grass+Water dual helpers)
    // and either carries every active facility personality trait OR only lacks a trait on
    // slack workshops (where 1.2x craft time still fits well within existing machines).
    // When `plan.recipe_schedule` is present, still substitute pure crop templates that
    // are not part of the workshop schedule while leaving scheduled workshop workers intact.
    {
        const hasSchedule = Boolean(recipeSchedule);
        const scheduledMembers = new Set();
        if (hasSchedule) {
            for (const job of [...(recipeSchedule.jobs || []), ...(recipeSchedule.fixedProduction || [])]) {
                if (job.crew != null) scheduledMembers.add(Number(job.crew));
                if (job.member != null) scheduledMembers.add(Number(job.member));
                if (job.workers) {
                    for (const [id, w] of Object.entries(job.workers)) {
                        if (w > 1e-6) scheduledMembers.add(Number(id));
                    }
                }
            }
        }
        const totalDeployed = () => {
            let sum = 0;
            for (let i = 0; i < maxIdx; i++) sum += deployedOf(i);
            return sum;
        };
        const NON_SLACK_FACS = new Set(['Farmland', 'Woodland', 'Mine', 'Well']);
        const CROP_JOB_ABILITY = {
            Reclaiming: 'Earth',
            Sowing: 'Grass',
            Watering: 'Water',
            Collecting: 'Grass',
            Reaping: 'Grass',
            Logging: 'Grass',
        };
        const cropSpeed = (lv, reqLv = 1) => 1 + 0.25 * (reqLv - 1) + 0.5 * (lv - reqLv);
        const memberAbilities = (idx) => (idx < ownedLen ? userRoster[idx]?.abilities : tplMap[idx]?.abilities) || {};
        // Track active non-electric open processors so a lower-level crop replacement
        // never introduces a slower worker into an active open workshop.
        const activeOpenProcs = [];
        for (const s of coinItems) {
            if (s.status !== 'producing' || s.electric_level != null || RESIDENT_FACILITIES.has(s.facility)) continue;
            if (NON_SLACK_FACS.has(s.facility)) continue;
            if (!((s.busy_units ?? s.facility_count) > 1e-6)) continue;
            const ab = FACILITY_BY_NAME.get(s.facility)?.ability;
            if (!ab) continue;
            let maxLv = s.crew != null ? (memberAbilities(s.crew)[ab] || 0) : 0;
            for (const r of rosterRoutes) {
                if (r.facility === s.facility && r.item === s.item_name && r.job_rate > 1e-8) {
                    maxLv = Math.max(maxLv, memberAbilities(r.member)[ab] || 0);
                }
            }
            if (maxLv > 0) activeOpenProcs.push({ ability: ab, maxLv });
        }
        const slowsOpenProc = (m) => activeOpenProcs.some(p => {
            const lv = m?.abilities?.[p.ability] || 0;
            return lv > 0 && p.maxLv > lv;
        });
        // Track every crop ability actively used on the homeland (Earth, Grass, Water, Dark, etc.)
        // and its minimum required level so multi-role crop helpers (dual/triple) are preferred
        // over single-ability crop workers regardless of which crop abilities they combine.
        const homelandCropMinLv = new Map();
        for (const [ab, reqLv, , busy] of cropAssignments) {
            if (!(busy > 1e-9)) continue;
            const lv = reqLv || 1;
            homelandCropMinLv.set(ab, Math.min(homelandCropMinLv.get(ab) ?? lv, lv));
        }
        for (const r of rosterRoutes) {
            if (r.facility !== 'Farmland' && r.facility !== 'Woodland') continue;
            for (const [jobName, w] of r.jobs || []) {
                if (!(w > 1e-9)) continue;
                const ab = CROP_JOB_ABILITY[jobName];
                if (ab && !homelandCropMinLv.has(ab)) homelandCropMinLv.set(ab, 1);
            }
        }
        const cropBreadthOf = (abilities) => {
            let count = 0;
            let lvSum = 0;
            for (const [ab, reqLv] of homelandCropMinLv) {
                const lv = abilities?.[ab] || 0;
                if (lv >= reqLv) {
                    count++;
                    lvSum += lv;
                }
            }
            return { count, lvSum };
        };

        for (const t of tplIds) {
            if (scheduledMembers.has(t)) continue;
            const tpl = tplMap[t];
            const mNonHaul = mobileNonHaul(t);
            const mHaul = haulLoad(t);
            if (mNonHaul + mHaul <= 1e-6) continue;

            const tRoutes = rosterRoutes.filter(r => r.member === t && !RESIDENT_FACILITIES.has(r.facility));
            const tSteps = coinItems.filter(s => s.status === 'producing' && !RESIDENT_FACILITIES.has(s.facility) && s.crew === t);
            const tCrops = cropAssignments.filter(([, , m, busy]) => m === t && busy > 1e-9);
            const tMobWork = mobileWork.filter(([, , m, v]) => m === t && v > 1e-9);

            const reqAbilities = new Map();
            const tplCropLevels = new Map();
            const usedTraitFacs = new Map();
            const isCropShape = tSteps.length === 0 && tCrops.length > 0
                && tRoutes.every(r => r.facility === 'Farmland' || r.facility === 'Woodland')
                && tMobWork.every(([, fac]) => fac === 'Farmland' || fac === 'Woodland');
            if (hasSchedule && !isCropShape) continue;

            // If a crop-only template also carries incidental hauling from the solver's
            // default hauling bound, check whether an owned hauler can absorb that hauling
            // right away; if pre-layout hauling is too large for one copy, still move the
            // crop jobs onto a non-hauling owned crop worker (e.g. Gracewing) when owned
            // haulers exist so post-layout delivery measurement routes hauling to them.
            let haulTarget = null;
            let haulExtraDep = 0;
            let keepHaulOnTemplate = false;
            if (isCropShape && mHaul > 1e-6) {
                const tplHaulLv = tpl.abilities?.Hauling || 1;
                const haulCands = [];
                for (let h = 0; h < ownedLen; h++) {
                    if (scheduledMembers.has(h)) continue;
                    const hm = userRoster[h];
                    if (!((hm.count || 0) > 0)) continue;
                    if (!memberAllows(hm, 'Hauling')) continue;
                    const hLv = hm.abilities?.Hauling || 0;
                    if (hLv < tplHaulLv) continue;
                    if (!canFitMobile(h, mHaul)) continue;
                    const curDep = deployedOf(h);
                    const newDep = permCount(h) + slots(mobileTotal(h) + mHaul);
                    const extraDep = Math.max(0, newDep - curDep);
                    if (extraDep > 1) continue;
                    if (extraDep > 0 && !Number.isFinite(teamLimit)) continue;
                    const spare = newDep - permCount(h) - mobileTotal(h);
                    haulCands.push({ h, extraDep, hLv, spare });
                }
                haulCands.sort((a, b) => a.extraDep - b.extraDep || b.hLv - a.hLv || b.spare - a.spare || a.h - b.h);
                if (haulCands.length) {
                    haulTarget = haulCands[0].h;
                    haulExtraDep = haulCands[0].extraDep;
                } else if (userRoster.some(hm => (hm.count || 0) > 0 && (hm.abilities?.Hauling || 0) >= 3)) {
                    keepHaulOnTemplate = true;
                }
            }
            const isCropOnly = isCropShape && (mHaul <= 1e-6 || haulTarget != null || keepHaulOnTemplate);

            if (isCropOnly) {
                for (const [ab, reqLv] of tCrops) {
                    const minLv = reqLv || 1;
                    reqAbilities.set(ab, Math.max(reqAbilities.get(ab) || 0, minLv));
                    tplCropLevels.set(ab, Math.max(tplCropLevels.get(ab) || 0, tpl.abilities?.[ab] || minLv));
                }
            } else {
                if (hasSchedule) continue;
                for (const [ab, lv] of Object.entries(tpl.abilities || {})) {
                    if (ab === 'Leisure') continue;
                    if (ab === 'Hauling' && mHaul <= 1e-6) continue;
                    reqAbilities.set(ab, lv);
                }
                const facs = new Set([
                    ...tRoutes.map(r => r.facility),
                    ...tSteps.map(s => s.facility),
                    ...tMobWork.map(w => w[1]),
                ]);
                for (const fac of facs) {
                    const fp = FACILITY_BY_NAME.get(fac)?.personality;
                    if (fp && (tpl.personalities || []).includes(fp)) usedTraitFacs.set(fac, fp);
                }
            }

            const oldPair = deployedOf(t) + 0;
            const curTotalDep = haulExtraDep > 0 ? totalDeployed() : 0;
            const cands = [];
            const neededFacs = new Set([
                ...tRoutes.map(r => r.facility),
                ...tSteps.map(s => s.facility),
                ...tMobWork.map(w => w[1]),
            ]);
            const keepsHaul = mHaul > 1e-6 && haulTarget == null && !keepHaulOnTemplate;
            for (let u = 0; u < ownedLen; u++) {
                if (scheduledMembers.has(u)) continue;
                const m = userRoster[u];
                if (!((m.count || 0) > 0)) continue;
                if (m.locked_facilities?.length) {
                    if (keepsHaul && !memberAllows(m, 'Hauling')) continue;
                    let lockOk = true;
                    for (const fac of neededFacs) {
                        if (!memberAllows(m, fac)) { lockOk = false; break; }
                    }
                    if (!lockOk) continue;
                    if (tCrops.length > 0 && neededFacs.size === 0) {
                        const allCropOk = tCrops.every(([ab]) => ab === 'Water'
                            ? (memberAllows(m, 'Watering') || (memberAllows(m, 'Farmland') && memberAllows(m, 'Woodland')))
                            : (memberAllows(m, 'Farmland') && memberAllows(m, 'Woodland')));
                        if (!allCropOk) continue;
                    }
                }
                let abOk = true;
                let minCropLv = Infinity;
                for (const [ab, lv] of reqAbilities) {
                    const ownedLv = m.abilities?.[ab] || 0;
                    if (!(ownedLv >= lv)) { abOk = false; break; }
                    if (isCropOnly) minCropLv = Math.min(minCropLv, ownedLv);
                }
                if (!abOk) continue;

                const missingFacs = new Set();
                for (const [fac, fp] of usedTraitFacs) {
                    if (!(m.personalities || []).includes(fp)) missingFacs.add(fac);
                }
                let extraTraitWork = 0;
                const cropMults = new Map();
                if (isCropOnly) {
                    let anySlower = false;
                    for (const [ab, reqLv] of reqAbilities) {
                        const ownedLv = m.abilities?.[ab] || reqLv;
                        const tplLv = tplCropLevels.get(ab) || reqLv;
                        const mult = cropSpeed(tplLv, reqLv) / cropSpeed(ownedLv, reqLv);
                        cropMults.set(ab, mult);
                        if (ownedLv < tplLv) anySlower = true;
                    }
                    // Guard against slowing an active open processor when introducing an
                    // otherwise idle lower-level or dual-role owned crop worker.
                    if (deployedOf(u) === 0 && slowsOpenProc(m)) continue;
                    if (anySlower) {
                        if (tRoutes.length > 0) {
                            for (const r of tRoutes) {
                                for (const [jobName, w] of r.jobs || []) {
                                    const ab = CROP_JOB_ABILITY[jobName];
                                    const mult = ab ? (cropMults.get(ab) ?? 1) : 1;
                                    extraTraitWork += (w || 0) * (mult - 1);
                                }
                            }
                        } else {
                            for (const [ab, , , busy] of tCrops) {
                                const mult = cropMults.get(ab) ?? 1;
                                extraTraitWork += (busy || 0) * (mult - 1);
                            }
                        }
                        if (mNonHaul + extraTraitWork > 0.75) continue;
                    }
                } else if (missingFacs.size > 0) {
                    if (mHaul > 1e-6 || tCrops.length > 0) continue;
                    let slackOk = tRoutes.length > 0 || tSteps.length > 0;
                    for (const fac of missingFacs) {
                        if (NON_SLACK_FACS.has(fac) || RESIDENT_FACILITIES.has(fac)) { slackOk = false; break; }
                    }
                    if (!slackOk) continue;
                    for (const s of tSteps) {
                        if (!missingFacs.has(s.facility)) continue;
                        const busy = s.busy_units ?? s.facility_count ?? 1;
                        if (busy * 1.2 > (s.facility_count || 1) - 1e-3) { slackOk = false; break; }
                    }
                    if (!slackOk) continue;
                    if (tRoutes.length > 0) {
                        for (const r of tRoutes) {
                            if (!missingFacs.has(r.facility)) continue;
                            const jobSum = (r.jobs || []).reduce((acc, [, w]) => acc + (w || 0), 0);
                            extraTraitWork += jobSum * 0.2;
                        }
                    } else {
                        extraTraitWork = mNonHaul * 0.2;
                    }
                }

                const addedNonHaul = Math.max(0, mNonHaul + extraTraitWork);
                const hasHaul = (m.abilities?.Hauling || 0) > 0 ? 1 : 0;
                if (keepHaulOnTemplate && hasHaul) continue;
                const offloadedHaul = isCropOnly && haulTarget != null && haulTarget !== u;
                const addedTotal = (offloadedHaul || keepHaulOnTemplate) ? addedNonHaul : (addedNonHaul + mHaul);
                if (!canFitMobile(u, addedTotal)) continue;
                const newDeployedT = keepHaulOnTemplate ? Math.max(permCount(t), slots(permCount(t) + mHaul)) : permCount(t);
                const newDeployedU = permCount(u) + slots(mobileTotal(u) + addedTotal);
                const pairDelta = (newDeployedT + newDeployedU) - (oldPair + deployedOf(u));
                if (!keepHaulOnTemplate && pairDelta > 0) continue;
                const hExtra = offloadedHaul ? haulExtraDep : 0;
                if (hExtra > 0 && curTotalDep + pairDelta + hExtra > teamLimit) continue;

                const cropUtility = (isCropOnly && addedNonHaul <= 0.65)
                    ? cropBreadthOf(m.abilities)
                    : { count: 0, lvSum: 0 };
                cands.push({
                    u,
                    missingCount: missingFacs.size,
                    missingFacs,
                    cropMults,
                    addedNonHaul,
                    offloadedHaul,
                    hasHaul,
                    cropBreadth: cropUtility.count,
                    cropLvSum: cropUtility.lvSum,
                    minCropLv: Number.isFinite(minCropLv) ? minCropLv : 0,
                    isPris: isRareEntry(m) ? 1 : 0,
                    skill: skillSum(m),
                });
            }
            if (isCropOnly) {
                cands.sort((a, b) => a.hasHaul - b.hasHaul
                    || b.cropBreadth - a.cropBreadth
                    || b.minCropLv - a.minCropLv
                    || b.cropLvSum - a.cropLvSum
                    || a.isPris - b.isPris
                    || a.skill - b.skill
                    || a.u - b.u);
            } else {
                cands.sort((a, b) => a.missingCount - b.missingCount || a.isPris - b.isPris || a.skill - b.skill || a.u - b.u);
            }
            if (!cands.length) continue;

            const { u, missingFacs, cropMults, addedNonHaul, offloadedHaul } = cands[0];
            const hDst = keepHaulOnTemplate ? t : (offloadedHaul ? haulTarget : u);
            for (const r of tRoutes) {
                r.member = u;
                if (isCropOnly && Array.isArray(r.jobs)) {
                    r.jobs = r.jobs.map(([st, w]) => {
                        const ab = CROP_JOB_ABILITY[st];
                        const mult = ab ? (cropMults.get(ab) ?? 1) : 1;
                        return [st, (w || 0) * mult];
                    });
                } else if (missingFacs.has(r.facility) && Array.isArray(r.jobs)) {
                    r.jobs = r.jobs.map(([st, w]) => [st, (w || 0) * 1.2]);
                }
            }
            for (const s of tSteps) {
                s.crew = u;
                if (missingFacs.has(s.facility) && s.busy_units != null) {
                    s.busy_units *= 1.2;
                }
            }
            for (const c of tCrops) {
                c[2] = u;
                if (isCropOnly) {
                    const mult = cropMults.get(c[0]) ?? 1;
                    c[3] = (c[3] || 0) * mult;
                }
            }
            for (const w of tMobWork) w[2] = u;
            for (const j of fixedSiteJobs) if (j.crew === t) j.crew = u;
            if (hDst !== t) {
                mergePairList(haulingStaffing, t, hDst);
                if (deliveryAssignments) mergePairList(deliveryAssignments, t, hDst);
                for (const src of scheduleSources) {
                    if (src.hauling_seconds?.length > t && src.hauling_seconds[t] > 0) {
                        while (src.hauling_seconds.length <= hDst) src.hauling_seconds.push(0);
                        src.hauling_seconds[hDst] = (src.hauling_seconds[hDst] || 0) + src.hauling_seconds[t];
                        src.hauling_seconds[t] = 0;
                    }
                }
            }
            mergePairList(movementStaffing, t, u);
            if (recipeSchedule) {
                const tKey = String(t), uKey = String(u), hKey = String(hDst);
                const tPermAfter = permCount(t);
                const prevHDstHaul = hDst === t ? mHaul : Math.max(0, haulLoad(hDst) - mHaul);
                const wp = recipeSchedule.workerProfiles;
                const hp = recipeSchedule.haulingProfiles;
                if (wp && Array.isArray(wp[tKey])) {
                    const tProf = wp[tKey];
                    const nPhases = tProf.length;
                    const uProf = wp[uKey] || (wp[uKey] = Array(nPhases).fill(0));
                    const hProf = wp[hKey] || (wp[hKey] = Array(nPhases).fill(0));
                    const tHp = hp?.[tKey];
                    const nonHaulScale = mNonHaul > 1e-9 ? addedNonHaul / mNonHaul : 1;
                    for (let p = 0; p < nPhases; p++) {
                        const avail = Math.max(0, (tProf[p] || 0) - tPermAfter);
                        const haulP = mHaul > 1e-6 ? Math.min(avail, (tHp?.[p] ?? 1) * mHaul) : 0;
                        const nonHaulP = Math.max(0, avail - haulP) * nonHaulScale;
                        uProf[p] = (uProf[p] || 0) + nonHaulP;
                        if (hDst === t) {
                            tProf[p] = tPermAfter + haulP;
                        } else {
                            hProf[p] = (hProf[p] || 0) + haulP;
                            tProf[p] = tPermAfter;
                        }
                    }
                }
                if (hDst !== t && hp && Array.isArray(hp[tKey]) && mHaul > 1e-6) {
                    const tHp = hp[tKey];
                    const nPhases = tHp.length;
                    if (Array.isArray(hp[hKey]) && prevHDstHaul > 1e-6) {
                        const tot = prevHDstHaul + mHaul;
                        for (let p = 0; p < nPhases; p++) {
                            hp[hKey][p] = ((hp[hKey][p] || 0) * prevHDstHaul + (tHp[p] || 0) * mHaul) / tot;
                        }
                    } else {
                        hp[hKey] = [...tHp];
                    }
                    delete hp[tKey];
                }
                if (hDst !== t) {
                    for (const job of [...(recipeSchedule.jobs || []), ...(recipeSchedule.fixedProduction || [])]) {
                        if (job.haulingWorkers && job.haulingWorkers[tKey] > 0) {
                            job.haulingWorkers[hKey] = (job.haulingWorkers[hKey] || 0) + job.haulingWorkers[tKey];
                            delete job.haulingWorkers[tKey];
                        }
                    }
                }
            }
            // Move any non-permanent roster_posts / workplace_anchors for `t`
            const tPermStations = new Set([
                ...staffing.filter(([, m]) => m === t).map(([b]) => b),
                ...coinItems.filter(s => s.status === 'producing' && RESIDENT_FACILITIES.has(s.facility) && s.crew === t)
                    .flatMap(s => [s.facility, `recipe:${s.item_name}`]),
            ]);
            for (let i = rosterPosts.length - 1; i >= 0; i--) {
                const [st, mem, cnt] = rosterPosts[i];
                if (mem !== t || tPermStations.has(st)) continue;
                rosterPosts.splice(i, 1);
                const dst = rosterPosts.find(([es, em]) => es === st && em === u);
                if (dst) dst[2] += cnt;
                else rosterPosts.push([st, u, cnt]);
            }
            const tPerm = permCount(t);
            const tAnchorIdx = workplaceAnchors.findIndex(([m]) => m === t);
            if (tAnchorIdx >= 0 && workplaceAnchors[tAnchorIdx][1] > tPerm + 1e-6) {
                const moveA = workplaceAnchors[tAnchorIdx][1] - tPerm;
                if (tPerm <= 1e-6) workplaceAnchors.splice(tAnchorIdx, 1);
                else workplaceAnchors[tAnchorIdx][1] = tPerm;
                const dstA = workplaceAnchors.find(([m]) => m === u);
                if (dstA) dstA[1] += moveA;
                else workplaceAnchors.push([u, moveA]);
            }
            workload[t] = tPerm;
            workload[u] = (workload[u] || 0) + addedNonHaul;
            changed = true;
        }
    }

    const activeOwnedCounts = userRoster.map((m, i) => (
        isRareEntry(m) ? (m.count || 0) : deployedOf(i)
    ));
    if (!changed) {
        return {
            ...plan,
            suggested_templates: { ...tplMap },
            active_owned_counts: activeOwnedCounts,
        };
    }
    return {
        ...plan,
        staffing,
        coin_items: coinItems,
        roster_posts: rosterPosts,
        workplace_anchors: workplaceAnchors,
        roster_routes: rosterRoutes,
        hauling_staffing: haulingStaffing,
        ...(deliveryAssignments ? { delivery_assignments: deliveryAssignments } : {}),
        crop_assignments: cropAssignments,
        movement_staffing: movementStaffing,
        mobile_work: mobileWork,
        fixed_site_jobs: fixedSiteJobs,
        schedule_sources: scheduleSources,
        ...(recipeSchedule ? { recipe_schedule: recipeSchedule } : {}),
        roster_workload: workload,
        suggested_templates: { ...tplMap },
        active_owned_counts: activeOwnedCounts,
    };
}
