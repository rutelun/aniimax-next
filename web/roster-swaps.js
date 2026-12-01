import {FACILITIES, PERSONALITY_PAIRS} from './facility-config.js';
import {MAX_GROWER_OUTSIDE} from './recurring-crops.js';
import {buildReactiveDispatch, measuredDispatchWork} from './reactive-dispatch.js';
import {cropPeakInput, keepsGrowerAvailability, selectCropPeakTeam} from './crop-peaks.js';
import {fixedPosts, plot} from './roster-fixed-posts.js';
import {fitAssignments, fitAssignmentsAsync} from './roster-swap-model.js';

const productionKey = r => r.facility + '|' + r.name + '|Production';
const can = (m, ability, level) => (m?.abilities?.[ability] ?? 0) >= level;
const RESIDENT_FACILITIES = new Set(FACILITIES.filter(f => f.category === 'Aniimo Materials').map(f => f.name));
const MAX_CONSOLIDATE_MEMBER_LOAD = 0.65;
const MAX_CONSOLIDATE_COMBINED_LOAD = 0.85;
const MAX_SAFE_CONSOLIDATE_PEAK = 0.90;
const EPS = 1e-6;

export function allowedForm(fromPrismana, toPrismana) {
    return fromPrismana || !toPrismana;
}

const LEGENDARY_IDS = new Set(['irisalis', 'somniwing']);

export function isPrismanaEntry(entry) {
    return Boolean(
        entry?.prismana ||
        entry?.id?.includes('prismana') ||
        entry?.catalogId?.includes('prismana') ||
        /\bprismana\b/i.test(entry?.form ?? '') ||
        /\bprismana\b/i.test(entry?.name ?? '')
    );
}

export function isLegendaryEntry(entry) {
    return Boolean(
        entry?.legendary ||
        LEGENDARY_IDS.has(entry?.id) ||
        LEGENDARY_IDS.has(entry?.catalogId) ||
        /^(irisalis|somniwing)\b/i.test(entry?.name ?? '')
    );
}

export function isRareEntry(entry) {
    return isPrismanaEntry(entry) || isLegendaryEntry(entry);
}

const formDisplayName = entry => entry.form ? `${entry.name} (${entry.form})` : entry.name;

export function profileKey(abilities, family = null) {
    const sorted = Object.entries(abilities ?? {})
        .filter(([, lv]) => lv > 0)
        .sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify([sorted, family || null]);
}

function memberUsage(members, final, posts) {
    const busy = final.roster_workload ?? [];
    const ownedLen = members.length;
    const used = [];
    const unused = [];
    for (let i = 0; i < ownedLen; i++) {
        const count = members[i]?.count ?? 0;
        const occ = posts.occupied.get(i) ?? 0;
        const b = busy[i] ?? 0;
        const u = Math.min(count, Math.max(occ, b > EPS ? Math.ceil(b - EPS) : 0));
        used[i] = u;
        unused[i] = Math.max(0, count - u);
    }
    return { used, unused };
}

function planHeadcount(plan, ownedMembers) {
    const busy = plan.roster_workload ?? [];
    const posts = fixedPosts(plan);
    let ownedWorking = 0;
    let assumedWorking = 0;
    const ownedLen = ownedMembers.length;
    const usedByMember = [];
    for (let i = 0; i < ownedLen; i++) {
        const count = ownedMembers[i]?.count ?? 0;
        const occ = posts.occupied.get(i) ?? 0;
        const b = busy[i] ?? 0;
        const u = Math.min(count, Math.max(occ, b > EPS ? Math.ceil(b - EPS) : 0));
        usedByMember[i] = u;
        ownedWorking += u;
    }
    for (const [id] of plan.assumed_aniimo ?? []) {
        const occ = posts.occupied.get(id) ?? 0;
        const b = busy[id] ?? 0;
        assumedWorking += Math.max(occ, b > EPS ? Math.ceil(b - EPS) : 0);
    }
    return { working: ownedWorking + assumedWorking, ownedWorking, assumedWorking, usedByMember };
}

// Group catalog entries by exact (abilities, family) profile.
// Prismana toggle rule:
//   - includePrismana = true: all catalog profiles allowed.
//   - includePrismana = false: non-Prismana profiles allowed, plus an already-owned
//     unused Prismana (without ever adding a new copy of an already-used Prismana).
export function catalogProfiles(catalog, rosterMembers = [], { final = null, posts = null, includePrismana = true } = {}) {
    const usage = final && posts ? memberUsage(rosterMembers, final, posts) : {
        used: rosterMembers.map(m => m.count ?? 0),
        unused: rosterMembers.map(() => 0),
    };
    const ownedByKey = new Map();
    rosterMembers.forEach((m, id) => {
        const key = profileKey(m.abilities, m.family);
        if (!ownedByKey.has(key)) ownedByKey.set(key, []);
        ownedByKey.get(key).push(id);
    });

    const groups = new Map();
    for (const entry of catalog ?? []) {
        if (!entry?.abilities) continue;
        const key = profileKey(entry.abilities, entry.family);
        if (!groups.has(key)) groups.set(key, { key, abilities: entry.abilities, family: entry.family || null, entries: [] });
        groups.get(key).entries.push(entry);
    }

    const profiles = [];
    let skippedPrismana = 0;
    const entryOrder = (a, b) =>
        Number(isPrismanaEntry(a)) - Number(isPrismanaEntry(b))
        || Number(isLegendaryEntry(a)) - Number(isLegendaryEntry(b))
        || Number(Boolean(a.form)) - Number(Boolean(b.form))
        || a.name.localeCompare(b.name)
        || (a.form ?? '').localeCompare(b.form ?? '');

    for (const group of groups.values()) {
        group.entries.sort(entryOrder);
        const prismanaOnly = group.entries.every(isPrismanaEntry);
        const rareOnly = group.entries.every(isRareEntry);
        const owned = ownedByKey.get(group.key) ?? [];
        const ownedUnused = owned.filter(id => usage.unused[id] > 0);
        if (rareOnly && !includePrismana) {
            if (!ownedUnused.length) {
                skippedPrismana++;
                continue;
            }
        }
        const visible = includePrismana || rareOnly
            ? group.entries
            : group.entries.filter(e => !isRareEntry(e));
        const primary = visible[0] ?? group.entries[0];
        profiles.push({
            key: group.key,
            abilities: group.abilities,
            family: group.family,
            prismana: prismanaOnly,
            legendary: group.entries.every(isLegendaryEntry),
            catalogId: primary.id,
            name: formDisplayName(primary),
            equivalents: visible.slice(1).map(e => ({ id: e.id, name: formDisplayName(e), prismana: isPrismanaEntry(e) })),
            owned,
            ownedUnused,
            useOwnedUnused: rareOnly && !includePrismana ? ownedUnused[0] : null,
        });
    }
    return { profiles, skippedPrismana, usage };
}

function profileTraits(profile, input, final, recipes, basePersonalities = []) {
    const byKey = new Map(recipes.map(r => [productionKey(r), r]));
    const weights = new Map();
    for (const s of final.coin_items ?? []) {
        if (s.status !== 'producing' || !(s.busy_units > 0)) continue;
        const r = byKey.get(s.facility + '|' + s.item_name + '|Production');
        const trait = input.roster.personalities?.[s.facility];
        const minLevel = r?.raw_materials?.length ? 1 : r?.aniimo?.[1];
        if (!r?.aniimo || !trait || !can(profile, r.aniimo[0], minLevel) || (r.family && r.family !== profile.family)) continue;
        weights.set(trait, (weights.get(trait) ?? 0) + s.busy_units);
    }
    const result = [...(basePersonalities ?? []).filter(Boolean)];
    for (const { names } of PERSONALITY_PAIRS) {
        if (names.some(n => result.includes(n))) continue;
        const best = names.filter(n => weights.has(n)).sort((a, b) => weights.get(b) - weights.get(a))[0];
        if (best) result.push(best);
    }
    return result;
}

// For an extra copy, keep recorded traits and fill open pairs only when a
// compatible active production job rewards one of the two traits.
export function replacementTraits(input, final, recipes) {
    return input.roster.members.map(m => profileTraits(m, input, final, recipes, m.personalities));
}

function analyzeRoles(input, final, recipes, posts) {
    const members = input.roster.members;
    const totalLen = Math.max(
        members.length,
        (final.roster_workload ?? []).length,
        ...(final.assumed_aniimo ?? []).map(([id]) => id + 1)
    );
    const roles = Array.from({ length: totalLen }, () => []);
    const byRecipe = new Map(recipes.map(r => [`${r.facility}|${r.name}`, r]));
    const personalities = input.roster.personalities ?? {};
    const add = (member, ability, level, load, { facility = null, item = null, family = null, post = null, isPlotJob = false } = {}) => {
        if (member == null || !roles[member] || !ability || !(load > EPS)) return;
        const trait = facility && !isPlotJob && !post ? (personalities[facility] ?? null) : null;
        roles[member].push({ ability, level, load, facility, item, family: family || null, post, trait, isPlotJob });
    };

    const recordedCrewSteps = new Set();
    for (const step of final.coin_items ?? []) {
        if (step.status !== 'producing' || step.electric_level != null || step.crew == null) continue;
        const recipe = byRecipe.get(`${step.facility}|${step.item_name}`);
        if (!recipe?.aniimo) continue;
        const [ability, level] = recipe.aniimo;
        const load = RESIDENT_FACILITIES.has(step.facility) ? step.facility_count : (step.busy_units ?? step.facility_count);
        add(step.crew, ability, level, load, {
            facility: step.facility, item: step.item_name, family: recipe.family,
            post: RESIDENT_FACILITIES.has(step.facility) ? 'resident' : null,
        });
        recordedCrewSteps.add(`${step.crew}|${step.facility}|${step.item_name}`);
    }
    for (const route of final.roster_routes ?? []) {
        if (!(route.job_rate > EPS)) continue;
        const recipe = byRecipe.get(`${route.facility}|${route.item}`);
        if (!recipe) continue;
        const onPlot = plot(route.facility);
        const load = (route.jobs ?? []).reduce((s, [, w]) => s + w, 0) + (route.walking || 0);
        if (!onPlot && route.jobs?.some(([name]) => !name)) {
            if (!recordedCrewSteps.has(`${route.member}|${route.facility}|${route.item}`) && recipe.aniimo) {
                add(route.member, recipe.aniimo[0], recipe.aniimo[1], load, {
                    facility: route.facility, item: route.item, family: recipe.family,
                });
            }
        } else if (onPlot) {
            for (const [jobName, w] of route.jobs ?? []) {
                if (!(w > EPS)) continue;
                const match = (recipe.jobs ?? []).find(([name]) => name === jobName);
                if (match) add(route.member, match[1], match[2], w, { facility: route.facility, item: route.item, isPlotJob: true });
            }
        }
    }
    for (const [ability, level, member, load] of final.crop_assignments ?? []) {
        add(member, ability, level, load, { facility: 'Farmland', isPlotJob: true });
    }
    for (const [facility, member, count] of final.staffing ?? []) {
        const isPower = facility === 'Crackle Generator';
        const ability = isPower ? 'Lightning' : input.roster.environment?.[facility];
        add(member, ability, 1, count, { facility, post: isPower ? 'generator' : 'climate' });
    }
    for (const [member, load] of [...(final.delivery_assignments || final.hauling_staffing || []), ...(final.dedicated_delivery || [])]) {
        add(member, 'Hauling', 1, load, { post: 'hauling' });
    }

    // Aggregate per-member required abilities + outside-plot load
    const summary = roles.map((list, member) => {
        const required = new Map();
        const families = new Set();
        let plotLoad = 0;
        let outsideLoad = 0;
        let hasWorkshop = false;
        let hasGenerator = false;
        let hasClimate = false;
        const traits = new Map();
        for (const r of list) {
            required.set(r.ability, Math.max(required.get(r.ability) ?? 0, r.level));
            if (r.family) families.add(r.family);
            if (r.isPlotJob) plotLoad += r.load;
            else outsideLoad += r.load;
            if (!r.isPlotJob && !r.post) hasWorkshop = true;
            if (r.post === 'generator') hasGenerator = true;
            if (r.post === 'climate') hasClimate = true;
            if (r.trait) traits.set(r.trait, (traits.get(r.trait) ?? 0) + r.load);
        }
        return {
            member,
            roles: list,
            required,
            family: families.size === 1 ? [...families][0] : (families.size > 1 ? '__conflict__' : null),
            busy: final.roster_workload?.[member] ?? 0,
            occupied: posts.occupied.get(member) ?? 0,
            plotLoad,
            outsideLoad,
            hasWorkshop,
            hasGenerator,
            hasClimate,
            traits,
        };
    });
    return summary;
}

function mergeRequirements(summaries) {
    const required = new Map();
    let family = null;
    for (const s of summaries) {
        if (s.family === '__conflict__') return null;
        if (s.family) {
            if (family && family !== s.family) return null;
            family = s.family;
        }
        for (const [ability, level] of s.required) {
            required.set(ability, Math.max(required.get(ability) ?? 0, level));
        }
    }
    return { required, family };
}

function coversRequirements(profile, req) {
    if (!req) return false;
    if (req.family && profile.family !== req.family) return false;
    for (const [ability, level] of req.required) {
        if ((profile.abilities?.[ability] ?? 0) < level) return false;
    }
    return true;
}

// Pick Pareto-clean catalog profiles: prefer higher levels on needed abilities
// and FEWER extra abilities (which can cause reactive-dispatch interference).
export function pickCatalogCandidates(profiles, req, {
    forbiddenAbility = null,
    forbiddenLevel = 1,
    excludeKey = null,
    improveAbilities = null,
    maxCount = 4,
} = {}) {
    if (!req) return [];
    const needed = [...req.required.keys()];
    const neededSet = new Set(needed);
    const matching = profiles.filter(p => {
        if (excludeKey && p.key === excludeKey) return false;
        if (!coversRequirements(p, req)) return false;
        if (forbiddenAbility && (p.abilities?.[forbiddenAbility] ?? 0) >= forbiddenLevel) return false;
        return true;
    });
    if (!matching.length) return [];

    const extras = p => Object.entries(p.abilities).filter(([a, lv]) => lv > 0 && !neededSet.has(a));
    const dominates = (a, b) => {
        if (a.prismana && !b.prismana) return false;
        if (!req.family && a.family && !b.family) return false;
        for (const ab of needed) {
            if ((a.abilities[ab] ?? 0) < (b.abilities[ab] ?? 0)) return false;
        }
        const aExtra = extras(a);
        const bExtraMap = new Map(extras(b));
        for (const [ab] of aExtra) {
            if (!bExtraMap.has(ab)) return false;
        }
        const betterNeed = needed.some(ab => (a.abilities[ab] ?? 0) > (b.abilities[ab] ?? 0));
        const cleaner = aExtra.length < bExtraMap.size;
        const cheaperForm = !a.prismana && b.prismana;
        return betterNeed || cleaner || cheaperForm;
    };

    const frontier = matching.filter((p, i) => !matching.some((other, j) => j !== i && dominates(other, p)));
    const imp = improveAbilities ?? needed;
    const impSum = p => imp.reduce((s, a) => s + (p.abilities[a] ?? 0), 0);
    const extraCount = p => extras(p).length;

    const picked = [];
    const take = list => {
        for (const p of list) {
            if (picked.length >= maxCount) break;
            if (!picked.includes(p)) picked.push(p);
        }
    };
    // 1. Cleanest (fewest extra abilities, highest needed levels)
    take([...frontier].sort((a, b) => extraCount(a) - extraCount(b) || impSum(b) - impSum(a) || Number(a.prismana) - Number(b.prismana) || a.name.localeCompare(b.name)).slice(0, 2));
    // 2. Strongest on needed abilities (e.g. Lv.4 Prismana or multi-skill upgrade)
    take([...frontier].sort((a, b) => impSum(b) - impSum(a) || extraCount(a) - extraCount(b) || Number(a.prismana) - Number(b.prismana) || a.name.localeCompare(b.name)).slice(0, 2));
    // 3. Best non-Prismana if not yet included
    take(frontier.filter(p => !p.prismana).sort((a, b) => impSum(b) - impSum(a) || extraCount(a) - extraCount(b)).slice(0, 1));
    // 4. Clean hauling-capable variant if any
    take(frontier.filter(p => (p.abilities.Hauling ?? 0) > 0 && !neededSet.has('Hauling')).sort((a, b) => extraCount(a) - extraCount(b) || impSum(b) - impSum(a)).slice(0, 1));
    return picked.slice(0, maxCount);
}

function replacements(from, roster, ability, level, prismana) {
    const old = roster[from];
    const other = Object.entries(old.abilities).filter(([a]) => a !== ability);
    const score = m => other.reduce((n, [a, l]) => n + Math.min(l, m.abilities[a] ?? 0), 0);
    const candidates = roster.map((m, id) => ({ m, id, score: score(m) }))
        .filter(({ m, id }) => allowedForm(prismana[from], prismana[id]) && !can(m, ability, level))
        .sort((a, b) => b.score - a.score || a.id - b.id);
    return candidates.map(c => c.id);
}

// Preserved legacy export for existing unit tests and direct interference proposals.
export function swapProposals(rows, input, final, recipes, prismana) {
    const proposals = new Map(), posts = fixedPosts(final), roster = input.roster.members;
    const byKey = new Map(recipes.map(r => [productionKey(r), r]));
    for (const row of rows) {
        if (!Object.values(row.fits).some(f => f.status === 'Optimal' && Math.round(f.hour - final.rate_per_second * 3600) > 0)) continue;
        const recipe = byKey.get(row.key);
        if (!recipe?.aniimo) continue;
        const [ability, recLevel] = recipe.aniimo;
        const level = recipe.raw_materials?.length ? 1 : recLevel;
        roster.forEach((old, from) => {
            const occupied = posts.occupied.get(from) ?? 0;
            if (from === row.member || !can(old, ability, level) || old.count <= occupied) return;
            proposals.set(from + '|null', { from, to: null });
            for (const to of replacements(from, roster, ability, level, prismana))
                proposals.set(from + '|' + to, { from, to });
        });
    }
    return [...proposals.values()];
}

function targetSpecFromProfile(profile) {
    if (!profile) return null;
    return {
        catalogId: profile.catalogId,
        name: profile.name,
        abilities: profile.abilities,
        family: profile.family,
        prismana: profile.prismana,
        equivalents: profile.equivalents,
        useOwnedUnused: profile.useOwnedUnused ?? null,
        key: profile.key,
    };
}

function proposalKey(p) {
    const rem = [...p.remove].sort((a, b) => a - b).join(',');
    const add = p.add ? (p.add.useOwnedUnused != null ? 'owned:' + p.add.useOwnedUnused : p.add.key) : 'null';
    return `${rem}->${add}`;
}

// Build proposals across all 4 swap classes:
//   1. De-interference (shared partial workshops)
//   2. Slot consolidation (N->0 drop redundant, N->1 merge into catalog universal)
//   3. Bottleneck upgrades (1->1 from catalog, unlocking from's fixed post)
//   4. Assumed / Unassigned fills (0->1 or idle->1 from catalog)
export function buildAllProposals(rows, input, final, recipes, catalog, { includePrismana = true } = {}) {
    const posts = fixedPosts(final);
    const members = input.roster.members;
    const { profiles, skippedPrismana, usage } = catalogProfiles(catalog, members, { final, posts, includePrismana });
    const summaries = analyzeRoles(input, final, recipes, posts);
    const byKey = new Map(recipes.map(r => [productionKey(r), r]));
    const proposals = new Map();
    const register = proposal => {
        const key = proposalKey(proposal);
        if (!proposals.has(key)) proposals.set(key, proposal);
    };

    // --- Class 1: De-interference (shared partial production jobs) ---
    for (const row of rows ?? []) {
        if (!Object.values(row.fits).some(f => f.status === 'Optimal' && Math.round(f.hour - final.rate_per_second * 3600) > 0)) continue;
        const recipe = byKey.get(row.key);
        if (!recipe?.aniimo) continue;
        const [ability, recLevel] = recipe.aniimo;
        const level = recipe.raw_materials?.length ? 1 : recLevel;
        members.forEach((old, from) => {
            const occupied = posts.occupied.get(from) ?? 0;
            if (from === row.member || !can(old, ability, level) || old.count <= occupied) return;
            register({
                kind: 'interference',
                remove: [from],
                add: null,
                unlockPosts: [],
                reason: { type: 'interference', facility: recipe.facility, item: recipe.name, ability },
            });
            // Keep all OTHER active roles of `from` while dropping the interfering ability.
            const otherReq = new Map();
            for (const [a, lv] of summaries[from].required) {
                if (a !== ability) otherReq.set(a, lv);
            }
            const req = { required: otherReq, family: otherReq.has('Leisure') ? summaries[from].family : null };
            const targets = otherReq.size > 0
                ? pickCatalogCandidates(profiles, req, { forbiddenAbility: ability, forbiddenLevel: level, maxCount: 3 })
                : [];
            for (const profile of targets) {
                register({
                    kind: 'interference',
                    remove: [from],
                    add: targetSpecFromProfile(profile),
                    unlockPosts: [],
                    reason: { type: 'interference', facility: recipe.facility, item: recipe.name, ability },
                });
            }
        });
    }

    // --- Class 2: Slot consolidation (N->0 and N->1 for lightly loaded mobile workers) ---
    const lightWorkers = [];
    for (let i = 0; i < members.length; i++) {
        if (final.suggested_templates?.[i]) continue;
        const s = summaries[i];
        if (s.occupied > 0 || !(s.busy > EPS) || s.busy > MAX_CONSOLIDATE_MEMBER_LOAD) continue;
        if (usage.used[i] !== 1 || usage.unused[i] > 0) continue;
        if (s.required.size === 0) continue;
        lightWorkers.push(s);
    }

    // 2A: Drop 1 redundant light worker (1->0) if another ALREADY-ACTIVE owned member covers its roles
    const canRemainingCover = (removedSet, req) => {
        for (let k = 0; k < members.length; k++) {
            const remainingActive = usage.used[k] - (removedSet.has(k) ? 1 : 0);
            if (remainingActive <= 0) continue;
            if (coversRequirements(members[k], req)) return true;
        }
        return false;
    };

    for (const w of lightWorkers) {
        const req = mergeRequirements([w]);
        if (canRemainingCover(new Set([w.member]), req)) {
            register({
                kind: 'consolidate',
                remove: [w.member],
                add: null,
                unlockPosts: [],
                reason: { type: 'consolidate_drop', abilities: [...req.required.keys()] },
            });
        }
    }

    // 2B: Pairs (and crop triples) of light workers -> drop all (N->0) or merge into 1 catalog profile (N->1)
    for (let a = 0; a < lightWorkers.length; a++) {
        for (let b = a + 1; b < lightWorkers.length; b++) {
            const wa = lightWorkers[a], wb = lightWorkers[b];
            if (wa.busy + wb.busy > MAX_CONSOLIDATE_COMBINED_LOAD) continue;
            const req = mergeRequirements([wa, wb]);
            if (!req) continue;
            const remSet = new Set([wa.member, wb.member]);
            if (canRemainingCover(remSet, req)) {
                register({
                    kind: 'consolidate',
                    remove: [wa.member, wb.member],
                    add: null,
                    unlockPosts: [],
                    reason: { type: 'consolidate_drop', abilities: [...req.required.keys()] },
                });
            }
            const remKeys = new Set([profileKey(members[wa.member].abilities, members[wa.member].family),
                profileKey(members[wb.member].abilities, members[wb.member].family)]);
            const candidates = pickCatalogCandidates(profiles, req, { maxCount: 2 })
                .filter(profile => !remKeys.has(profile.key));
            for (const profile of candidates) {
                register({
                    kind: 'consolidate',
                    remove: [wa.member, wb.member],
                    add: targetSpecFromProfile(profile),
                    unlockPosts: [],
                    reason: { type: 'consolidate_merge', abilities: [...req.required.keys()] },
                });
            }
        }
    }

    // Triples among pure/mostly-plot light workers (e.g., Panpanta + Irisal + Glameep -> 1 universal)
    const plotLight = lightWorkers.filter(w => w.plotLoad > EPS && w.outsideLoad <= MAX_GROWER_OUTSIDE + 0.05).slice(0, 6);
    for (let a = 0; a < plotLight.length; a++) {
        for (let b = a + 1; b < plotLight.length; b++) {
            for (let c = b + 1; c < plotLight.length; c++) {
                const group = [plotLight[a], plotLight[b], plotLight[c]];
                if (group.reduce((s, w) => s + w.busy, 0) > MAX_CONSOLIDATE_COMBINED_LOAD) continue;
                const req = mergeRequirements(group);
                if (!req) continue;
                const remKeys = new Set(group.map(w => profileKey(members[w.member].abilities, members[w.member].family)));
                const candidates = pickCatalogCandidates(profiles, req, { maxCount: 2 })
                    .filter(profile => !remKeys.has(profile.key));
                for (const profile of candidates) {
                    register({
                        kind: 'consolidate',
                        remove: group.map(w => w.member),
                        add: targetSpecFromProfile(profile),
                        unlockPosts: [],
                        reason: { type: 'consolidate_merge', abilities: [...req.required.keys()] },
                    });
                }
            }
        }
    }

    // --- Class 3: Bottleneck upgrades (1->1 from catalog, unlocking `from`'s fixed post) ---
    const watts = level => final.generator_watts_by_lightning?.[level - 1] ?? null;
    const bottlenecks = [];
    for (let i = 0; i < members.length; i++) {
        const m = members[i];
        const s = summaries[i];
        if (!(s.busy > 0.25 || s.occupied > 0) || !s.required.size) continue;
        // Skip pure climate posts (heat/cooling/sunlamp don't scale with ability level)
        const nonClimateRoles = s.roles.filter(r => r.post !== 'climate');
        if (!nonClimateRoles.length) continue;
        const improveAbilities = [];
        let headroom = 0;
        for (const [ability] of s.required) {
            const cur = m.abilities?.[ability] ?? 0;
            const roleLoad = nonClimateRoles.filter(r => r.ability === ability).reduce((sum, r) => sum + r.load, 0);
            if (!(roleLoad > EPS)) continue;
            if (s.hasGenerator && ability === 'Lightning') {
                const wCur = watts(cur), wMax = watts(4);
                if (cur < 4 && (wCur == null || wMax == null || wMax > wCur)) {
                    improveAbilities.push(ability);
                    headroom += roleLoad * 0.5;
                }
            } else if (cur < 4) {
                improveAbilities.push(ability);
                headroom += roleLoad * (4 - cur) * 0.25;
            }
        }
        const missingTraitLoad = [...s.traits.entries()]
            .filter(([t]) => !(m.personalities ?? []).includes(t))
            .reduce((sum, [, w]) => sum + w, 0);
        headroom += missingTraitLoad * 0.2;
        if (headroom > EPS) {
            bottlenecks.push({ member: i, summary: s, improveAbilities, missingTraitLoad, headroom });
        }
    }
    bottlenecks.sort((a, b) => b.headroom - a.headroom || b.summary.busy - a.summary.busy || a.member - b.member);

    for (const b of bottlenecks.slice(0, 8)) {
        const m = members[b.member];
        const req = mergeRequirements([b.summary]);
        if (!req) continue;
        const ownKey = profileKey(m.abilities, m.family);
        // Require strictly better level on at least one active bottleneck ability for a different profile
        const upgradedProfiles = profiles.filter(p => {
            if (p.key === ownKey) return false;
            if (!coversRequirements(p, req)) return false;
            return b.improveAbilities.some(a => (p.abilities[a] ?? 0) > (m.abilities?.[a] ?? 0));
        });
        const picked = pickCatalogCandidates(upgradedProfiles, req, {
            improveAbilities: b.improveAbilities,
            maxCount: 2,
        });
        for (const profile of picked) {
            register({
                kind: 'upgrade',
                remove: [b.member],
                add: targetSpecFromProfile(profile),
                unlockPosts: [b.member],
                reason: {
                    type: 'upgrade',
                    abilities: b.improveAbilities,
                    facility: b.summary.roles.find(r => r.facility)?.facility ?? null,
                },
            });
        }
    }

    // --- Class 4: Fill active assumed_aniimo reserves (0->1 from catalog) ---
    const activeReserves = (final.assumed_aniimo ?? [])
        .map(([id, ability, level, , family]) => ({ id, ability, level, family: family || null, busy: final.roster_workload?.[id] ?? 0 }))
        .filter(r => r.busy > EPS)
        .sort((a, b) => b.busy - a.busy || a.id - b.id);

    for (const res of activeReserves.slice(0, 6)) {
        const req = { required: new Map([[res.ability, res.level]]), family: res.family };
        const allPicked = pickCatalogCandidates(profiles, req, {
            improveAbilities: [res.ability],
            maxCount: 3,
        }).filter(p => p.useOwnedUnused == null);
        // Keep at most 1 cleanest same-level fill + 1 best higher-level upgrade per reserve.
        const picked = [];
        const higher = allPicked.find(p => (p.abilities[res.ability] ?? 0) > res.level);
        const sameClean = allPicked.find(p => (p.abilities[res.ability] ?? 0) === res.level);
        if (higher) picked.push(higher);
        if (sameClean && (!higher || higher.prismana)) picked.push(sameClean);
        for (const profile of picked) {
            register({
                kind: 'fill',
                remove: [],
                add: targetSpecFromProfile(profile),
                unlockPosts: [res.id],
                reason: { type: 'fill_assumed', ability: res.ability, level: res.level, family: res.family },
            });
        }
    }

    return { proposals: [...proposals.values()], skippedPrismana, usage, summaries };
}

// Supports both legacy `[{ from, to }]` and new `{ remove: number[], add: target | null }`.
// When `activeCounts` is provided (for slot consolidation), untouched benched copies stay benched
// so reactive dispatch doesn't draft Unassigned Aniimo onto the homeland during the check.
export function swappedTeam(input, final, changes, traits, { activeCounts = null } = {}) {
    const members = input.roster.members.map((m, i) => ({
        ...m,
        count: activeCounts ? Math.min(m.count, activeCounts[i] ?? 0) : m.count,
    }));
    const oldLen = members.length;
    let addedIndex = null;
    let shift = 0;

    const list = Array.isArray(changes) ? changes : [changes];
    for (const change of list) {
        if ('remove' in change) {
            const remove = change.remove ?? [];
            const add = change.add ?? null;
            if (add?.useOwnedUnused != null) {
                for (const idx of remove) {
                    members[idx] = { ...members[idx], count: Math.max(0, members[idx].count - 1) };
                }
                addedIndex = add.useOwnedUnused;
                const origCount = input.roster.members[addedIndex]?.count ?? 1;
                members[addedIndex] = {
                    ...members[addedIndex],
                    count: Math.max(members[addedIndex].count, Math.min(origCount, (activeCounts?.[addedIndex] ?? 0) + 1)),
                    ...(Array.isArray(traits) ? { personalities: traits } : {}),
                };
                continue;
            }
            const counts = new Map();
            for (const idx of remove) counts.set(idx, (counts.get(idx) ?? 0) + 1);
            const reuseSlot = add != null
                ? remove.find(idx => members[idx]?.count === 1 && counts.get(idx) === 1) ?? null
                : null;
            for (const idx of remove) {
                if (idx === reuseSlot) continue;
                members[idx] = { ...members[idx], count: Math.max(0, members[idx].count - 1) };
            }
            if (add != null) {
                const nextMember = {
                    count: 1,
                    abilities: { ...add.abilities },
                    family: add.family ?? null,
                    personalities: Array.isArray(traits) ? traits : (add.personalities ?? []),
                };
                if (reuseSlot != null) {
                    members[reuseSlot] = nextMember;
                    addedIndex = reuseSlot;
                } else {
                    addedIndex = members.length;
                    members.push(nextMember);
                    shift = members.length - oldLen;
                }
            }
        } else {
            const { from, to } = change;
            if (to == null) {
                members[from] = { ...members[from], count: Math.max(0, members[from].count - 1) };
            } else if (members[from].count === 1) {
                members[from] = { ...input.roster.members[to], count: 1, personalities: traits?.[to] ?? input.roster.members[to].personalities };
            } else {
                members[from] = { ...members[from], count: Math.max(0, members[from].count - 1) };
                members[to] = { ...members[to], count: members[to].count + 1 };
            }
        }
    }

    const expanded = [...members];
    for (const [id, ability, level, count, family] of final.assumed_aniimo ?? []) {
        expanded[id + shift] = { count, abilities: { [ability]: level }, family, assumed: true, personalities: [] };
    }
    return { members, expanded, addedIndex, shift, oldLen };
}

// Only retain existing measured shares for jobs whose eligible workers and speeds
// did not change. Full posts keep their actual operators unless unlocked for this swap.
function newPolicy(scenario, change, recipes, team, posts, plan, skipPosts, firstPass) {
    const { input, map } = scenario;
    const { shift, oldLen, addedIndex } = team;
    const previous = {};
    for (const [key, entries] of Object.entries(input.roster.dispatch ?? {})) {
        previous[key] = shift > 0
            ? entries.map(e => e.member >= oldLen ? { ...e, member: e.member + shift } : e)
            : entries;
    }

    const touched = new Set();
    for (const idx of change.remove ?? []) touched.add(idx);
    if (change.from != null) touched.add(change.from);
    if (change.to != null && input.roster.members[change.from]?.count > 1) touched.add(change.to);
    if (addedIndex != null) touched.add(addedIndex);
    for (const idx of skipPosts ?? []) touched.add(idx >= oldLen ? idx + shift : idx);

    for (const r of recipes) {
        const jobs = [
            ...(r.aniimo ? [['Production', r.aniimo[0], r.raw_materials?.length ? 1 : r.aniimo[1]]] : []),
            ...(r.jobs ?? []).map(([, a, l]) => [a, a, l]),
            ['Hauling', 'Hauling', 1],
        ];
        for (const [role, ability, level] of jobs) {
            const key = r.facility + '|' + r.name + '|' + role;
            if ([...touched].some(idx => {
                const origIdx = shift > 0 && idx >= oldLen + shift ? idx - shift : (shift > 0 && idx === addedIndex ? -1 : idx);
                const a = origIdx >= 0 ? (input.roster.members[origIdx] ?? null) : null;
                const b = team.expanded[idx] ?? null;
                return (can(a, ability, level) || can(b, ability, level)) && (
                    a?.count !== b?.count ||
                    a?.abilities?.[ability] !== b?.abilities?.[ability] ||
                    a?.family !== b?.family ||
                    (a?.personalities ?? []).includes(input.roster.personalities?.[r.facility]) !==
                    (b?.personalities ?? []).includes(input.roster.personalities?.[r.facility])
                );
            })) delete previous[key];
        }
    }

    const permanent = team.expanded.map((_, i) => {
        if (shift > 0 && i === addedIndex) return 0;
        const orig = shift > 0 && i >= oldLen + shift ? i - shift : i;
        if (skipPosts?.has(orig)) return 0;
        return posts.occupied.get(orig) ?? 0;
    });

    let busy = plan.roster_workload ?? [];
    let routes = plan.roster_routes ?? [];
    if (firstPass) {
        busy = team.expanded.map((_, i) => {
            if (i === addedIndex) return 0;
            const orig = shift > 0 && i >= oldLen + shift ? i - shift : i;
            if (skipPosts?.has(orig)) return 0;
            return plan.roster_workload?.[orig] ?? 0;
        });
        routes = (plan.roster_routes ?? [])
            .filter(r => !skipPosts?.has(r.member))
            .map(r => shift > 0 && r.member >= oldLen ? { ...r, member: r.member + shift } : r)
            .filter(r => r.member !== addedIndex);
    }

    const policy = buildReactiveDispatch({ layout: map, recipes, members: team.expanded, permanent, busy, routes, previous });
    for (const [key, group] of posts.locked) {
        if ([...group.keys()].some(m => skipPosts?.has(m))) continue;
        if (input.roster.dispatch[key]) {
            policy[key] = shift > 0
                ? input.roster.dispatch[key].map(e => e.member >= oldLen ? { ...e, member: e.member + shift } : e)
                : input.roster.dispatch[key];
        }
    }
    return policy;
}

export function neededSwapTraits(fullTraits, evaluate, targetHour, tolerance = 0.5) {
    const candidates = [...new Set((fullTraits ?? []).filter(Boolean))];
    if (!candidates.length) return [];
    const bare = evaluate([]);
    if (bare != null && bare >= targetHour - tolerance) return [];
    let kept = candidates;
    for (const trait of candidates) {
        const trial = kept.filter(t => t !== trait);
        const hour = evaluate(trial);
        if (hour != null && hour >= targetHour - tolerance) kept = trial;
    }
    return kept;
}

function cropPeakSafety(plan, team, dispatch, map, recipes, basePeaks) {
    if (!map || !basePeaks || !Number.isFinite(basePeaks.completion)) return true;
    const posts = fixedPosts(plan);
    const members = team.expanded.map(m => ({ ...m }));
    for (const [id, ability, level, count, family] of plan.assumed_aniimo ?? []) {
        if (!members[id]) members[id] = { count, family: family ?? null, abilities: { [ability]: level }, assumed: true };
    }
    const busy = plan.roster_workload ?? [];
    while (members.length < busy.length) members.push({ count: 0, abilities: {}, assumed: true });
    const permanent = members.map((_, i) => posts.occupied.get(i) ?? 0);
    const measured = measuredDispatchWork(plan, dispatch, recipes);
    const peaks = selectCropPeakTeam(cropPeakInput({
        layout: map,
        recipes,
        members,
        busy,
        permanent,
        routes: plan.roster_routes ?? [],
        delivery: measured.delivery,
    }));
    if (!keepsGrowerAvailability(peaks.growerOutsideLoad, basePeaks.growerOutsideLoad)) return false;
    if (!(peaks.completion < basePeaks.targetSeconds || peaks.completion <= basePeaks.completion + 1e-8)) return false;
    if (basePeaks.recurring && Number.isFinite(basePeaks.p95TargetSeconds) && Number.isFinite(basePeaks.p95) && Number.isFinite(peaks.p95)
        && !(peaks.p95 < basePeaks.p95TargetSeconds || peaks.p95 <= basePeaks.p95 + 1e-8)) return false;
    // Reject if crop peak simulation had to wake extra support copies beyond mean staffing.
    const { shift = 0, oldLen = 0, addedIndex = null } = team;
    if (peaks.counts.some((c, i) => {
        if (c <= (peaks.baseCounts?.[i] ?? c)) return false;
        const orig = shift > 0 && i >= oldLen + shift ? i - shift : (shift > 0 && i === addedIndex ? -1 : i);
        const baseC = orig >= 0 ? (basePeaks.counts?.[orig] ?? 0) : 0;
        return c > baseC;
    })) return false;
    return true;
}

function consolidationSafety(plan, team, input, recipes, baseSummaries, { map = null, dispatch = null, basePeaks = null } = {}) {
    const posts = fixedPosts(plan);
    const summaries = analyzeRoles(input, plan, recipes, posts);
    let peakLoad = 0;
    for (let i = 0; i < team.members.length; i++) {
        const count = team.members[i]?.count ?? 0;
        if (count <= 0) continue;
        const s = summaries[i];
        if (!s || !(s.busy > EPS)) continue;
        const perCopy = s.busy / count;
        if (s.occupied === 0 && perCopy > peakLoad) peakLoad = perCopy;
        // For any crop worker, ensure consolidation didn't overload or push outside workshop load above safe limit.
        if (s.plotLoad > EPS) {
            const prevOutside = baseSummaries[i]?.outsideLoad ?? 0;
            if (perCopy > MAX_SAFE_CONSOLIDATE_PEAK) return { ok: false, cropOk: false, peakLoad: perCopy };
            if (s.outsideLoad > Math.max(MAX_GROWER_OUTSIDE + 0.05, prevOutside + 0.02)) {
                return { ok: false, cropOk: false, peakLoad: perCopy };
            }
        }
    }
    const cropOk = dispatch ? cropPeakSafety(plan, team, dispatch, map, recipes, basePeaks) : true;
    return { ok: cropOk && peakLoad <= MAX_SAFE_CONSOLIDATE_PEAK, cropOk, peakLoad };
}

export async function neededSwapTraitsAsync(fullTraits, evaluate, targetHour, tolerance = 0.5) {
    const candidates = [...new Set((fullTraits ?? []).filter(Boolean))];
    if (!candidates.length) return [];
    const bare = await evaluate([]);
    if (bare != null && bare >= targetHour - tolerance) return [];
    let kept = candidates;
    for (const trait of candidates) {
        const trial = kept.filter(t => t !== trait);
        const hour = await evaluate(trial);
        if (hour != null && hour >= targetHour - tolerance) kept = trial;
    }
    return kept;
}

function activeTraitsOnAdded(res, input) {
    const addedId = res.team.addedIndex;
    const activeTraits = new Set();
    for (const step of res.plan.coin_items ?? []) {
        if (step.status !== 'producing' || step.electric_level != null || step.crew !== addedId) continue;
        const t = input.roster.personalities?.[step.facility];
        if (t && res.candidateTraits.includes(t)) activeTraits.add(t);
    }
    for (const route of res.plan.roster_routes ?? []) {
        if (route.member !== addedId || !(route.job_rate > EPS) || plot(route.facility)) continue;
        const t = input.roster.personalities?.[route.facility];
        if (t && res.candidateTraits.includes(t)) activeTraits.add(t);
    }
    return [...activeTraits];
}

function buildSwapRow(change, res, outcome, needed) {
    const target = change.add ? {
        catalogId: change.add.catalogId,
        name: change.add.name,
        prismana: change.add.prismana,
        equivalents: change.add.equivalents ?? [],
        ownedMember: change.add.useOwnedUnused ?? change.add.ownedMember ?? null,
        useOwnedUnused: change.add.useOwnedUnused ?? null,
        key: change.add.key,
    } : null;
    return {
        kind: change.kind,
        from: change.remove.length === 1 ? change.remove[0] : (change.remove[0] ?? null),
        fromList: change.remove,
        to: change.legacyTo ?? target?.ownedMember ?? null,
        target,
        hour: res.hour,
        gain: outcome.gain,
        savedSlots: outcome.savedSlots,
        filledAssumed: outcome.filledAssumed,
        peakLoad: res.safety.peakLoad,
        traits: needed,
        reason: change.reason ?? null,
    };
}

function formatSwapReport(results, meta) {
    const dropByRem = new Map();
    for (const r of results) {
        if (!r.target) dropByRem.set([...r.fromList].sort((a, b) => a - b).join(','), r);
    }
    const filtered = results.filter(r => {
        if (r.target) {
            const drop = dropByRem.get([...r.fromList].sort((a, b) => a - b).join(','));
            if (drop && drop.gain >= r.gain - 1 && drop.savedSlots >= r.savedSlots) return false;
            if (r.fromList.length > 1) {
                const remSet = new Set(r.fromList);
                const simpler = results.some(other =>
                    other !== r &&
                    other.target?.key === r.target.key &&
                    other.fromList.length < r.fromList.length &&
                    other.fromList.every(id => remSet.has(id)) &&
                    other.gain >= r.gain - 1 &&
                    other.savedSlots >= r.savedSlots &&
                    other.filledAssumed >= r.filledAssumed
                );
                if (simpler) return false;
            }
        }
        return true;
    });
    const tier = r => Math.round(r.gain) > 0 ? 0 : (r.savedSlots > 0 ? 1 : 2);
    filtered.sort((a, b) =>
        tier(a) - tier(b)
        || (tier(a) === 0 ? b.gain - a.gain : 0)
        || b.savedSlots - a.savedSlots
        || b.filledAssumed - a.filledAssumed
        || b.gain - a.gain
        || (a.from ?? -1) - (b.from ?? -1)
    );
    return { ...meta, rows: filtered.slice(0, 16) };
}

function prepareScanContext(pkg, scenario, rows) {
    const { input, final, catalog = [], includePrismana = true } = scenario;
    const posts = fixedPosts(final);
    const recipes = JSON.parse(pkg.get_all_items()).map(r => ({ ...r, ingredients: r.raw_materials }));
    const traits = replacementTraits(input, final, recipes);
    const counts = final.continuous_site_counts;
    const savedHour = final.rate_per_second * 3600;
    const useCatalog = Array.isArray(catalog) && catalog.length > 0;
    const built = useCatalog
        ? buildAllProposals(rows, input, final, recipes, catalog, { includePrismana })
        : {
            proposals: swapProposals(rows, input, final, recipes, scenario.prismana ?? []).map(({ from, to }) => ({
                kind: 'interference',
                remove: [from],
                add: to == null ? null : {
                    catalogId: null,
                    name: null,
                    ownedMember: to,
                    abilities: input.roster.members[to].abilities,
                    family: input.roster.members[to].family ?? null,
                    prismana: Boolean(scenario.prismana?.[to]),
                    equivalents: [],
                    key: profileKey(input.roster.members[to].abilities, input.roster.members[to].family),
                },
                unlockPosts: [],
                legacyTo: to,
            })),
            skippedPrismana: 0,
            summaries: analyzeRoles(input, final, recipes, posts),
        };
    return {
        input, final, posts, recipes, traits, counts, savedHour, includePrismana,
        proposals: built.proposals,
        skippedPrismana: built.skippedPrismana,
        baseSummaries: built.summaries,
    };
}

function makeOutcomeMeasurer(input, baseline, baseHeadcount, noLossFloor) {
    const baseOwnedWorking = baseHeadcount.ownedWorking;
    const baseAssumed = baseHeadcount.assumedWorking;
    return function measureOutcome(change, res) {
        const gain = res.hour - baseline;
        const expectedSaved = Math.max(0, change.remove.length - (change.add ? 1 : 0));
        const remSet = new Set(change.remove);
        let wokeIdle = false;
        for (let i = 0; i < input.roster.members.length; i++) {
            if (remSet.has(i) || i === res.team.addedIndex) continue;
            if ((res.headcount.usedByMember[i] ?? 0) > (baseHeadcount.usedByMember[i] ?? 0)) {
                wokeIdle = true;
                break;
            }
        }
        const noExtraAssumed = res.headcount.assumedWorking <= baseAssumed;
        const structuralDrop = expectedSaved > 0 && !wokeIdle && noExtraAssumed
            && res.headcount.ownedWorking <= baseOwnedWorking - expectedSaved;
        const savedSlots = structuralDrop ? expectedSaved : 0;
        const filledAssumed = change.kind === 'fill' && res.headcount.assumedWorking <= baseAssumed - 1 ? 1 : 0;
        const isIncomeGain = Math.round(gain) > 0 && noExtraAssumed && res.safety.cropOk !== false;
        const isConsolidation = change.kind === 'consolidate' && savedSlots >= 1 && res.hour >= noLossFloor
            && noExtraAssumed && res.safety.ok;
        const isAssumedFill = change.kind === 'fill' && filledAssumed >= 1 && res.hour >= noLossFloor
            && res.safety.cropOk !== false;
        return { gain, savedSlots, filledAssumed, noExtraAssumed, isIncomeGain, isConsolidation, isAssumedFill };
    };
}

function minHourFor(change, baseline, noLossFloor) {
    return change.kind === 'consolidate' || change.kind === 'fill' ? noLossFloor : baseline + 0.5;
}

export function scanSwaps(pkg, highs, scenario, rows, onProgress = () => {}) {
    const ctx = prepareScanContext(pkg, scenario, rows);
    const { input, final, posts, recipes, traits, counts, savedHour, includePrismana, proposals, skippedPrismana, baseSummaries } = ctx;
    if (!proposals.length) {
        return { rows: [], traits, checked: 0, skippedPrismana, includePrismana };
    }

    let baseActiveCounts = null;
    function evaluate(change, overrideTraits = null, minHour = null) {
        const candidateTraits = overrideTraits ?? (change.add
            ? profileTraits(
                change.add, input, final, recipes,
                change.add.useOwnedUnused != null ? input.roster.members[change.add.useOwnedUnused]?.personalities : []
            )
            : []);
        const skipPosts = new Set(change.unlockPosts ?? []);
        const activeCounts = change.kind === 'consolidate' ? baseActiveCounts : null;
        const team = swappedTeam(input, final, change, candidateTraits, { activeCounts });
        let plan = final;
        let lastDispatch = null;
        let lastDispatchJson = null;
        for (let pass = 0; pass < 2; pass++) {
            const dispatch = newPolicy(scenario, change, recipes, team, posts, plan, skipPosts, pass === 0);
            const dispatchJson = JSON.stringify(dispatch);
            if (pass > 0 && dispatchJson === lastDispatchJson) break;
            lastDispatch = dispatch;
            lastDispatchJson = dispatchJson;
            const next = { ...input, roster: { ...input.roster, members: team.members, dispatch } };
            const fit = fitAssignments(pkg, highs, next, final, counts, [], {
                withPlan: true, skipPosts, keepTiebreak: true, minHour,
            });
            if (!fit.plan) return null;
            plan = fit.plan;
        }
        const headcount = planHeadcount(plan, team.members);
        const safety = change.kind === 'consolidate'
            ? consolidationSafety(plan, team, { ...input, roster: { ...input.roster, members: team.members } }, recipes, baseSummaries, {
                map: scenario.map, dispatch: lastDispatch, basePeaks: final.crop_peaks,
            })
            : {
                ok: true,
                cropOk: cropPeakSafety(plan, team, lastDispatch, scenario.map, recipes, final.crop_peaks),
                peakLoad: null,
            };
        return { hour: plan.rate_per_second * 3600, plan, team, headcount, safety, candidateTraits };
    }

    const control = evaluate({ remove: [], add: null, unlockPosts: [] });
    if (!control) throw Error('Could not verify baseline roster income.');
    const baseline = Math.max(savedHour, control.hour);
    const baseHeadcount = control.headcount;
    baseActiveCounts = baseHeadcount.usedByMember;
    const noLossFloor = baseline - Math.max(1, baseline * 5e-4);
    const measureOutcome = makeOutcomeMeasurer(input, baseline, baseHeadcount, noLossFloor);

    const results = [];
    for (const change of proposals) {
        const res = evaluate(change, null, minHourFor(change, baseline, noLossFloor));
        if (res) {
            const out = measureOutcome(change, res);
            if (out.isIncomeGain || out.isConsolidation || out.isAssumedFill) {
                let needed = [];
                if (change.add && res.candidateTraits.length) {
                    const active = activeTraitsOnAdded(res, input);
                    if (active.length) {
                        const targetHour = out.isIncomeGain ? Math.max(baseline, res.hour) : res.hour;
                        needed = neededSwapTraits(active, trial => {
                            const r = evaluate(change, trial, Math.min(targetHour - 0.5, noLossFloor));
                            if (!r) return null;
                            const o = measureOutcome(change, r);
                            if (!out.isIncomeGain && r.hour < noLossFloor) return null;
                            if (out.isConsolidation && (o.savedSlots < out.savedSlots || !r.safety.ok)) return null;
                            if (out.isAssumedFill && o.filledAssumed < out.filledAssumed) return null;
                            if (!o.noExtraAssumed) return null;
                            return r.hour;
                        }, targetHour);
                    }
                }
                results.push(buildSwapRow(change, res, out, needed));
            }
        }
        onProgress();
    }

    return formatSwapReport(results, { traits, checked: proposals.length, baseline, skippedPrismana, includePrismana });
}

// Parallel async swap scanner using pooled economic Web Workers and exact LP prechecks.
export async function scanSwapsAsync(pkg, highs, scenario, rows, { evaluateSolve = null, parallelWorkers = 1, onProgress = null } = {}) {
    const ctx = prepareScanContext(pkg, scenario, rows);
    const { input, final, posts, recipes, traits, counts, savedHour, includePrismana, proposals, skippedPrismana, baseSummaries } = ctx;
    if (!proposals.length) {
        return { rows: [], traits, checked: 0, skippedPrismana, includePrismana };
    }

    let baseActiveCounts = null;
    async function evaluateAsync(change, overrideTraits = null, minHour = null) {
        const candidateTraits = overrideTraits ?? (change.add
            ? profileTraits(
                change.add, input, final, recipes,
                change.add.useOwnedUnused != null ? input.roster.members[change.add.useOwnedUnused]?.personalities : []
            )
            : []);
        const skipPosts = new Set(change.unlockPosts ?? []);
        const activeCounts = change.kind === 'consolidate' ? baseActiveCounts : null;
        const team = swappedTeam(input, final, change, candidateTraits, { activeCounts });
        let plan = final;
        let lastDispatch = null;
        let lastDispatchJson = null;
        for (let pass = 0; pass < 2; pass++) {
            const dispatch = newPolicy(scenario, change, recipes, team, posts, plan, skipPosts, pass === 0);
            const dispatchJson = JSON.stringify(dispatch);
            if (pass > 0 && dispatchJson === lastDispatchJson) break;
            lastDispatch = dispatch;
            lastDispatchJson = dispatchJson;
            const next = { ...input, roster: { ...input.roster, members: team.members, dispatch } };
            const fit = await fitAssignmentsAsync(pkg, highs, next, final, counts, [], {
                withPlan: true, skipPosts, keepTiebreak: true, minHour, evaluateSolve,
            });
            if (!fit.plan) return null;
            plan = fit.plan;
        }
        const headcount = planHeadcount(plan, team.members);
        const safety = change.kind === 'consolidate'
            ? consolidationSafety(plan, team, { ...input, roster: { ...input.roster, members: team.members } }, recipes, baseSummaries, {
                map: scenario.map, dispatch: lastDispatch, basePeaks: final.crop_peaks,
            })
            : {
                ok: true,
                cropOk: cropPeakSafety(plan, team, lastDispatch, scenario.map, recipes, final.crop_peaks),
                peakLoad: null,
            };
        return { hour: plan.rate_per_second * 3600, plan, team, headcount, safety, candidateTraits };
    }

    const control = await evaluateAsync({ remove: [], add: null, unlockPosts: [] });
    if (!control) throw Error('Could not verify baseline roster income.');
    const baseline = Math.max(savedHour, control.hour);
    const baseHeadcount = control.headcount;
    baseActiveCounts = baseHeadcount.usedByMember;
    const noLossFloor = baseline - Math.max(1, baseline * 5e-4);
    const measureOutcome = makeOutcomeMeasurer(input, baseline, baseHeadcount, noLossFloor);

    const results = [];
    let nextIdx = 0;
    const concurrency = evaluateSolve ? Math.max(1, parallelWorkers) : 1;
    const meta = { traits, checked: proposals.length, baseline, skippedPrismana, includePrismana };

    async function workerLoop() {
        while (nextIdx < proposals.length) {
            const change = proposals[nextIdx++];
            const res = await evaluateAsync(change, null, minHourFor(change, baseline, noLossFloor));
            if (!res) continue;
            const out = measureOutcome(change, res);
            if (!(out.isIncomeGain || out.isConsolidation || out.isAssumedFill)) continue;
            let needed = [];
            if (change.add && res.candidateTraits.length) {
                const active = activeTraitsOnAdded(res, input);
                if (active.length) {
                    const targetHour = out.isIncomeGain ? Math.max(baseline, res.hour) : res.hour;
                    needed = await neededSwapTraitsAsync(active, async trial => {
                        const r = await evaluateAsync(change, trial, Math.min(targetHour - 0.5, noLossFloor));
                        if (!r) return null;
                        const o = measureOutcome(change, r);
                        if (!out.isIncomeGain && r.hour < noLossFloor) return null;
                        if (out.isConsolidation && (o.savedSlots < out.savedSlots || !r.safety.ok)) return null;
                        if (out.isAssumedFill && o.filledAssumed < out.filledAssumed) return null;
                        if (!o.noExtraAssumed) return null;
                        return r.hour;
                    }, targetHour);
                }
            }
            results.push(buildSwapRow(change, res, out, needed));
            onProgress?.(formatSwapReport(results, meta));
        }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, proposals.length) }, () => workerLoop()));
    return formatSwapReport(results, meta);
}
