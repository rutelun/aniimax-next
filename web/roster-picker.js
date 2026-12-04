import catalog from './aniimo-catalog.json' with { type: 'json' };
import portraits from './aniimo-portraits.json?v=game-heads' with { type: 'json' };

export const rosterFormName = ({ name, form }) => form ? `${name} (${form})` : name;

const normalized = text => text.toLowerCase().replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
const matches = (text, terms) => terms.every(term => text.includes(term));
const tokens = text => normalized(text).split(' ').filter(Boolean);
const entries = catalog.entries;
const byId = new Map(entries.map(entry => [entry.id, entry]));
const byName = new Map(entries.map(entry => [normalized(rosterFormName(entry)), entry]));
const catalogOrder = (a, b) => a.name.localeCompare(b.name) || Number(!!a.form) - Number(!!b.form)
    || (a.form ?? '').localeCompare(b.form ?? '');
const browse = [...entries].sort(catalogOrder);
const pageSize = 30;

export function rosterCatalogId(id, name = '') {
    return byId.get(id)?.id ?? byName.get(normalized(name))?.id;
}

export function rosterCatalogFamily(id, name = '') {
    return byId.get(rosterCatalogId(id, name))?.family ?? null;
}

export function aniimoPortrait(id) {
    return Object.hasOwn(portraits, id) ? portraits[id] : '';
}

export const PICKER_ELEMENTS = ['Fire', 'Grass', 'Water', 'Earth', 'Lightning', 'Ice', 'Wind', 'Dark', 'Light'];

const isPrismanaCatalogEntry = entry => Boolean(entry?.id?.includes('prismana') || /\bprismana\b/i.test(entry?.form ?? ''));

export function searchRosterCatalog(query) {
    const terms = tokens(query);
    if (!terms.length) return [];
    return entries.filter(entry => matches(normalized(rosterFormName(entry)), terms))
        .sort((a, b) => Number(b.name.toLowerCase().startsWith(terms[0])) - Number(a.name.toLowerCase().startsWith(terms[0]))
            || catalogOrder(a, b));
}

export function filterRosterCatalog({ query = '', element = null, prismana = 'any' } = {}) {
    let list = tokens(query).length ? searchRosterCatalog(query) : browse;
    if (element) list = list.filter(entry => (entry.abilities?.[element] ?? 0) > 0);
    if (prismana === 'prismana') list = list.filter(isPrismanaCatalogEntry);
    else if (prismana === 'non-prismana') list = list.filter(entry => !isPrismanaCatalogEntry(entry));
    return list;
}

export function attachRosterPicker(editor, { add, manual, label, paint, tr }) {
    const dialog = editor.querySelector('#roster-picker-dialog');
    const search = editor.querySelector('#roster-catalog-search');
    const results = editor.querySelector('#roster-catalog-results');
    const scrollArea = results.parentElement;
    const filterInput = editor.querySelector('#roster-filter');
    const elementBar = dialog.querySelector('[data-catalog-elements]');
    const prismanaBar = dialog.querySelector('[data-catalog-prismana]');
    const confirmBtn = dialog.querySelector('[data-catalog-confirm]');
    const more = dialog.querySelector('[data-catalog-more]');
    const empty = dialog.querySelector('[data-catalog-empty]');
    let shown = 0;
    let found = browse;
    let selectedElement = null;
    let prismanaFilter = 'any';
    const picked = new Map();
    let confirmMode = null;

    const totalPickedCount = () => [...picked.values()].reduce((sum, n) => sum + n, 0);

    function filter() {
        const terms = tokens(filterInput.value);
        for (const card of editor.querySelectorAll('[data-roster-tile]')) {
            card.hidden = !matches(normalized(label(Number(card.dataset.rosterTile))), terms);
        }
    }

    function syncConfirm() {
        if (!confirmBtn) return;
        const count = totalPickedCount();
        confirmBtn.disabled = count === 0;
        confirmBtn.textContent = count ? tr('Add ({n})').replace('{n}', String(count)) : tr('Add');
    }

    function syncCardState(card, id) {
        if (!card) return;
        const count = picked.get(id) || 0;
        const tile = card.querySelector('.roster-tile');
        const badge = card.querySelector('.roster-pick-badge');
        const countEl = card.querySelector('.roster-pick-count');
        tile?.classList.toggle('is-picked', count > 0);
        tile?.setAttribute('aria-pressed', String(count > 0));
        if (badge) badge.hidden = count === 0;
        if (countEl) countEl.textContent = count > 0 ? `×${count}` : '';
    }

    function syncFilterButtons() {
        elementBar?.querySelectorAll('[data-element]').forEach(btn => {
            const el = btn.dataset.element || null;
            btn.setAttribute('aria-pressed', String(el === selectedElement));
        });
        prismanaBar?.querySelectorAll('[data-prismana]').forEach(btn => {
            btn.setAttribute('aria-pressed', String(btn.dataset.prismana === prismanaFilter));
        });
    }

    function showMore() {
        const cards = found.slice(shown, shown + pageSize).map(entry => {
            const card = document.createElement('div');
            card.className = 'roster-pick-card';
            card.dataset.pickId = entry.id;

            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'roster-tile';
            button.dataset.catalogEntry = entry.id;
            button.innerHTML = paint(entry, rosterFormName(entry));

            const badge = document.createElement('span');
            badge.className = 'roster-pick-badge';
            const countEl = document.createElement('span');
            countEl.className = 'roster-pick-count';
            const dec = document.createElement('button');
            dec.type = 'button';
            dec.className = 'roster-pick-dec';
            dec.dataset.catalogDec = entry.id;
            dec.setAttribute('aria-label', tr('Remove one'));
            dec.title = tr('Remove one');
            dec.textContent = '−';
            badge.append(countEl, dec);

            card.append(button, badge);
            syncCardState(card, entry.id);
            return card;
        });
        results.append(...cards);
        shown += cards.length;
        more.hidden = shown >= found.length;
        empty.hidden = found.length !== 0;
    }

    function showResults() {
        found = filterRosterCatalog({ query: search.value, element: selectedElement, prismana: prismanaFilter });
        shown = 0;
        results.replaceChildren();
        showMore();
        scrollArea.scrollTop = 0;
    }

    function addOne(button) {
        const id = button?.dataset.catalogEntry;
        if (!byId.has(id)) return;
        picked.set(id, (picked.get(id) || 0) + 1);
        syncCardState(button.closest('.roster-pick-card'), id);
        syncConfirm();
    }

    function removeOne(button) {
        const id = button?.dataset.catalogDec;
        const next = (picked.get(id) || 0) - 1;
        if (next <= 0) picked.delete(id);
        else picked.set(id, next);
        syncCardState(button.closest('.roster-pick-card'), id);
        syncConfirm();
    }

    function confirmPicked() {
        if (!totalPickedCount()) return;
        confirmMode = 'picked';
        dialog.close();
    }

    dialog.addEventListener('close', () => {
        const mode = confirmMode;
        const chosen = [];
        for (const [id, count] of picked) {
            const entry = byId.get(id);
            if (!entry) continue;
            for (let n = 0; n < count; n++) chosen.push(entry);
        }
        confirmMode = null;
        picked.clear();
        if (!mode) return;
        filterInput.value = '';
        if (mode === 'manual') manual();
        else if (chosen.length) add(chosen);
    });
    dialog.querySelector('[data-catalog-manual]').addEventListener('click', () => {
        confirmMode = 'manual';
        dialog.close();
    });
    confirmBtn?.addEventListener('click', confirmPicked);
    elementBar?.addEventListener('click', event => {
        const btn = event.target.closest('[data-element]');
        if (!btn) return;
        const el = btn.dataset.element || null;
        selectedElement = el && el === selectedElement ? null : el;
        syncFilterButtons();
        showResults();
    });
    prismanaBar?.addEventListener('click', event => {
        const btn = event.target.closest('[data-prismana]');
        if (!btn) return;
        prismanaFilter = btn.dataset.prismana || 'any';
        syncFilterButtons();
        showResults();
    });
    more.addEventListener('click', () => {
        const previous = results.lastElementChild;
        showMore();
        previous?.nextElementSibling?.querySelector('.roster-tile')?.focus();
    });
    search.addEventListener('input', showResults);
    search.addEventListener('keydown', event => {
        const first = results.querySelector('button.roster-tile');
        if (event.key === 'ArrowDown' && first) {
            event.preventDefault();
            first.focus();
        } else if (event.key === 'Enter') {
            event.preventDefault();
            if (totalPickedCount() > 0) confirmPicked();
            else if (first?.dataset.catalogEntry) {
                picked.set(first.dataset.catalogEntry, 1);
                confirmPicked();
            }
        }
    });
    results.addEventListener('click', event => {
        const decBtn = event.target.closest('[data-catalog-dec]');
        if (decBtn) {
            removeOne(decBtn);
            return;
        }
        addOne(event.target.closest('[data-catalog-entry]'));
    });
    filterInput.addEventListener('input', filter);
    return {
        filter,
        open() {
            search.value = '';
            selectedElement = null;
            prismanaFilter = 'any';
            picked.clear();
            confirmMode = null;
            elementBar?.setAttribute('aria-label', tr('Filter by element'));
            elementBar?.querySelectorAll('[data-element]').forEach(btn => {
                const el = btn.dataset.element;
                if (!el) btn.textContent = tr('All');
                else {
                    const name = tr(el);
                    btn.title = name;
                    btn.setAttribute('aria-label', name);
                    const img = btn.querySelector('img');
                    if (img?.complete && img.naturalWidth > 0) img.classList.add('loaded');
                }
            });
            prismanaBar?.setAttribute('aria-label', tr('Filter by form'));
            const prisLabels = { any: 'Any', prismana: 'Prismana', 'non-prismana': 'Non-Prismana' };
            prismanaBar?.querySelectorAll('[data-prismana]').forEach(btn => {
                const key = prisLabels[btn.dataset.prismana];
                if (key) btn.textContent = tr(key);
            });
            syncFilterButtons();
            syncConfirm();
            showResults();
            more.textContent = tr('Load more Aniimo');
            dialog.showModal();
        },
    };
}
