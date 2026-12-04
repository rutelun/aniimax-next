import test from 'node:test';
import assert from 'node:assert/strict';
import { aniimoPortrait, filterRosterCatalog, PICKER_ELEMENTS, rosterCatalogId, rosterCatalogFamily, rosterFormName, searchRosterCatalog } from '../web/roster-picker.js';

test('legacy saved workers recover new Leisure families by catalog ID or name', () => {
    assert.equal(rosterCatalogFamily('pouchwisp-prismana', 'Nickname'), '1063');
    assert.equal(rosterCatalogFamily(undefined, 'Sugartini (Prismana Form)'), '1059');
    assert.equal(rosterCatalogFamily(undefined, 'Unknown'), null);
});

test('the picker distinguishes the base form and prefills alternate form skills', () => {
    const matches = searchRosterCatalog('stellarys');
    assert.equal(rosterFormName(matches[0]), 'Stellarys');
    const [rainfall, ...rest] = searchRosterCatalog('Stellarys (Rainfall)');
    assert.equal(rest.length, 0);
    assert.equal(rosterFormName(rainfall), 'Stellarys (Rainfall Form)');
    assert.deepEqual(rainfall.abilities, { Water: 2, Dark: 3, Leisure: 3 });
    assert.equal(rainfall.family, '1001');
});

test('saved names acquire the right portrait and nicknames keep their selected form', () => {
    const base = rosterCatalogId(undefined, 'Whirlbite');
    const form = rosterCatalogId(undefined, 'Whirlbite (Prismana Form)');
    assert.ok(aniimoPortrait(base));
    assert.ok(aniimoPortrait(form));
    assert.notEqual(aniimoPortrait(base), aniimoPortrait(form));
    assert.match(aniimoPortrait(form), /\/UI_PetHead_1039301\.webp\b/);
    assert.equal(rosterCatalogId(form, 'My nickname'), form);
    assert.equal(rosterCatalogId('invalid', 'Whirlbite'), base);
    assert.equal(aniimoPortrait(undefined), '');
});

test('filterRosterCatalog filters by element, prismana form, and combined query', () => {
    const all = filterRosterCatalog();
    const prismana = filterRosterCatalog({ prismana: 'prismana' });
    const nonPrismana = filterRosterCatalog({ prismana: 'non-prismana' });
    assert.equal(all.length, prismana.length + nonPrismana.length);
    assert.ok(prismana.every(e => e.id.includes('prismana') || /\bprismana\b/i.test(e.form ?? '')));
    assert.ok(nonPrismana.every(e => !e.id.includes('prismana') && !/\bprismana\b/i.test(e.form ?? '')));

    assert.equal(PICKER_ELEMENTS.length, 9);
    const fire = filterRosterCatalog({ element: 'Fire' });
    assert.ok(fire.length > 0 && fire.every(e => (e.abilities?.Fire ?? 0) > 0));

    const combined = filterRosterCatalog({ query: 'blazen', element: 'Dark', prismana: 'prismana' });
    assert.equal(combined.length, 1);
    assert.equal(combined[0].id, 'blazen-prismana');
});
