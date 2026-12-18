import test from 'node:test';
import assert from 'node:assert/strict';
import { erlangC, tightestOutputBuffer, deliveryQueueStats, evaluateDeliveryPeaks } from '../web/delivery-peaks.js';
import { packMappedTeam, addDeliveryHelpers } from '../web/mapped-power-team.js';

test('erlangC and deliveryQueueStats capture the single-courier knee and two-courier relief', () => {
    const one = deliveryQueueStats({ haulingBusy: 0.6908, tripsPerSecond: 400 / 3600, couriers: 1, batchFactor: 1.25, serviceCv2: 0.35 });
    const two = deliveryQueueStats({ haulingBusy: 0.6908, tripsPerSecond: 400 / 3600, couriers: 2, batchFactor: 1.25, serviceCv2: 0.35 });
    assert.ok(erlangC(1, 0.6908) > 0.68 && erlangC(1, 0.6908) < 0.70);
    assert.ok(one.peakWait > 60, `expected 1-courier p99 > 60s, got ${one.peakWait.toFixed(1)}s`);
    assert.ok(two.peakWait < 25, `expected 2-courier p99 < 25s, got ${two.peakWait.toFixed(1)}s`);
    assert.ok(two.meanWait < one.meanWait / 5, 'two couriers should slash mean queue wait sharply');
});

test('tightestOutputBuffer computes fast workshop buffer and Woodland multi-trip batch factor', () => {
    const layout = {
        storages: [{ x: 10, y: 10, w: 2, h: 2 }],
        pieces: [{
            members: [
                // Woodworking Bench: 61 trips/hr, stockLimit 20, yield 4 -> trigger 2 batches (8), remaining 12 (3 batches) -> ~88.5s
                { facility: 'Woodworking Bench', crop: 'rough_lumber', x: 12, y: 10, w: 2, h: 2, stockLimit: 20, weight: 61, batchWeight: 122, jobs: [{ item: 'rough_lumber', rate: 122 / 3600 }] },
                // Woodland Orange Flower: 4 trips/hr from 2 batches/hr (2 trips per harvest!)
                { facility: 'Woodland', crop: 'orange_flower', x: 4, y: 4, w: 2, h: 2, stockLimit: 28, weight: 72, batchWeight: 36 },
            ],
        }],
    };
    const recipes = [
        { name: 'rough_lumber', facility: 'Woodworking Bench', yieldAmount: 4, byproductAmount: 0 },
        { name: 'orange_flower', facility: 'Woodland', yieldAmount: 8, byproductAmount: 122 },
    ];
    const info = tightestOutputBuffer(layout, recipes);
    assert.equal(info.tightestFacility, 'Woodworking Bench');
    assert.ok(info.minBufferSeconds > 80 && info.minBufferSeconds < 95, `got ${info.minBufferSeconds}`);
    assert.ok(info.batchFactor > 1.4, `expected multi-trip Woodland batch factor > 1.4, got ${info.batchFactor}`);
});

test('evaluateDeliveryPeaks adds a Delivery support courier under tight RV22 load but leaves calm RVs at 1', () => {
    const layout = {
        storages: [{ x: 10, y: 10, w: 2, h: 2 }],
        pieces: [{
            members: [
                { facility: 'Woodworking Bench', crop: 'rough_lumber', x: 12, y: 10, w: 2, h: 2, stockLimit: 20, weight: 61, batchWeight: 122, jobs: [{ item: 'rough_lumber', rate: 122 / 3600 }] },
            ],
        }],
    };
    const recipes = [{ name: 'rough_lumber', facility: 'Woodworking Bench', yieldAmount: 4 }];
    const heavy = evaluateDeliveryPeaks({
        layout, hauling: { busy: 0.6908, trips: 400 / 3600 }, recipes, dedicatedCouriers: 1, totalTeam: 37, limit: 47,
    });
    assert.equal(heavy.targetMet, false);
    assert.equal(heavy.additions, 1);
    assert.equal(heavy.couriers, 2);
    assert.equal(heavy.recommendedTargetMet, true);

    const calm = evaluateDeliveryPeaks({
        layout, hauling: { busy: 0.30, trips: 150 / 3600 }, recipes, dedicatedCouriers: 1, totalTeam: 20, limit: 30,
    });
    assert.equal(calm.targetMet, true);
    assert.equal(calm.additions, 0);
    assert.equal(calm.couriers, 1);

    // Respect RV limit: when no free slots remain, record shortfall without exceeding limit.
    const capped = evaluateDeliveryPeaks({
        layout, hauling: { busy: 0.6908, trips: 400 / 3600 }, recipes, dedicatedCouriers: 1, totalTeam: 47, limit: 47,
    });
    assert.equal(capped.additions, 0);
    assert.equal(capped.shortfall, 1);
    assert.equal(capped.recommendedTargetMet, false);
});

test('addDeliveryHelpers adds Delivery support and lowers grower hauling share while conserving total hauling', () => {
    const layout = {
        storages: [{ x: 10, y: 10, w: 2, h: 2 }],
        pieces: [{
            members: [
                { facility: 'Woodworking Bench', crop: 'rough_lumber', x: 12, y: 10, w: 2, h: 2, stockLimit: 20, weight: 61, batchWeight: 122, jobs: [{ item: 'rough_lumber', rate: 122 / 3600 }] },
                { facility: 'Farmland', crop: 'quick_agave', x: 0, y: 0, w: 2, h: 2, stockLimit: 40, weight: 24, batchWeight: 48 },
            ],
        }],
    };
    const recipes = [
        { name: 'rough_lumber', facility: 'Woodworking Bench', yieldAmount: 4 },
        { name: 'quick_agave', facility: 'Farmland', yieldAmount: 10, jobs: [['Reclaiming', 'Earth', 1]], job_workloads: [['Reclaiming', 5]] },
    ];
    const hauling = {
        busy: 0.70,
        trips: 400 / 3600,
        courierLevel: 4,
        tripSites: [{ point: [13, 11], returnFrom: [11, 11], rate: 400 / 3600 }],
    };
    const jobs = [
        { ability: 'Earth', level: 3, label: 'Reclaiming · Quick Agave', growing: true, busy: 0.35, siteKey: 'Farmland|quick_agave', visitsPerShare: 0.05 },
    ];
    const team = packMappedTeam({}, jobs, layout, hauling, hauling.busy, recipes, { preferMinimum: true });
    const growerBefore = team.shifts.find(s => s.tasks.has('Reclaiming · Quick Agave'));
    const haulBefore = growerBefore.tasks.get('Hauling to Storage Units') || 0;
    addDeliveryHelpers(team, {}, layout, hauling, recipes, 47, { preferMinimum: true });
    assert.equal(team.deliveryPeaks.additions, 1);
    assert.equal(team.shifts.filter(s => s.deliverySupport).length, 1);
    const growerAfter = team.shifts.find(s => s.tasks.has('Reclaiming · Quick Agave'));
    const haulAfter = growerAfter.tasks.get('Hauling to Storage Units') || 0;
    assert.ok(haulAfter < haulBefore - 0.05, `expected grower hauling to drop (${haulAfter.toFixed(3)} vs ${haulBefore.toFixed(3)})`);
    const totalHaul = team.shifts.reduce((s, sh) => s + (sh.tasks.get('Hauling to Storage Units') || 0), 0);
    assert.ok(Math.abs(totalHaul - 0.70) < 1e-6, `expected conserved hauling 0.70, got ${totalHaul}`);
});

test('evaluateDeliveryPeaks respects dedicatedCouriers=0 and correlated multi-plot crop waves', () => {
    const pieces = [{
        members: [
            { facility: 'Woodworking Bench', crop: 'rough_lumber', x: 12, y: 10, w: 2, h: 2, stockLimit: 40, weight: 160, batchWeight: 160, jobs: [{ item: 'rough_lumber', rate: 160 / 3600 }] },
            ...Array.from({ length: 36 }, (_, i) => ({
                facility: 'Farmland', crop: 'quick_agave', x: (i % 6) * 2, y: Math.floor(i / 6) * 2, w: 2, h: 2, weight: 2, batchWeight: 2,
            })),
        ],
    }];
    const layout = { storages: [{ x: 10, y: 10, w: 2, h: 2 }], pieces };
    const recipes = [{ name: 'rough_lumber', facility: 'Woodworking Bench', yieldAmount: 4 }];
    const info = tightestOutputBuffer(layout, recipes);
    assert.ok(info.batchFactor > 1.8, `expected multi-plot crop wave batchFactor > 1.8, got ${info.batchFactor}`);

    // Zero dedicated couriers must report targetMet=false and climb directly to the required count (2).
    const zero = evaluateDeliveryPeaks({
        layout, hauling: { busy: 0.385, trips: 230 / 3600 }, recipes, dedicatedCouriers: 0, totalTeam: 25, limit: 46,
    });
    assert.equal(zero.baseCouriers, 0);
    assert.equal(zero.targetMet, false);
    assert.equal(zero.couriers, 2);
    assert.equal(zero.additions, 2);
    assert.equal(zero.recommendedTargetMet, true);

    // One dedicated courier is still insufficient under the 36-plot wave at 38.5% load; 2 couriers pass.
    const one = evaluateDeliveryPeaks({
        layout, hauling: { busy: 0.385, trips: 230 / 3600 }, recipes, dedicatedCouriers: 1, totalTeam: 25, limit: 46,
    });
    assert.equal(one.targetMet, false);
    assert.equal(one.additions, 1);
    assert.equal(one.couriers, 2);
    assert.equal(one.recommendedTargetMet, true);
});
