import assert from 'node:assert/strict';
import test from 'node:test';

import { createShareUrl, readShareHash, urlWithoutShare } from '../web/share-config.js';

const setup = {
    facilityTiers: { Farmland: [{ count: 4, level: 2 }] },
    priorities: [{ target: 'coins', on: true }],
    roster: [{ name: 'Тёплый Анимо 🌾', count: 1 }],
    'mode-simple': false,
};

test('test_share_link_round_trips_unicode_setup', async () => {
    const url = new URL(await createShareUrl('https://example.com/aniimax/?view=home', setup));
    assert.equal(url.pathname, '/aniimax/');
    assert.equal(url.search, '?view=home');
    assert.equal(url.searchParams.has('config'), false);
    assert.deepEqual(await readShareHash(url.hash), setup);
    assert.equal(urlWithoutShare(url.href), 'https://example.com/aniimax/?view=home');
});

test('test_share_link_ignores_unrelated_fragments_and_rejects_invalid_data', async () => {
    assert.equal(await readShareHash('#help'), null);
    await assert.rejects(readShareHash('#config=v2.abcd'));
    await assert.rejects(readShareHash('#config=v1.not-valid!'));
    await assert.rejects(readShareHash('#config=v1.e30'));
    assert.equal(urlWithoutShare('https://example.com/#section=help&config=v1.e30'), 'https://example.com/#section=help');
});

test('test_share_link_rejects_oversized_setup', async () => {
    await assert.rejects(createShareUrl('https://example.com/', {
        facilityTiers: {},
        note: 'a'.repeat(1_000_000),
    }));
});

test('test_share_link_compresses_repeated_data_losslessly', async () => {
    const fullSetup = { ...setup, roster: Array.from({ length: 50 }, (_, i) => ({
        name: `Aniimo ${i}`,
        count: 2,
        abilities: { Gathering: 3, Crafting: 2 },
    })) };
    const url = new URL(await createShareUrl('https://example.com/', fullSetup));
    assert.ok(url.href.length < JSON.stringify(fullSetup).length);
    assert.deepEqual(await readShareHash(url.hash), fullSetup);
});

test('a roster-only link keeps empty cells and does not require facility settings', async () => {
    const roster = {
        kind: 'roster', roster: [{ count: 1, name: 'Whirlbite', abilities: { Water: 4 } }],
        rosterSlots: [null, null, 0, null, null],
    };
    const url = new URL(await createShareUrl('https://example.com/', roster));
    assert.deepEqual(await readShareHash(url.hash), roster);
    const invalid = new URL(await createShareUrl('https://example.com/', { ...roster, rosterSlots: [] }));
    await assert.rejects(readShareHash(invalid.hash), /Invalid shared config/);
});

test('share link round-trips multi-stage and micromanagement settings', async () => {
    const withMicro = {
        ...setup,
        multiStage: {
            targetRv: 22,
            includeProcessing: true,
            micromanagement: true,
            micromanagementIncludeFields: true,
            dailyCoinExpense: 150000,
            coinsHave: 2000000,
            stock: { mineral_sand: 5000, wood_block: 120 },
        },
    };
    const url = new URL(await createShareUrl('https://example.com/', withMicro));
    assert.deepEqual(await readShareHash(url.hash), withMicro);
});
