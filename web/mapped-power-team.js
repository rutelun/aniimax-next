import {recommendBestTeam, placeBestJobs, protectedShift, cropWorkshopDistractions, pickCatalogEntry, redistributeTeamHauling} from './best-team.js';
import {buildDispatch} from './task-switching.js';
import {haulingScheduleProfile} from './recipe-schedule-plan.js';
import {FACILITIES} from './facility-config.js';
import {withCropSupport} from './crop-support.js';
import {evaluateDeliveryPeaks} from './delivery-peaks.js';
import catalog from './aniimo-catalog.json' with { type: 'json' };

const residents = new Set(FACILITIES.filter(f => f.category === 'Aniimo Materials').map(f => f.name));

export function packMappedTeam(plan, jobs, layout, hauling, haulingBusy, recipes, options = {}) {
    const dispatch = layout && buildDispatch(layout, recipes, hauling, residents);
    const level = hauling?.courierLevel ?? (options.preferMinimum ? 1 : 4);
    const sameAtThree = level === 4 && hauling?.jobs?.every(j => Math.abs(j.seconds[3]-j.seconds[4]) < 1e-9);
    return recommendBestTeam(placeBestJobs(jobs, layout, dispatch?.locations), haulingBusy,
        dispatch?.opportunities ?? [], {
            phaseDurations:plan.recipe_schedule?.phases.map(p => p.duration),
            haulingLevel:level, sharedHaulingLevel:sameAtThree ? 3 : level,
            haulingProfile:haulingScheduleProfile(plan, hauling, level),
            preferMinimum: Boolean(options.preferMinimum),
        });
}

export function addDeliveryHelpers(team, plan, layout, hauling, recipes, limit, options = {}) {
    if (!layout || !hauling || !(hauling.busy > 1e-8) || !(hauling.trips > 1e-8)) return team;
    const isFixed = s => Boolean(s.allocations?.some(a => a.fixed));
    const isGrowing = s => Boolean(s.allocations?.some(a => a.growing));
    const dedicated = team.shifts.filter(s => !isFixed(s) && !isGrowing(s)
        && s.allocations?.some(a => a.ability === 'Hauling' && a.busy > 1e-8));
    const effectiveCouriers = dedicated.reduce((sum, s) => {
        const haulBusy = s.allocations.filter(a => a.ability === 'Hauling').reduce((t, a) => t + a.busy, 0);
        const otherBusy = Math.max(0, (s.busy || 0) - haulBusy);
        return sum + Math.max(0, 1 - otherBusy);
    }, 0);
    const dedicatedCouriers = Math.max(0, Math.floor(effectiveCouriers + 0.15));
    const peak = evaluateDeliveryPeaks({
        layout, hauling, recipes, dedicatedCouriers, totalTeam: team.shifts.length, limit,
    });
    team.deliveryPeaks = peak;
    if (!peak?.additions) return team;
    const level = hauling.courierLevel ?? (options.preferMinimum ? 1 : 4);
    const template = dedicated.find(s => s.entry && s.allocations.every(a => a.ability === 'Hauling'))?.entry
        ?? pickCatalogEntry(catalog.entries, 'Hauling', level)
        ?? dedicated.find(s => s.entry)?.entry;
    if (!template) return team;
    const haulProfile = haulingScheduleProfile(plan, hauling, level);
    for (let i = 0; i < peak.additions; i++) {
        team.shifts.push({
            busy: 0,
            tasks: new Map(),
            allocations: [],
            personalities: new Set(),
            entry: template,
            abilities: template.abilities,
            distractions: 0,
            family: template.family ?? null,
            deliverySupport: true,
        });
    }
    const dispatch = buildDispatch(layout, recipes, hauling, residents);
    redistributeTeamHauling(team.shifts, dispatch?.opportunities ?? [], {
        ability: 'Hauling', level, label: 'Hauling to Storage Units', profile: haulProfile,
    }, plan.recipe_schedule?.phases?.length || 0);
    return team;
}

export function addHarvestHelpers(team, layout, recipes, limit, recommend=true) {
    const pools = team.shifts.map(shift => ({...shift, meanBusy: shift.busy, busy:Math.max(shift.busy,...(shift.phaseBusy ?? [])), count:1}));
    const {pools:choices, peak} = withCropSupport({layout, recipes, pools, limit, recommend});
    team.cropPeaks = peak;
    for (const {member,count} of peak.additions) for (let i=0; i<count; i++) {
        const helper=choices[member];
        team.shifts.push({
            entry: helper.entry,
            abilities: helper.abilities,
            family: helper.family ?? helper.entry?.family ?? null,
            personalities: new Set(),
            distractions: helper.helperDistractions ?? helper.distractions ?? 0,
            busy: 0,
            tasks: new Map(),
            allocations: [],
            peakSupport: true,
        });
    }
    return team;
}

// Harvest helpers only add shifts. Before adding them, this same score is an
// optimistic bound for this particular placement, including all generator posts.
export function mappedTeamScore(team, grid, limit, income) {
    if (grid.disconnected || team.shifts.length>limit || team.cropPeaks?.recommendedTargetMet===false ||
        team.shifts.some(s => !s.entry || s.busy>1+1e-6 || s.phaseBusy?.some(n=>n>1+1e-6))) return null;
    const active=grid.networks.filter(n=>n.consumers && n.generated>0);
    const generators=active.reduce((sum,n)=>sum+n.generators,0);
    const manualWork=Math.max(0,team.shifts.reduce((n,s)=>n+(s.busy??0),0)-generators);
    const distractions = team.shifts.filter(protectedShift).reduce((n,s) => n + (s.distractions ?? 0), 0);
    return {...(Number.isFinite(income) ? {income} : {}),distractions,cropWorkshopDistractions:cropWorkshopDistractions(team),people:team.shifts.length,generators,networks:active.length,manualWork};
}
