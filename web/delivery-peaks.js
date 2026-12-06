import { nearestStorage } from './layout.js?v=logic-audit';
import { workerTravelSeconds } from './worker-travel.js?v=logic-audit';
import { bufferedBatches, facilityStockLimit } from './hauling.js';

const EPS = 1e-8;
export const DELIVERY_MAX_UTILIZATION = 0.65;
export const DELIVERY_MAX_PEAK_SECONDS = 38;
export const DELIVERY_BUFFER_FRACTION = 0.5;

// Exact Erlang-C delay probability P(wait > 0) for c parallel servers and offered load a = c * rho.
export function erlangC(c, a) {
    if (!(c >= 1) || !(a > 0)) return 0;
    const servers = Math.max(1, Math.round(c));
    const rho = a / servers;
    if (rho >= 1 - EPS) return 1;
    let sum = 0;
    let term = 1;
    for (let k = 0; k < servers; k++) {
        if (k > 0) term *= a / k;
        sum += term;
    }
    const top = (term * a / servers) / (1 - rho);
    return top / (sum + top);
}

// Compute the tightest remaining output-buffer window across active non-crop
// facilities (60% of stockLimit remaining after the 40% pickup trigger), plus
// the effective multi-trip batch factor (e.g. Woodland 2-trip harvests) and
// trip-duration squared coefficient of variation (Cs^2).
export function tightestOutputBuffer(layout, recipes = []) {
    const stores = layout?.storages || [];
    const recipeByName = new Map(recipes.map(r => [r.name, r]));
    const cropPlotCounts = new Map();
    for (const piece of layout?.pieces || []) {
        for (const site of piece.members || []) {
            if ((site.facility !== 'Farmland' && site.facility !== 'Woodland') || !(site.weight > EPS)) continue;
            const key = `${site.facility}|${site.crop || site.jobs?.[0]?.item || ''}`;
            cropPlotCounts.set(key, (cropPlotCounts.get(key) || 0) + 1);
        }
    }
    let minBufferSeconds = Infinity;
    let tightestFacility = null;
    let tripSum = 0;
    let batchWeighted = 0;
    let timeMeanSum = 0;
    let timeSqSum = 0;
    let timeWeightSum = 0;
    for (const piece of layout?.pieces || []) {
        for (const site of piece.members || []) {
            const tripsPerHr = site.weight > 0 ? site.weight : 0;
            if (!(tripsPerHr > EPS)) continue;
            const batchesPerHr = site.batchWeight > 0
                ? site.batchWeight
                : (site.jobs?.reduce((s, j) => s + Math.max(0, (j.rate || 0) * 3600), 0) || tripsPerHr);
            const tripsPerBatch = batchesPerHr > EPS ? tripsPerHr / batchesPerHr : 1;
            let burstSize = tripsPerBatch > 1 + 1e-6 ? Math.ceil(tripsPerBatch - 1e-6) : 1;
            if (site.facility === 'Farmland' || site.facility === 'Woodland') {
                const key = `${site.facility}|${site.crop || site.jobs?.[0]?.item || ''}`;
                const sameCropPlots = cropPlotCounts.get(key) || 1;
                if (sameCropPlots > 1) {
                    // Identical crop plots ripen and get harvested in correlated waves rather than
                    // independent Poisson singletons, creating bursty pickup demand on couriers.
                    burstSize = Math.max(burstSize, Math.min(8, Math.sqrt(sameCropPlots)));
                }
            }
            tripSum += tripsPerHr;
            batchWeighted += tripsPerHr * burstSize;
            if (stores.length) {
                const storage = nearestStorage(site, stores);
                if (storage) {
                    const dist = Math.hypot(
                        site.x + site.w / 2 - storage.x - storage.w / 2,
                        site.y + site.h / 2 - storage.y - storage.h / 2
                    );
                    const leg = workerTravelSeconds(dist);
                    timeMeanSum += tripsPerHr * leg;
                    timeSqSum += tripsPerHr * leg * leg;
                    timeWeightSum += tripsPerHr;
                }
            }
            if (site.facility === 'Farmland' || site.facility === 'Woodland') continue;
            const stockLimit = site.stockLimit || facilityStockLimit(site.facility, site.electric_level ?? 1);
            if (!(stockLimit > 0)) continue;
            const cargo = site.jobs?.length
                ? site.jobs.map(j => [j.item, (j.rate || 0) * 3600])
                : [[site.crop, batchesPerHr]];
            for (const [item, ratePerHr] of cargo) {
                if (!(ratePerHr > EPS)) continue;
                const recipe = recipeByName.get(item);
                const yieldAmt = Math.max(1, recipe?.yieldAmount ?? recipe?.yield_amount ?? 1);
                const bypAmt = Math.max(0, recipe?.byproductAmount ?? recipe?.byproduct?.[1] ?? 0);
                const output = yieldAmt + bypAmt;
                const trigger = bufferedBatches({ yieldAmount: output, byproductAmount: 0 }, stockLimit, site.facility);
                const remainingItems = Math.max(output, stockLimit - trigger * output);
                const remainingBatches = remainingItems / output;
                const bufferSeconds = remainingBatches / (ratePerHr / 3600);
                if (bufferSeconds < minBufferSeconds) {
                    minBufferSeconds = bufferSeconds;
                    tightestFacility = site.facility;
                }
            }
        }
    }
    const batchFactor = tripSum > EPS ? Math.max(1, batchWeighted / tripSum) : 1;
    let serviceCv2 = 0.35;
    if (timeWeightSum > EPS) {
        const mean = timeMeanSum / timeWeightSum;
        if (mean > EPS) {
            const variance = Math.max(0, timeSqSum / timeWeightSum - mean * mean);
            serviceCv2 = Math.min(2.0, Math.max(0.1, variance / (mean * mean)));
        }
    }
    return { minBufferSeconds, tightestFacility, batchFactor, serviceCv2 };
}

// M/G/c queue approximation with batch arrivals and trip-time variability.
// peakWait is the 99th-percentile wait + service time for a delivery pickup.
export function deliveryQueueStats({ haulingBusy, tripsPerSecond, couriers, batchFactor = 1, serviceCv2 = 0.35 }) {
    if (!(haulingBusy > EPS) || !(tripsPerSecond > EPS)) {
        return { couriers: Math.max(0, Math.round(couriers || 0)), utilization: 0, waitProbability: 0, meanWait: 0, peakWait: 0, meanTrip: 0 };
    }
    const meanTrip = haulingBusy / tripsPerSecond;
    const c = Math.max(0, Math.round(couriers || 0));
    if (c < 1 || haulingBusy >= c - 1e-6) {
        return {
            couriers: c,
            utilization: c > 0 ? haulingBusy / c : Infinity,
            waitProbability: 1,
            meanWait: Infinity,
            peakWait: Infinity,
            meanTrip,
        };
    }
    const utilization = haulingBusy / c;
    const waitProbability = erlangC(c, haulingBusy);
    const variability = (batchFactor + serviceCv2) / 2;
    const meanWait = waitProbability * (meanTrip / (c * (1 - utilization))) * variability;
    const peakWait = meanTrip + (waitProbability > 0.01 ? (meanWait / waitProbability) * Math.log(waitProbability / 0.01) : 0);
    return { couriers: c, utilization, waitProbability, meanWait, peakWait, meanTrip };
}

// Evaluate delivery queueing risk against the tightest facility output buffer
// and recommend additional Delivery support couriers when RV slots allow.
export function evaluateDeliveryPeaks({ layout, hauling, recipes = [], dedicatedCouriers = 1, totalTeam = 0, limit = Infinity }) {
    const haulingBusy = hauling?.busy ?? 0;
    const tripsPerSecond = hauling?.trips ?? 0;
    if (!(haulingBusy > EPS) || !(tripsPerSecond > EPS)) return null;
    const { minBufferSeconds, tightestFacility, batchFactor, serviceCv2 } = tightestOutputBuffer(layout, recipes);
    const targetPeakSeconds = Number.isFinite(minBufferSeconds)
        ? Math.min(DELIVERY_MAX_PEAK_SECONDS, minBufferSeconds * DELIVERY_BUFFER_FRACTION)
        : DELIVERY_MAX_PEAK_SECONDS;
    const meets = stats => stats.utilization <= DELIVERY_MAX_UTILIZATION + 1e-6 && stats.peakWait <= targetPeakSeconds + 1e-6;
    const baseCouriers = Math.max(0, Math.round(Number.isFinite(dedicatedCouriers) ? dedicatedCouriers : 1));
    const before = deliveryQueueStats({ haulingBusy, tripsPerSecond, couriers: baseCouriers, batchFactor, serviceCv2 });
    const maxExtra = Number.isFinite(limit) ? Math.max(0, Math.min(4, limit - totalTeam)) : 4;
    let recommended = baseCouriers;
    let after = before;
    while (!meets(after) && recommended - baseCouriers < maxExtra) {
        recommended++;
        after = deliveryQueueStats({ haulingBusy, tripsPerSecond, couriers: recommended, batchFactor, serviceCv2 });
    }
    let required = recommended;
    let reqStats = after;
    while (!meets(reqStats) && required - baseCouriers < 6) {
        required++;
        reqStats = deliveryQueueStats({ haulingBusy, tripsPerSecond, couriers: required, batchFactor, serviceCv2 });
    }
    return {
        haulingBusy,
        tripsPerSecond,
        meanTrip: before.meanTrip,
        minBufferSeconds,
        tightestFacility,
        batchFactor,
        serviceCv2,
        targetPeakSeconds,
        maxUtilization: DELIVERY_MAX_UTILIZATION,
        baseCouriers,
        couriers: recommended,
        additions: recommended - baseCouriers,
        shortfall: Math.max(0, required - recommended),
        shortfallPeakWait: reqStats.peakWait,
        before,
        after,
        targetMet: meets(before),
        recommendedTargetMet: meets(after),
    };
}
