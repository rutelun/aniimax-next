import { FACILITIES } from './facility-config.js';

const PLOT_FACILITIES = new Set(['Farmland', 'Woodland']);
const CLIMATE_OR_POWER_FACILITIES = new Set([
    'Heat Furnace', 'Cooling Unit', 'Sunlamp', 'Crackle Generator',
]);
const FACILITY_META = new Map(FACILITIES.map(f => [f.name, f]));

export const isPlotFacility = facility => PLOT_FACILITIES.has(facility);

/**
 * Any building on the homeland where an Aniimo can be locked in-game (Season 2).
 * Plots (Farmland, Woodland) and Hauling (Storage Unit) are not 1-to-1 locked.
 */
export function isLockableFacility(facility) {
    if (!facility || PLOT_FACILITIES.has(facility)) return false;
    if (facility === 'Storage Unit' || facility === 'Hauling' || facility === 'Watering') return false;
    return CLIMATE_OR_POWER_FACILITIES.has(facility) || FACILITY_META.has(facility);
}

/**
 * Determine whether a Best-team shift works exclusively at a single lockable facility.
 * Returns the facility name or null if the shift works plots, hauling, or multiple facilities.
 */
export function dedicatedFacilityOfShift(shift) {
    if (!shift || shift.peakSupport || shift.deliverySupport) return null;
    const allocs = shift.allocations || [];
    if (!allocs.length) return null;
    let fac = null;
    for (const a of allocs) {
        if (!a || !(a.busy > 1e-6)) continue;
        if (a.growing || a.ability === 'Hauling') return null;
        if (!isLockableFacility(a.facility)) return null;
        if (fac && fac !== a.facility) return null;
        fac = a.facility;
    }
    return fac;
}

/**
 * Compute in-game facility lock recommendations for a Best-team shift list.
 *
 * A dedicated single-facility shift gets locked to its facility when locking prevents:
 *  - self-distraction (the Aniimo has another skill usable on an active unlocked task), OR
 *  - steal-protection (another unlocked Aniimo shares the ability required by this facility,
 *    or another Aniimo shares the element of a climate/generator facility).
 *
 * Returns a Map<shift, { facility: string, reason: 'stay' | 'protect' | 'both' }>.
 */
export function computeBestTeamLocks(shifts = [], options = {}) {
    const locks = new Map();
    if (!shifts?.length) return locks;

    // Pass 1: find all shifts that CAN be locked (exclusively 1 lockable facility).
    const dedicated = new Map(); // shift -> facility
    const unlockedShifts = [];
    for (const shift of shifts) {
        const fac = dedicatedFacilityOfShift(shift);
        if (fac) dedicated.set(shift, fac);
        else unlockedShifts.push(shift);
    }

    // Active unlocked tasks (plots, hauling, or multi-facility unlocked shifts)
    // that could distract a locked worker away from its facility if left unlocked.
    const activeUnlockedTasks = [];
    for (const shift of unlockedShifts) {
        for (const a of shift.allocations || []) {
            if (!a || !(a.busy > 1e-6)) continue;
            activeUnlockedTasks.push({
                ability: a.ability,
                minLevel: a.minimumLevel ?? a.level ?? 1,
                family: a.family ?? null,
                facility: a.facility ?? null,
            });
        }
        if (shift.peakSupport) {
            for (const ab of Object.keys(shift.abilities || {})) {
                if (ab === 'Dark' || ab === 'Grass' || ab === 'Earth' || ab === 'Water') {
                    activeUnlockedTasks.push({ ability: ab, minLevel: 1, family: null, facility: 'Farmland' });
                }
            }
        }
    }
    if (options.hasHauling) {
        activeUnlockedTasks.push({ ability: 'Hauling', minLevel: 1, family: null, facility: 'Storage Unit' });
    }

    // Pass 2: decide which dedicated shifts actually benefit from being locked.
    for (const [shift, facility] of dedicated) {
        const abilities = shift.abilities || shift.entry?.abilities || {};
        const family = shift.family ?? shift.entry?.family ?? null;
        const ownAbilities = new Set(
            (shift.allocations || []).filter(a => a && a.busy > 1e-6).map(a => a.ability).filter(Boolean)
        );
        const ownRoles = (shift.allocations || []).filter(a => a && a.busy > 1e-6);

        // Reason A (stay): this Aniimo has an ability that matches an active unlocked task
        // (or has Hauling while hauling is active, or has a plot skill while plots are active).
        const canWander = activeUnlockedTasks.some(t => {
            if (!t.ability || !(abilities[t.ability] >= t.minLevel)) return false;
            if (t.family && family !== t.family) return false;
            if (t.facility === facility) return false;
            return true;
        });

        // Reason B (protect): another unlocked Aniimo on the homeland could enter this facility,
        // OR this is a climate/generator station and any other Aniimo shares its element.
        const isClimateOrPower = CLIMATE_OR_POWER_FACILITIES.has(facility);
        const competitors = isClimateOrPower ? shifts.filter(s => s !== shift) : unlockedShifts;
        const canBeStolen = competitors.some(other => {
            const oAb = other.abilities || other.entry?.abilities || {};
            const oFam = other.family ?? other.entry?.family ?? null;
            return ownRoles.some(r => {
                if (!r.ability) return false;
                const minLv = (r.workstation && !isClimateOrPower && !r.family) ? 1 : (r.minimumLevel ?? r.level ?? 1);
                if (!(oAb[r.ability] >= minLv)) return false;
                if (r.family && oFam !== r.family) return false;
                return true;
            });
        });

        // Also protect when another dedicated shift at a DIFFERENT facility shares an ability
        // (e.g., two Artisanship or Dark facilities where personality/level differs).
        let crossFacilityConflict = false;
        if (!canWander && !canBeStolen) {
            for (const [other, otherFac] of dedicated) {
                if (other === shift || otherFac === facility) continue;
                const oAb = other.abilities || other.entry?.abilities || {};
                for (const ab of ownAbilities) {
                    if ((oAb[ab] || 0) > 0) {
                        crossFacilityConflict = true;
                        break;
                    }
                }
                if (crossFacilityConflict) break;
            }
        }

        if (canWander || canBeStolen || crossFacilityConflict) {
            const stay = canWander || crossFacilityConflict;
            const protect = canBeStolen || crossFacilityConflict;
            locks.set(shift, {
                facility,
                reason: stay && protect ? 'both' : stay ? 'stay' : 'protect',
            });
        }
    }

    return locks;
}

/**
 * Given roster copy-shifts (`shifts[memberIdx][copyIdx]`) and active member metadata,
 * determine which physical copies should be locked to a single lockable facility in-game.
 *
 * Returns `{ byCopy: Map<"member|copy", { facility, reason }>, lockedFacilities: Set<string>, lockedMembersByFacility: Map<string, Set<number>> }`.
 */
export function computeRosterCopyLocks(shifts = [], members = [], plan = null, recipes = []) {
    const byCopy = new Map();
    const lockedFacilities = new Set();
    const lockedMembersByFacility = new Map();
    if (!shifts?.length || !members?.length) {
        return { byCopy, lockedFacilities, lockedMembersByFacility };
    }

    const recipeByFacItem = new Map();
    for (const r of recipes || []) {
        if (r?.facility && r?.name) recipeByFacItem.set(`${r.facility}|${r.name}`, r);
    }

    // Helper: extract facilities touched by a roster copy's shift.tasks
    // Task labels in rosterCopyShifts are formatted like:
    //  - "Woodworking Bench · Rough Lumber" or "Heat Furnace · Scorching" or "Crackle Generator"
    //  - "Farmland · ..." / "Woodland · ..."
    //  - "Hauling to Storage Units" / "Walking between jobs" / "Switching tasks"
    const copyFacility = (shift) => {
        if (!shift || !shift.tasks?.size) return null;
        let fac = null;
        for (const [label, share] of shift.tasks) {
            if (!(share > 1e-6)) continue;
            if (label === 'Walking between jobs' || label === 'Switching tasks' || label === 'Peak during recipe schedule') continue;
            if (label === 'Hauling to Storage Units' || label === 'Delivery support') return null;
            const dot = label.indexOf(' · ');
            const candidate = dot >= 0 ? label.slice(0, dot) : label;
            if (!isLockableFacility(candidate)) return null;
            if (fac && fac !== candidate) return null;
            fac = candidate;
        }
        return fac;
    };

    const dedicated = []; // { member, copy, facility, shift, meta }
    const unlocked = [];  // { member, copy, shift, meta }
    const activeUnlockedAbilities = new Set();

    for (let i = 0; i < shifts.length; i++) {
        const meta = members[i];
        if (!meta) continue;
        const copyList = shifts[i] || [];
        for (let copy = 0; copy < copyList.length; copy++) {
            const shift = copyList[copy];
            if (!shift || !(shift.busy > 1e-6)) continue;
            const fac = copyFacility(shift);
            if (fac) {
                dedicated.push({ member: i, copy, facility: fac, shift, meta });
            } else {
                unlocked.push({ member: i, copy, shift, meta });
                for (const [label, share] of shift.tasks || []) {
                    if (!(share > 1e-6)) continue;
                    if (label === 'Hauling to Storage Units') activeUnlockedAbilities.add('Hauling');
                    else if (label.startsWith('Farmland') || label.startsWith('Woodland')) {
                        for (const ab of ['Dark', 'Grass', 'Earth', 'Water']) {
                            if ((meta.abilities?.[ab] || 0) > 0) activeUnlockedAbilities.add(ab);
                        }
                    }
                }
            }
        }
    }

    // Active crop/hauling abilities from plan routes too
    for (const r of plan?.roster_routes || []) {
        if (!(r.job_rate > 1e-8)) continue;
        if (isPlotFacility(r.facility)) {
            const rec = recipeByFacItem.get(`${r.facility}|${r.item}`);
            for (const [, ab] of rec?.jobs || []) if (ab) activeUnlockedAbilities.add(ab);
        }
        if ((r.hauling || 0) > 1e-6) activeUnlockedAbilities.add('Hauling');
    }

    // Map each lockable facility to its required ability/family from plan/FACILITY_META
    const facilityAbility = (fac) => {
        if (fac === 'Heat Furnace') return 'Fire';
        if (fac === 'Cooling Unit') return 'Ice';
        if (fac === 'Sunlamp') return 'Light';
        if (fac === 'Crackle Generator') return 'Lightning';
        return FACILITY_META.get(fac)?.ability || null;
    };

    for (const item of dedicated) {
        const { member, copy, facility, meta } = item;
        const ab = facilityAbility(facility);
        const mAbs = meta.abilities || {};

        const canWander = Object.entries(mAbs).some(([k, v]) => v > 0 && k !== ab && activeUnlockedAbilities.has(k));
        const isClimateOrPower = CLIMATE_OR_POWER_FACILITIES.has(facility);
        const canBeStolen = ab ? (isClimateOrPower
            ? dedicated.some(o => o !== item && (o.meta.abilities?.[ab] || 0) > 0) || unlocked.some(o => (o.meta.abilities?.[ab] || 0) > 0)
            : unlocked.some(o => (o.meta.abilities?.[ab] || 0) > 0))
            : false;
        const crossFacility = ab ? dedicated.some(o => o.facility !== facility && (o.meta.abilities?.[ab] || 0) > 0) : false;

        if (canWander || canBeStolen || crossFacility) {
            const stay = canWander || crossFacility;
            const protect = canBeStolen || crossFacility;
            byCopy.set(`${member}|${copy}`, {
                facility,
                reason: stay && protect ? 'both' : stay ? 'stay' : 'protect',
            });
            lockedFacilities.add(facility);
            if (!lockedMembersByFacility.has(facility)) lockedMembersByFacility.set(facility, new Set());
            lockedMembersByFacility.get(facility).add(member);
        }
    }

    return { byCopy, lockedFacilities, lockedMembersByFacility };
}

/**
 * For reactive-dispatch / prismana-roster: identify which lockable production facilities
 * have dedicated single-facility operators in the current routes so they can be locked
 * in-game instead of diluted across unrelated unlocked workers (e.g. Dark 3 crop workers
 * stealing Jukebox Dryer / Pickling Jar from a Dark 4 specialist).
 *
 * Returns `{ lockedKeys: Map<"facility|item|Production", Map<memberIdx, share>>, lockedCopyCounts: number[] }`.
 */
export function computeRouteFacilityLocks(members = [], routes = [], permanent = [], busy = []) {
    const lockedCopyCounts = members.map(() => 0);
    const lockedKeys = new Map();
    if (!members?.length || !routes?.length) return { lockedKeys, lockedCopyCounts };

    // Aggregate each member's pure job work (excluding walking, since locked workers stay on-site)
    // by facility, plus explicit plot/hauling work and implicit unrouted work from `busy`.
    const memberFacLoad = members.map(() => new Map());
    const memberPlotOrHaul = members.map(() => 0);
    const memberWalking = members.map(() => 0);
    const keyRoutes = new Map(); // "facility|item|Production" -> Map<member, { rate, work }>

    for (const r of routes) {
        if (!(r.job_rate > 1e-8) || r.member == null || !members[r.member]) continue;
        const jobWork = (r.jobs || []).reduce((s, [, w]) => s + w, 0);
        const walk = r.walking || 0;
        memberWalking[r.member] += walk;
        if (isPlotFacility(r.facility) || r.jobs?.some(([name]) => name)) {
            memberPlotOrHaul[r.member] += jobWork + walk;
            continue;
        }
        if ((r.hauling || 0) > 1e-6) {
            memberPlotOrHaul[r.member] += r.hauling;
        }
        if (!isLockableFacility(r.facility)) continue;
        const mMap = memberFacLoad[r.member];
        mMap.set(r.facility, (mMap.get(r.facility) || 0) + jobWork);
        const key = `${r.facility}|${r.item}|Production`;
        if (!keyRoutes.has(key)) keyRoutes.set(key, new Map());
        const byM = keyRoutes.get(key);
        const prev = byM.get(r.member) || { rate: 0, work: 0 };
        prev.rate += r.job_rate;
        prev.work += jobWork;
        byM.set(r.member, prev);
    }

    // Track total unlocked hauling capacity across the team so locking never strands Hauling with 0 couriers.
    let freeHaulers = 0;
    for (let i = 0; i < members.length; i++) {
        if ((members[i]?.abilities?.Hauling || 0) > 0) {
            freeHaulers += Math.max(0, (members[i]?.count || 0) - (permanent[i] || 0));
        }
    }

    // A member can lock copies to facility F if it has enough copies beyond permanent[]
    // to dedicate whole copies to F while STILL leaving enough unlocked copies for all other
    // work (plots, hauling, other facilities, and any implicit unrouted load in `busy`).
    const memberLockedAt = members.map(() => new Map()); // member -> Map<facility, lockedCopies>
    for (let i = 0; i < members.length; i++) {
        const cap = Math.max(0, (members[i]?.count || 0) - (permanent[i] || 0));
        if (cap <= 0) continue;
        const facEntries = [...memberFacLoad[i].entries()].filter(([, w]) => w > 1e-6);
        if (!facEntries.length) continue;

        const totalFac = facEntries.reduce((s, [, w]) => s + w, 0);
        const routedTotal = totalFac + memberPlotOrHaul[i] + memberWalking[i];
        const implicitOther = Math.max(0, (busy[i] || 0) - (permanent[i] || 0) - routedTotal);
        const nonFacOther = memberPlotOrHaul[i] + implicitOther;
        const isHauler = (members[i]?.abilities?.Hauling || 0) > 0;

        let usedCopies = 0;
        for (const [fac, load] of facEntries.sort((a, b) => b[1] - a[1])) {
            const need = Math.max(1, Math.ceil(load - 1e-6));
            const restLoad = nonFacOther + (totalFac - load);
            const restNeededCopies = restLoad > 1e-3 ? Math.ceil(restLoad - 1e-6) : 0;
            if (isHauler && freeHaulers - need < 1) continue;
            if (usedCopies + need + restNeededCopies <= cap) {
                memberLockedAt[i].set(fac, need);
                usedCopies += need;
                if (isHauler) freeHaulers -= need;
            }
        }
    }

    // For each production key, lock it ONLY if ALL its active planned operators can lock to its facility.
    // Deduct lockedCopyCounts ONLY for facilities whose keys actually locked.
    const lockedFacByMember = members.map(() => new Set());
    for (const [key, byM] of keyRoutes) {
        const fac = key.split('|')[0];
        let totalRate = 0;
        let allLocked = true;
        for (const [member, info] of byM) {
            if (!(info.rate > 1e-8)) continue;
            totalRate += info.rate;
            if (!((memberLockedAt[member]?.get(fac) || 0) > 0)) {
                allLocked = false;
                break;
            }
        }
        if (allLocked && totalRate > 1e-8) {
            const shares = new Map();
            for (const [member, info] of byM) {
                if (info.rate > 1e-8) {
                    shares.set(member, info.rate / totalRate);
                    lockedFacByMember[member].add(fac);
                }
            }
            lockedKeys.set(key, shares);
        }
    }
    for (let i = 0; i < members.length; i++) {
        for (const fac of lockedFacByMember[i]) {
            lockedCopyCounts[i] += memberLockedAt[i].get(fac) || 0;
        }
    }

    return { lockedKeys, lockedCopyCounts };
}
