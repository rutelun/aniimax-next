import { translate } from './i18n.js?v=ux-refresh-7';
import { MAX_HOME_LEVEL } from './facility-config.js';
import { rosterCatalogId, aniimoPortrait } from './roster-picker.js';
import { materialChains } from './material-flow-schedule.js';

const STORAGE_KEY = 'aniimax-multi-stage-v1';
const CATEGORIES = ['Farm & Woods', 'Mining & Water', 'Kitchen', 'Crafting', 'Other'];
const PINNED_IDS = new Set();
const RESOURCE_FACILITIES = new Set([
    'Farmland', 'Woodland', 'Mine', 'Well',
    'Tidewhisper Sandcastle', 'Dewy House', 'Nimbus Bed', 'Starfall Hammock', 'Floral Windmill',
]);
const LEISURE_FACILITIES = new Set([
    'Tidewhisper Sandcastle', 'Dewy House', 'Nimbus Bed', 'Starfall Hammock', 'Floral Windmill',
]);
const RV_MAT_FACILITIES = new Set(['Woodworking Bench', 'Chimney Kiln']);
function facilitySortRank(fac) {
    if (fac === 'Farmland') return 0;
    if (fac === 'Woodland') return 1;
    if (fac === 'Well') return 2;
    if (fac === 'Mine') return 3;
    if (LEISURE_FACILITIES.has(fac)) return 4;
    if (RV_MAT_FACILITIES.has(fac)) return 5;
    return 6;
}

const FAC_CAT = {
    'Farmland': 'Farm & Woods',
    'Woodland': 'Farm & Woods',
    'Mine': 'Mining & Water',
    'Well': 'Mining & Water',
    'Carousel Mill': 'Kitchen',
    'Claw Game Cooker': 'Kitchen',
    'Jukebox Dryer': 'Kitchen',
    'Simmering Pot': 'Kitchen',
    'Bouncy Brew Keg': 'Kitchen',
    'Blazing Stove': 'Kitchen',
    'Pickling Jar': 'Kitchen',
    'Crafting Table': 'Crafting',
    'Joy Wheel Loom': 'Crafting',
    'Phonolfactory Table': 'Crafting',
    'Woodworking Bench': 'Crafting',
    'Chimney Kiln': 'Crafting',
    'Dance Pad Polisher': 'Crafting',
    'Aniipod Maker': 'Crafting',
};

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const formatName = (id) => String(id).split('_').map(w => w ? w[0].toUpperCase() + w.slice(1) : '').join(' ');

function formatCompact(n) {
    const v = Number(n || 0);
    if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (Math.abs(v) >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.?0+$/, '')}k`;
    return Math.round(v).toLocaleString();
}

function formatDurationDays(days) {
    if (!Number.isFinite(days)) return '∞';
    const totalHours = Math.max(0, Math.round(days * 24));
    const d = Math.floor(totalHours / 24);
    const h = totalHours % 24;
    const dLbl = translate('d');
    const hLbl = translate('h');
    if (d > 0 && h > 0) return `${d}${dLbl} ${h}${hLbl}`;
    if (d > 0) return `${d}${dLbl}`;
    return `${h}${hLbl}`;
}

function loadState() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
            const parsed = JSON.parse(raw);
            const stock = parsed.stock && typeof parsed.stock === 'object' ? { ...parsed.stock } : {};
            const legacySand = Math.max(0, Number(parsed.sandHave) || 0);
            const legacyWood = Math.max(0, Number(parsed.woodHave) || 0);
            if (legacySand > 0 && !(stock.mineral_sand > 0)) stock.mineral_sand = legacySand;
            if (legacyWood > 0 && !(stock.wood_block > 0)) stock.wood_block = legacyWood;
            return {
                targetRv: Number(parsed.targetRv) || 0,
                includeProcessing: !!parsed.includeProcessing,
                micromanagement: !!parsed.micromanagement,
                micromanagementIncludeFields: !!parsed.micromanagementIncludeFields,
                dailyCoinExpense: Math.max(0, Number(parsed.dailyCoinExpense) || 0),
                coinsHave: Math.max(0, Number(parsed.coinsHave) || 0),
                sandHave: 0,
                woodHave: 0,
                stock,
            };
        }
    } catch (_) { /* ignore storage errors */ }
    return { targetRv: 0, includeProcessing: false, micromanagement: false, micromanagementIncludeFields: false, dailyCoinExpense: 0, coinsHave: 0, sandHave: 0, woodHave: 0, stock: {} };
}

function saveState(state) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) { /* ignore */ }
}

function buildChains(allItems) {
    const chains = {};
    const usedIn = new Map();
    for (const item of allItems || []) {
        if (!chains[item.name]) {
            const inputs = (item.raw_materials || []).map((id, idx) => ({
                id,
                qty: (item.required_amount || [])[idx] ?? 1,
            }));
            chains[item.name] = {
                facility: item.facility || '',
                category: FAC_CAT[item.facility] || 'Other',
                inputs,
                chains: [],
                more: 0,
            };
        }
        for (const mat of item.raw_materials || []) {
            if (!usedIn.has(mat)) usedIn.set(mat, new Set());
            usedIn.get(mat).add(item.name);
        }
    }
    for (const [id, info] of Object.entries(chains)) {
        const next1 = [...(usedIn.get(id) || [])];
        const paths = [];
        for (const n1 of next1) {
            const next2 = [...(usedIn.get(n1) || [])];
            if (!next2.length) {
                paths.push([n1]);
            } else {
                for (const n2 of next2.slice(0, 2)) paths.push([n1, n2]);
            }
        }
        info.chains = paths.slice(0, 4);
        info.more = Math.max(0, paths.length - 4);
    }
    return chains;
}

export function initMultiStageUi({ getHomeLevel, onChange }) {
    const state = loadState();
    let sprites = [];
    let chains = {};
    let facIcons = {};
    let petIcons = {};
    let activeCat = 'All';
    let lastResult = null;
    let activeStageIdx = 0;
    let activePhaseIdx = 0;
    let rateUnit = 'hour';
    let currentRenderBody = null;
    const doneByStage = {};
    const itemEnvMap = new Map();
    let activeActionCat = 'All';
    let hideDone = false;
    const boughtSeeds = new Set();
    let stageSeeds = [];
    let stagePlanRecipes = [];
    let stagePlan = null;
    let stagePlanDays = null;
    let stageRecipeMeta = {};
    let stageSwitchRecipeMeta = {};
    let stageSwitchRecipeMetaByPhase = null;
    let seedsHorizonLabel = '';
    let onGotoLayoutCb = null;
    let onOpenClimateGuideCb = null;
    let getClimateDiagramsCb = null;
    let isMultiStageVisible = false;

    const mainTooltip = document.getElementById('ms-main-tooltip');
    const modalTooltip = document.getElementById('ms-modal-tooltip');
    const stockSummary = document.getElementById('ms-stock-summary');
    const invCategories = document.getElementById('ms-inv-categories');
    const clearBtn = document.getElementById('ms-clear-stock');
    const clearDialog = document.getElementById('ms-clear-confirm-dialog');
    const bpDialog = document.getElementById('ms-backpack-dialog');
    const bpSearch = document.getElementById('ms-bp-search');
    const bpCatsEl = document.getElementById('ms-bp-cats');
    const bpScroll = document.getElementById('ms-bp-scroll');

    const expInput = document.getElementById('ms-coins-expense');
    const coinsInput = document.getElementById('ms-coins-have');
    const sandInput = document.getElementById('ms-sand-have');
    const woodInput = document.getElementById('ms-wood-have');

    if (expInput) expInput.value = String(state.dailyCoinExpense || 0);
    if (coinsInput) coinsInput.value = String(state.coinsHave || 0);
    if (sandInput) sandInput.value = String(state.sandHave || 0);
    if (woodInput) woodInput.value = String(state.woodHave || 0);

    const resolveSpriteId = (rawId) => {
        let s = String(rawId || '');
        let variantTag = '';
        if (/_e\d+$/.test(s)) { variantTag = 'E'; s = s.replace(/_e\d+$/, ''); }
        if (s.endsWith('__uncovered')) s = s.replace(/__uncovered$/, '');
        if (sprites.indexOf(s) >= 0) return { spriteId: s, variantTag };
        if (/^quick_/.test(s)) {
            variantTag = variantTag || 'Q';
            s = s.replace(/^quick_/, '');
        } else if (/^(premium|advanced)_/.test(s)) {
            variantTag = variantTag || '★';
            s = s.replace(/^(premium|advanced)_/, '');
        }
        return { spriteId: s, variantTag };
    };

    const makeSprite = (id, size = 38) => {
        const { spriteId, variantTag } = resolveSpriteId(id);
        const idx = sprites.indexOf(spriteId);
        let core;
        if (idx >= 0) {
            core = document.createElement('span');
            core.className = 'item-sprite';
            core.style.width = `${size}px`;
            core.style.height = `${size}px`;
            core.style.backgroundSize = `${size * 16}px auto`;
            core.style.backgroundPosition = `${-(idx % 16) * size}px ${-Math.floor(idx / 16) * size}px`;
        } else {
            core = document.createElement('span');
            core.className = 'sprite-fallback';
            core.style.width = `${size}px`;
            core.style.height = `${size}px`;
            const letters = formatName(spriteId).split(' ').map(w => w[0] || '').join('').slice(0, 2).toUpperCase() || '?';
            core.textContent = letters;
        }
        if (!variantTag || size < 24) return core;
        const wrap = document.createElement('span');
        wrap.className = 'sprite-wrap';
        wrap.appendChild(core);
        const tag = document.createElement('span');
        tag.className = 'sprite-var-tag';
        tag.textContent = variantTag;
        wrap.appendChild(tag);
        return wrap;
    };

    const MODULE_SVG_PATHS = {
        'Ecological Module': '<path d="M12 3c-4.5 2-7 6.2-7 10a7 7 0 0 0 14 0c0-3.8-2.5-8-7-10Zm0 5v8m0-5c1.8-1 3-2.5 3.5-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
        'Crafting Module': '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
        'Kitchen Module': '<path d="M12 3c1.5 2.5 4 4.5 4 8a4 4 0 1 1-8 0c0-2 .8-3.5 1.8-4.8.4 1.2 1.2 1.8 2.2 1.8-.3-1.8 0-3.5 0-5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
        'Resource Detector': '<circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M12 12l5.5-5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
        'Power Module': '<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
    };

    const makeFacIcon = (name, size = 36) => {
        const id = facIcons[name];
        if (id) {
            const img = document.createElement('img');
            img.className = 'fac-icon';
            img.style.width = `${size}px`;
            img.style.height = `${size}px`;
            img.src = `https://aniimo.gamevault.in/generated/media/items/ui_item_${id}.webp`;
            img.alt = name;
            return img;
        }
        const wrap = document.createElement('span');
        wrap.className = 'fac-icon';
        wrap.setAttribute('role', 'img');
        wrap.setAttribute('aria-label', name);
        wrap.style.cssText = `width:${size}px;height:${size}px;display:inline-flex;align-items:center;justify-content:center;border-radius:8px;border:1px solid var(--border);background:color-mix(in srgb, var(--accent) 14%, var(--surface));color:var(--accent);`;
        const path = MODULE_SVG_PATHS[name] || '<polygon points="12,3 20,7.5 20,16.5 12,21 4,16.5 4,7.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>';
        wrap.innerHTML = `<svg width="${Math.round(size * 0.62)}" height="${Math.round(size * 0.62)}" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
        return wrap;
    };

    const makePetIcon = (name, size = 36, extraCls = '') => {
        const text = String(name || '');
        if (/Lv\.\d+|^Lightning$/i.test(text)) {
            const badge = document.createElement('span');
            badge.className = `fac-svg-icon ${extraCls}`;
            badge.style.width = `${size}px`;
            badge.style.height = `${size}px`;
            badge.style.fontSize = `${Math.max(10, Math.round(size * 0.28))}px`;
            badge.style.fontWeight = '700';
            badge.textContent = text.split(' ')[0].slice(0, 4);
            badge.title = text;
            return badge;
        }
        const img = document.createElement('img');
        img.className = `pet-icon ${extraCls}`;
        img.style.width = `${size}px`;
        img.style.height = `${size}px`;
        const norm = text
            .toLowerCase()
            .replace(/\s*\(([^)]*?)\s*form\)/gi, '-$1')
            .replace(/[()]/g, '')
            .trim()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '');
        const baseNorm = norm.split('-')[0];
        const key = text.toLowerCase().replace(/\s+/g, '_');
        const catId = rosterCatalogId(null, text);
        const src = (catId && aniimoPortrait(catId))
            || petIcons[norm] || petIcons[text] || petIcons[key] || petIcons[text.toLowerCase()] || petIcons[baseNorm];
        if (src) img.src = src;
        img.title = text;
        img.onerror = () => {
            const badge = document.createElement('span');
            badge.className = `fac-svg-icon ${extraCls}`;
            badge.style.width = `${size}px`;
            badge.style.height = `${size}px`;
            badge.style.fontSize = `${Math.max(10, Math.round(size * 0.28))}px`;
            badge.style.fontWeight = '700';
            badge.textContent = text.slice(0, 3);
            img.replaceWith(badge);
        };
        img.alt = text;
        return img;
    };

    const renderTooltipContent = (tooltipEl, id, meta = null) => {
        if (!tooltipEl) return;
        const { spriteId } = resolveSpriteId(id);
        const info = chains[id] || chains[spriteId] || { facility: '', category: 'Other', inputs: [], chains: [], more: 0 };
        const metaParts = [translate(info.category), info.facility].filter(Boolean);
        tooltipEl.innerHTML = '';

        const head = document.createElement('div');
        head.className = 'tt-head';
        head.appendChild(makeSprite(id, 28));
        const titleWrap = document.createElement('div');
        titleWrap.innerHTML = `<div class="tt-name">${esc(formatName(id))}</div><div class="tt-meta">${esc(metaParts.join(' · '))}</div>`;
        head.appendChild(titleWrap);
        tooltipEl.appendChild(head);

        if (meta && (meta.electric || meta.workers?.length || meta.loadPct != null)) {
            const wSec = document.createElement('div');
            wSec.className = 'tt-sec';
            wSec.innerHTML = `<div class="tt-label">${esc(translate('Assigned'))}</div>`;
            const wRow = document.createElement('div');
            wRow.className = 'tt-worker-row';
            const loadPct = meta.loadPct ?? 100;
            if (meta.electric) {
                const pill = document.createElement('span');
                pill.className = 'tt-worker-pill';
                pill.textContent = `⚡ ${translate('E-mode')}`;
                wRow.appendChild(pill);
            } else {
                const workerList = (meta.workers || []).map(w => typeof w === 'string' ? { name: w, portrait: null, trait: '' } : w);
                workerList.forEach((w) => {
                    const pill = document.createElement('span');
                    pill.className = 'tt-worker-pill';
                    pill.appendChild(makeHexWorkerBadge({ portrait: w.portrait, label: w.name, trait: w.trait || '', loadPct, locked: !!w.locked }));
                    const nm = document.createElement('span');
                    nm.textContent = w.name;
                    pill.appendChild(nm);
                    if (w.locked) {
                        const lk = document.createElement('span');
                        lk.className = 'wtd5-pop-lock';
                        lk.textContent = `🔒 ${translate('Lock')}`;
                        pill.appendChild(lk);
                    }
                    wRow.appendChild(pill);
                });
            }
            if (meta.loadPct != null) {
                const lp = document.createElement('span');
                lp.className = 'tt-load-pill';
                lp.textContent = `${translate('Load')} ${meta.loadPct}%`;
                wRow.appendChild(lp);
            }
            wSec.appendChild(wRow);
            tooltipEl.appendChild(wSec);
        }

        if (info.inputs?.length) {
            const sec = document.createElement('div');
            sec.className = 'tt-sec';
            sec.innerHTML = `<div class="tt-label">${esc(translate('Recipe inputs'))}</div>`;
            const row = document.createElement('div');
            row.className = 'tt-recipe-row';
            info.inputs.forEach((inp, idx) => {
                if (idx > 0) {
                    const plus = document.createElement('span');
                    plus.className = 'tt-arrow';
                    plus.textContent = '+';
                    row.appendChild(plus);
                }
                const slot = document.createElement('span');
                slot.className = 'tt-ing-slot';
                slot.appendChild(makeSprite(inp.id, 24));
                const txt = document.createElement('span');
                txt.textContent = inp.qty ? `×${inp.qty}` : formatName(inp.id);
                slot.appendChild(txt);
                row.appendChild(slot);
            });
            sec.appendChild(row);
            tooltipEl.appendChild(sec);
        }

        const chainsSec = document.createElement('div');
        chainsSec.className = 'tt-sec';
        if (info.chains?.length) {
            chainsSec.innerHTML = `<div class="tt-label">${esc(translate('Used in chains'))}</div>`;
            const ul = document.createElement('ul');
            ul.className = 'tt-chains';
            info.chains.forEach(ch => {
                const li = document.createElement('li');
                li.className = 'tt-chain-row';
                ch.forEach(stepId => {
                    const arr = document.createElement('span');
                    arr.className = 'tt-arrow';
                    arr.textContent = '→';
                    li.appendChild(arr);
                    const pill = document.createElement('span');
                    pill.className = 'tt-chain-pill';
                    pill.appendChild(makeSprite(stepId, 18));
                    pill.appendChild(document.createTextNode(formatName(stepId)));
                    li.appendChild(pill);
                });
                ul.appendChild(li);
            });
            chainsSec.appendChild(ul);
            if (info.more > 0) {
                const moreEl = document.createElement('div');
                moreEl.className = 'tt-more';
                moreEl.textContent = `+ ${info.more} ${translate('more chains')}`;
                chainsSec.appendChild(moreEl);
            }
        } else {
            chainsSec.innerHTML = `<div class="tt-label">${esc(translate('Usage'))}</div><div class="tt-meta">${esc(translate('Final product (sell / orders)'))}</div>`;
        }
        tooltipEl.appendChild(chainsSec);
    };

    const positionTooltip = (tooltipEl, anchor) => {
        const rect = anchor.getBoundingClientRect();
        const ttRect = tooltipEl.getBoundingClientRect();
        let left = rect.right + 8;
        if (left + ttRect.width > window.innerWidth - 10) left = rect.left - ttRect.width - 8;
        if (left < 10) left = clamp(rect.left, 10, window.innerWidth - ttRect.width - 10);
        const top = clamp(rect.top, 10, window.innerHeight - ttRect.height - 10);
        tooltipEl.style.left = `${left}px`;
        tooltipEl.style.top = `${top}px`;
    };

    const bindItemTooltip = (el, id, tooltipEl, meta = null) => {
        if (!el || !tooltipEl) return;
        el.addEventListener('mouseenter', () => {
            if (!el.matches(':hover')) return;
            renderTooltipContent(tooltipEl, id, meta);
            tooltipEl.hidden = false;
            positionTooltip(tooltipEl, el);
        });
        el.addEventListener('mouseleave', () => { tooltipEl.hidden = true; });
    };

    const updateSummary = () => {
        if (!stockSummary) return;
        const count = Object.keys(state.stock).length;
        const parts = [];
        if (state.coinsHave > 0) parts.push(`${formatCompact(state.coinsHave)} ${translate('coins_short')}`);
        if (state.sandHave > 0) parts.push(`${formatCompact(state.sandHave)} ${translate('sand_short')}`);
        if (state.woodHave > 0) parts.push(`${formatCompact(state.woodHave)} ${translate('wood_short')}`);
        if (state.dailyCoinExpense > 0) parts.push(`−${formatCompact(state.dailyCoinExpense)}/${translate('day')}`);
        if (count > 0) parts.push(`+${count} ${translate('items_short')}`);
        stockSummary.textContent = parts.length ? parts.join(' · ') : translate('Empty');
        if (clearBtn) clearBtn.hidden = count === 0;
    };

    const renderGrid = (focusId = null) => {
        if (!invCategories) return;
        if (mainTooltip) mainTooltip.hidden = true;
        invCategories.innerHTML = '';

        const entries = Object.entries(state.stock);
        if (entries.length === 0) {
            const grid = document.createElement('div');
            grid.className = 'inv-grid';
            const addTile = document.createElement('button');
            addTile.type = 'button';
            addTile.className = 'inv-add-tile';
            addTile.innerHTML = `+<span>${esc(translate('Add'))}</span>`;
            addTile.onclick = () => openBackpack('All');
            grid.appendChild(addTile);
            invCategories.appendChild(grid);
            updateSummary();
            return;
        }

        const grouped = Object.fromEntries(CATEGORIES.map(c => [c, []]));
        entries.forEach(([id, qty]) => {
            const cat = chains[id] && CATEGORIES.includes(chains[id].category) ? chains[id].category : 'Other';
            grouped[cat].push([id, qty]);
        });

        CATEGORIES.filter(cat => grouped[cat].length > 0).forEach(cat => {
            const groupEl = document.createElement('div');
            groupEl.className = 'stock-cat-group';
            groupEl.innerHTML = `<p class="stock-cat-title">${esc(translate(cat))}</p>`;
            const grid = document.createElement('div');
            grid.className = 'inv-grid';

            grouped[cat].forEach(([id, qty]) => {
                const slot = document.createElement('div');
                slot.className = 'inv-slot';

                const xBtn = document.createElement('button');
                xBtn.type = 'button';
                xBtn.className = 'inv-x';
                xBtn.textContent = '✕';
                xBtn.setAttribute('aria-label', `${translate('Remove')} ${formatName(id)}`);
                xBtn.onclick = () => { delete state.stock[id]; saveState(state); renderGrid(); onChange?.(); };

                const inp = document.createElement('input');
                inp.type = 'number';
                inp.min = '0';
                inp.className = 'inv-num';
                inp.value = String(qty);
                inp.setAttribute('aria-label', formatName(id));
                inp.oninput = () => {
                    state.stock[id] = Math.max(0, Number(inp.value) || 0);
                    saveState(state);
                    updateSummary();
                    onChange?.();
                };

                slot.appendChild(xBtn);
                slot.appendChild(makeSprite(id, 40));
                slot.appendChild(inp);
                bindItemTooltip(slot, id, mainTooltip);
                grid.appendChild(slot);

                if (focusId === id) setTimeout(() => { inp.focus(); inp.select(); }, 0);
            });

            const addTile = document.createElement('button');
            addTile.type = 'button';
            addTile.className = 'inv-add-tile';
            addTile.innerHTML = `+<span>${esc(translate('Add'))}</span>`;
            addTile.onclick = () => openBackpack(cat);
            grid.appendChild(addTile);

            groupEl.appendChild(grid);
            invCategories.appendChild(groupEl);
        });
        updateSummary();
    };

    const renderBackpackCats = () => {
        if (!bpCatsEl) return;
        const allCats = ['All', ...CATEGORIES];
        bpCatsEl.innerHTML = '';
        allCats.forEach(cat => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'bp-cat-chip';
            btn.textContent = translate(cat);
            btn.setAttribute('aria-pressed', String(cat === activeCat));
            btn.onclick = () => { activeCat = cat; renderBackpackCats(); renderBackpackGrid(); };
            bpCatsEl.appendChild(btn);
        });
    };

    const renderBackpackGrid = () => {
        if (!bpScroll || !bpSearch) return;
        if (modalTooltip) modalTooltip.hidden = true;
        const q = bpSearch.value.trim().toLowerCase();
        const available = sprites.filter(id =>
            !PINNED_IDS.has(id) &&
            !(id in state.stock) &&
            (!q || id.includes(q) || formatName(id).toLowerCase().includes(q))
        );
        bpScroll.innerHTML = '';
        const catsToShow = activeCat === 'All' ? CATEGORIES : [activeCat];
        let totalShown = 0;

        catsToShow.forEach(cat => {
            const items = available.filter(id => (chains[id]?.category || 'Other') === cat);
            if (!items.length) return;
            totalShown += items.length;

            const grp = document.createElement('div');
            grp.className = 'bp-group';
            if (activeCat === 'All') {
                grp.innerHTML = `<p class="bp-group-title">${esc(translate(cat))} (${items.length})</p>`;
            }
            const grid = document.createElement('div');
            grid.className = 'picker-icons';
            items.forEach(id => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'picker-icon-btn';
                btn.setAttribute('aria-label', formatName(id));
                btn.appendChild(makeSprite(id, 34));
                bindItemTooltip(btn, id, modalTooltip);
                btn.onclick = () => {
                    if (modalTooltip) modalTooltip.hidden = true;
                    state.stock[id] = 100;
                    saveState(state);
                    bpDialog.close();
                    renderGrid(id);
                    onChange?.();
                };
                grid.appendChild(btn);
            });
            grp.appendChild(grid);
            bpScroll.appendChild(grp);
        });

        if (totalShown === 0) {
            bpScroll.innerHTML = `<p class="hint small">${esc(translate('No matching items.'))}</p>`;
        }
    };

    function openBackpack(initialCat = 'All') {
        if (!bpDialog) return;
        activeCat = initialCat;
        if (bpSearch) bpSearch.value = '';
        renderBackpackCats();
        renderBackpackGrid();
        bpDialog.showModal();
        bpSearch?.focus();
    }

    expInput?.addEventListener('input', () => { state.dailyCoinExpense = Math.max(0, Number(expInput.value) || 0); saveState(state); updateSummary(); onChange?.(); });
    coinsInput?.addEventListener('input', () => { state.coinsHave = Math.max(0, Number(coinsInput.value) || 0); saveState(state); updateSummary(); onChange?.(); });
    sandInput?.addEventListener('input', () => { state.sandHave = Math.max(0, Number(sandInput.value) || 0); saveState(state); updateSummary(); onChange?.(); });
    woodInput?.addEventListener('input', () => { state.woodHave = Math.max(0, Number(woodInput.value) || 0); saveState(state); updateSummary(); onChange?.(); });
    clearBtn?.addEventListener('click', () => clearDialog?.showModal());
    document.getElementById('ms-clear-cancel')?.addEventListener('click', () => clearDialog?.close());
    document.getElementById('ms-clear-confirm')?.addEventListener('click', () => {
        state.stock = {};
        saveState(state);
        clearDialog?.close();
        renderGrid();
        onChange?.();
    });
    bpSearch?.addEventListener('input', renderBackpackGrid);
    bpScroll?.addEventListener('scroll', () => { if (modalTooltip) modalTooltip.hidden = true; }, { passive: true });
    document.getElementById('ms-bp-close')?.addEventListener('click', () => { if (modalTooltip) modalTooltip.hidden = true; bpDialog?.close(); });

    Promise.all([
        fetch('./product-icons.json?v=s2-288').then(r => r.json()).catch(() => []),
        fetch('./facility-icons.json?v=s2-288').then(r => r.json()).catch(() => ({})),
        fetch('./aniimo-portraits.json?v=s2-288').then(r => r.json()).catch(() => ({})),
    ]).then(([sp, fac, pets]) => {
        sprites = sp;
        facIcons = fac;
        petIcons = pets;
        const sandHead = document.getElementById('ms-core-sand-head');
        if (sandHead) {
            sandHead.prepend(makeSprite('mineral_sand', 18));
            bindItemTooltip(sandHead.closest('.core-item'), 'mineral_sand', mainTooltip);
        }
        const woodHead = document.getElementById('ms-core-wood-head');
        if (woodHead) {
            woodHead.prepend(makeSprite('wood_block', 18));
            bindItemTooltip(woodHead.closest('.core-item'), 'wood_block', mainTooltip);
        }
        renderGrid();
    });

    const getTargets = (cur) => {
        const seen = new Set();
        return [1, 2, 3].map(s => clamp(cur + s, cur + 1, MAX_HOME_LEVEL)).filter(v => {
            if (seen.has(v)) return false;
            seen.add(v);
            return true;
        });
    };

    const normalizeTargetRv = (cur) => {
        const targets = getTargets(cur);
        state.targetRv = clamp(state.targetRv || targets[0], targets[0], targets[targets.length - 1]);
        return { targets, target: state.targetRv };
    };

    const enhancePriorityList = (_listEl, curRv) => {
        const tabsEl = document.getElementById('goals-rv-tabs');
        const toggleEl = document.getElementById('ms-c6-toggle');
        const titleEl = document.getElementById('ms-c6-title');
        const subEl = document.getElementById('ms-c6-sub');
        const microToggleEl = document.getElementById('ms-micro-toggle');
        const microTitleEl = document.getElementById('ms-micro-title');
        const microSubEl = document.getElementById('ms-micro-sub');
        const microFieldsRow = document.getElementById('ms-micro-fields-row');
        const microFieldsToggleEl = document.getElementById('ms-micro-fields-toggle');
        const microFieldsTitleEl = document.getElementById('ms-micro-fields-title');
        const microFieldsSubEl = document.getElementById('ms-micro-fields-sub');

        if (microToggleEl) {
            microToggleEl.disabled = false;
            microToggleEl.checked = !!state.micromanagement;
            microToggleEl.closest('.ux-switch-row')?.classList.remove('disabled');
            if (!microToggleEl.dataset.msWired) {
                microToggleEl.dataset.msWired = '1';
                microToggleEl.addEventListener('change', (e) => {
                    state.micromanagement = !!e.target.checked;
                    saveState(state);
                    enhancePriorityList(null, getHomeLevel());
                    onChange?.();
                });
            }
        }
        if (microTitleEl) microTitleEl.textContent = translate('Switch recipes mid-plan');
        if (microSubEl) microSubEl.textContent = translate('Earns more coins by swapping building recipes a few times');
        if (microFieldsRow) microFieldsRow.hidden = !state.micromanagement;
        if (microFieldsToggleEl) {
            microFieldsToggleEl.disabled = !state.micromanagement;
            microFieldsToggleEl.checked = !!state.micromanagementIncludeFields;
            if (!microFieldsToggleEl.dataset.msWired) {
                microFieldsToggleEl.dataset.msWired = '1';
                microFieldsToggleEl.addEventListener('change', (e) => {
                    state.micromanagementIncludeFields = !!e.target.checked;
                    saveState(state);
                    onChange?.();
                });
            }
        }
        if (microFieldsTitleEl) microFieldsTitleEl.textContent = translate('Replant fields & woodlands');
        if (microFieldsSubEl) microFieldsSubEl.textContent = translate('Also swap crops and trees');

        if (!tabsEl) return;

        const isMax = curRv >= MAX_HOME_LEVEL;
        const rowEl = tabsEl.closest('.ux-row');
        if (rowEl) rowEl.classList.toggle('locked', isMax);

        if (isMax) {
            tabsEl.classList.add('locked');
            tabsEl.setAttribute('aria-disabled', 'true');
            tabsEl.innerHTML = `<button type="button" disabled aria-pressed="true">🔒 ${esc(translate('Max RV {rv}').replace('{rv}', String(MAX_HOME_LEVEL)))}</button>`;
            if (toggleEl) {
                toggleEl.checked = false;
                toggleEl.disabled = true;
                toggleEl.closest('.ux-switch-row')?.classList.add('disabled');
            }
            if (titleEl) titleEl.textContent = translate('Stockpile for new recipes');
            if (subEl) subEl.textContent = translate('Maximum level RV {rv}').replace('{rv}', String(MAX_HOME_LEVEL));
            return;
        }

        const { targets, target } = normalizeTargetRv(curRv);
        tabsEl.classList.remove('locked');
        tabsEl.removeAttribute('aria-disabled');
        tabsEl.innerHTML = targets.map(lvl =>
            `<button type="button" data-ms-rv="${lvl}" aria-pressed="${lvl === target}">RV ${lvl}</button>`
        ).join('');

        tabsEl.querySelectorAll('button[data-ms-rv]').forEach(btn => {
            btn.addEventListener('click', () => {
                state.targetRv = Number(btn.dataset.msRv);
                saveState(state);
                enhancePriorityList(null, curRv);
                onChange?.();
            });
        });

        if (toggleEl) {
            toggleEl.disabled = false;
            toggleEl.checked = !!state.includeProcessing;
            toggleEl.closest('.ux-switch-row')?.classList.remove('disabled');
            if (!toggleEl.dataset.msWired) {
                toggleEl.dataset.msWired = '1';
                toggleEl.addEventListener('change', (e) => {
                    state.includeProcessing = !!e.target.checked;
                    saveState(state);
                    enhancePriorityList(null, getHomeLevel());
                    onChange?.();
                });
            }
        }
        if (titleEl) {
            titleEl.textContent = translate('Stockpile for new RV {rv} recipes').replace('{rv}', String(target));
        }
        if (subEl) {
            subEl.textContent = translate('Earns more coins after leveling up');
        }
    };

    const climateBadge = (climate) => {
        if (!climate) return null;
        const span = document.createElement('span');
        const hot = /scorch|warm|hot/i.test(climate);
        const lightMode = /adequate|bright|light|sun/i.test(climate);
        const humid = /humid|wet/i.test(climate);
        span.className = `climate-badge${hot ? ' hot' : lightMode ? ' light-mode' : ''}`;
        span.textContent = `${hot ? '☀' : lightMode ? '💡' : humid ? '💧' : '❄'} ${translate(climate)}`;
        return span;
    };

    const makeClimateBtn = (spriteId, climate) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'climate-btn';
        btn.textContent = translate('Placement');
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const payload = { itemId: spriteId, itemName: formatName(spriteId), climate };
            if (onOpenClimateGuideCb) onOpenClimateGuideCb(payload);
            else onGotoLayoutCb?.();
        });
        return btn;
    };

    const resolvePetPortrait = (name, explicitPortrait = null) => {
        if (explicitPortrait) return explicitPortrait;
        if (!name || !petIcons) return null;
        const raw = String(name).trim();
        const paren = raw.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
        const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (paren) {
            const k1 = `${slug(paren[1])}-${slug(paren[2])}`;
            if (petIcons[k1]) return petIcons[k1];
            const k2 = slug(paren[1]);
            if (petIcons[k2]) return petIcons[k2];
        }
        const k = slug(raw);
        return petIcons[k] || null;
    };

    const makeHexWorkerBadge = ({ portrait = null, label = '', trait = '', electric = false, loadPct = 100, locked = false } = {}) => {
        const pct = Math.max(0, Math.min(100, loadPct ?? 100));
        const wrap = document.createElement('span');
        wrap.className = 'v4-hex-badge';
        if (label) wrap.title = label;

        const inner = document.createElement('span');
        inner.className = `v4-hex-inner${electric ? ' emode' : ''}`;
        if (electric) {
            inner.innerHTML = '<svg class="v4-emode-bolt" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2L4.5 13.5H11.5L10.5 22L19.5 10.5H12.5L13 2Z" fill="currentColor"/></svg>';
        } else if (portrait) {
            const img = document.createElement('img');
            img.src = portrait;
            img.alt = label || '';
            img.loading = 'lazy';
            img.decoding = 'async';
            img.referrerPolicy = 'no-referrer';
            inner.appendChild(img);
        } else {
            const txt = (label || '?').replace(/[^A-Za-zА-Яа-я0-9]/g, '').slice(0, 2).toUpperCase() || '?';
            inner.textContent = txt;
        }
        wrap.appendChild(inner);

        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('class', 'v4-hex-ring');
        svg.setAttribute('viewBox', '0 0 40 40');
        svg.setAttribute('aria-hidden', 'true');
        const track = document.createElementNS(svgNS, 'polygon');
        track.setAttribute('class', 'v4-hex-track');
        track.setAttribute('points', '20,2 36,11 36,29 20,38 4,29 4,11');
        const fill = document.createElementNS(svgNS, 'polygon');
        fill.setAttribute('class', `v4-hex-fill${electric ? ' emode' : ''}`);
        fill.setAttribute('points', '20,2 36,11 36,29 20,38 4,29 4,11');
        fill.setAttribute('pathLength', '100');
        fill.setAttribute('stroke-dasharray', `${pct} 100`);
        svg.append(track, fill);
        wrap.appendChild(svg);

        if (!electric && trait) {
            const badge = document.createElement('span');
            badge.className = 'v4-hex-trait';
            badge.setAttribute('aria-hidden', 'true');
            badge.textContent = trait;
            wrap.appendChild(badge);
        }
        if (!electric && locked) {
            const lk = document.createElement('span');
            lk.className = 'v4-hex-lock';
            lk.setAttribute('aria-hidden', 'true');
            lk.textContent = '🔒';
            wrap.appendChild(lk);
        }
        return wrap;
    };

    const normalizeRecipesForCards = (recipes = []) => {
        const out = [];
        const farmMerged = new Map();
        for (const it of recipes) {
            const isCrop = it.facility === 'Farmland' || it.facility === 'Woodland';
            if (!isCrop) {
                out.push(it);
                continue;
            }
            const pushFarm = (entry) => {
                const itemKeyId = entry.toId || entry.fromId;
                const mKey = `${entry.facility}|${entry.kind}|${itemKeyId}`;
                const prev = farmMerged.get(mKey);
                if (prev) {
                    prev.count += entry.count || 1;
                } else {
                    const copy = { ...entry, count: entry.count || 1 };
                    farmMerged.set(mKey, copy);
                    out.push(copy);
                }
            };
            if (it.kind === 'swap') {
                pushFarm({ ...it, kind: 'remove', toId: null, fromId: it.fromId });
                pushFarm({ ...it, kind: 'add', fromId: null, toId: it.toId });
            } else {
                pushFarm(it);
            }
        }
        return out;
    };

    const extractScheduleSwitches = (plan, durationDays) => {
        const schedule = plan?.recipe_schedule;
        if (!(schedule?.phases?.length > 1)) return [];
        const merged = new Map();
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
                    const afterHours = Math.max(1, Math.round(afterDays * 24));
                    const key = `f:${afterHours}:${info.facility}:${info.buildingNum}:${prevItem}:${job.item}`;
                    const prev = merged.get(key);
                    if (prev) prev.count += 1;
                    else merged.set(key, { afterDays, afterHours, facility: info.facility, buildingNum: info.buildingNum, count: 1, fromItem: prevItem, toItem: job.item, recurringDaily: false });
                }
                lastItemByBuilding.set(a.building, job.item);
            }
            elapsed += phase.duration || 0;
        }
        return Array.from(merged.values()).sort((a, b) => a.afterHours - b.afterHours || a.facility.localeCompare(b.facility) || (a.buildingNum || 0) - (b.buildingNum || 0));
    };

    const computeWorkshopInitialSlots = (plan, switches = [], hasAuthoritativeSwitches = false) => {
        const switchedFacs = new Set((switches || []).map(sw => sw.facility));
        const slotsByKey = new Map();
        const switchedSet = new Set();
        // When a multi-stage planner already computed authoritative stage switches & Day-0
        // diff.recipes (including 0-switch rare schedules), never let the solver's 24h cyclic
        // recipe_schedule override diff.recipes or hide higher-tier units (#3, #4).
        if (hasAuthoritativeSwitches) {
            return { slotsByKey, switchedSet, switchedFacs };
        }
        const schedule = plan?.recipe_schedule;
        if (schedule?.phases?.length > 0 && schedule.buildings?.length > 0) {
            const jobById = new Map((schedule.jobs || []).map(j => [j.id, j]));
            const facCount = new Map();
            const bldgMeta = new Map();
            const facPresent = new Set();
            for (const b of schedule.buildings) {
                const num = (facCount.get(b.facility) || 0) + 1;
                facCount.set(b.facility, num);
                bldgMeta.set(b.id, { facility: b.facility, num, elec: b.electric_level != null });
                facPresent.add(b.facility);
            }
            const firstAssign = new Map();
            for (const phase of schedule.phases) {
                for (const a of phase.assignments || []) {
                    if (firstAssign.has(a.building)) continue;
                    const job = jobById.get(a.job);
                    if (job?.item) firstAssign.set(a.building, job.item);
                }
            }
            for (const fac of facPresent) {
                if (!switchedFacs.has(fac) && schedule.phases.length <= 1) continue;
                switchedSet.add(fac);
            }
            for (const [bId, item] of firstAssign.entries()) {
                const meta = bldgMeta.get(bId);
                if (!meta || !switchedSet.has(meta.facility)) continue;
                const kAll = `${meta.facility}|${item}`;
                const kMode = `${meta.facility}|${item}|${meta.elec ? 1 : 0}`;
                if (!slotsByKey.has(kAll)) slotsByKey.set(kAll, []);
                if (!slotsByKey.has(kMode)) slotsByKey.set(kMode, []);
                slotsByKey.get(kAll).push(meta.num);
                slotsByKey.get(kMode).push(meta.num);
            }
        }
        return { slotsByKey, switchedSet, switchedFacs };
    };

    const sortRecipesForCards = (recipes = []) => [...recipes].sort((a, b) => {
        const ra = facilitySortRank(a.facility);
        const rb = facilitySortRank(b.facility);
        if (ra !== rb) return ra - rb;
        const aCrop = a.facility === 'Farmland' || a.facility === 'Woodland';
        const bCrop = b.facility === 'Farmland' || b.facility === 'Woodland';
        if (aCrop && bCrop) {
            const ka = a.kind === 'remove' ? 0 : 1;
            const kb = b.kind === 'remove' ? 0 : 1;
            if (ka !== kb) return ka - kb;
        }
        const fc = String(a.facility || '').localeCompare(String(b.facility || ''));
        if (fc !== 0) return fc;
        const chain = materialChains[a.facility];
        if (chain) {
            const ia = chain.indexOf(a.toId || a.fromId);
            const ib = chain.indexOf(b.toId || b.fromId);
            if (ia !== ib) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
        }
        return formatName(a.toId || a.fromId).localeCompare(formatName(b.toId || b.fromId));
    });

    const formatSlotRange = (slots = []) => {
        if (!slots.length) return '';
        const sorted = [...new Set(slots)].sort((a, b) => a - b);
        const ranges = [];
        let start = sorted[0];
        let prev = sorted[0];
        for (let i = 1; i < sorted.length; i++) {
            if (sorted[i] === prev + 1) {
                prev = sorted[i];
            } else {
                ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
                start = sorted[i];
                prev = sorted[i];
            }
        }
        ranges.push(start === prev ? `${start}` : `${start}–${prev}`);
        return `#${ranges.join(', ')}`;
    };

    const computePersistentStageSlots = (stages, upToIdx) => {
        const slotsByFac = new Map();
        const maxSlotByFac = new Map();
        const getFacMap = (fac) => {
            if (!slotsByFac.has(fac)) slotsByFac.set(fac, new Map());
            return slotsByFac.get(fac);
        };
        const bumpMax = (fac, slotNum) => {
            if (slotNum > (maxSlotByFac.get(fac) || 0)) maxSlotByFac.set(fac, slotNum);
        };
        const takeLowestFree = (fm, fac) => {
            let s = 1;
            while (fm.has(s)) s++;
            bumpMax(fac, s);
            return s;
        };
        const findSlotsForItem = (fm, itemId, maxCount) => {
            const found = [];
            for (const s of [...fm.keys()].sort((a, b) => a - b)) {
                if (fm.get(s) === itemId) {
                    found.push(s);
                    if (found.length >= maxCount) break;
                }
            }
            return found;
        };

        let targetEntries = [];
        let targetSwitched = new Set();
        const limit = Math.min(upToIdx, Math.max(0, stages.length - 1));
        for (let si = 0; si <= limit; si++) {
            const stage = stages[si];
            const wsInit = computeWorkshopInitialSlots(
                stage?.plan,
                stage?.switches || stage?.diff?.switches || [],
                Array.isArray(stage?.switches)
            );
            const recList = sortRecipesForCards(normalizeRecipesForCards(stage?.diff?.recipes || []));
            const stageEntries = [];
            const usedWsKey = new Set();
            for (const it of recList) {
                const fac = it.facility || '';
                const fm = getFacMap(fac);
                const itemKeyId = it.toId || it.fromId;
                const count = it.count || 1;
                if (wsInit.switchedSet.has(fac)) {
                    if (it.kind === 'add' || it.kind === 'swap' || it.kind === 'mode') {
                        const modeSuffix = typeof it.electric === 'boolean' ? `|${it.electric ? 1 : 0}` : '';
                        const dedupKey = `${fac}|${itemKeyId}${modeSuffix || '|any'}`;
                        if (usedWsKey.has(dedupKey)) continue;
                        usedWsKey.add(dedupKey);
                        const wsSlots = (modeSuffix ? wsInit.slotsByKey.get(`${fac}|${itemKeyId}${modeSuffix}`) : null)
                            ?? wsInit.slotsByKey.get(`${fac}|${itemKeyId}`)
                            ?? [];
                        if (it.kind === 'add' && wsSlots.length === 0) {
                            continue;
                        }
                        if (it.kind === 'swap' && it.fromId) {
                            const oldSlots = findSlotsForItem(fm, it.fromId, count);
                            oldSlots.forEach(s => fm.delete(s));
                        }
                        wsSlots.forEach(s => { fm.set(s, itemKeyId); bumpMax(fac, s); });
                        stageEntries.push({ it, slots: wsSlots });
                    } else if (it.kind === 'remove') {
                        const remSlots = findSlotsForItem(fm, it.fromId, count);
                        remSlots.forEach(s => fm.delete(s));
                        stageEntries.push({ it, slots: remSlots });
                    }
                    continue;
                }

                let assigned = [];
                if (it.kind === 'remove') {
                    assigned = findSlotsForItem(fm, it.fromId, count);
                    assigned.forEach(s => fm.delete(s));
                } else if (it.kind === 'swap') {
                    assigned = findSlotsForItem(fm, it.fromId, count);
                    while (assigned.length < count) assigned.push(takeLowestFree(fm, fac));
                    assigned.forEach(s => { fm.set(s, it.toId); bumpMax(fac, s); });
                } else if (it.kind === 'mode') {
                    assigned = findSlotsForItem(fm, it.toId, count);
                    while (assigned.length < count) assigned.push(takeLowestFree(fm, fac));
                    assigned.forEach(s => { fm.set(s, it.toId); bumpMax(fac, s); });
                } else {
                    for (let j = 0; j < count; j++) {
                        const s = takeLowestFree(fm, fac);
                        fm.set(s, it.toId);
                        assigned.push(s);
                    }
                }
                stageEntries.push({ it, slots: assigned });
            }
            if (si === limit) {
                targetEntries = stageEntries;
                targetSwitched = new Set([...wsInit.switchedSet, ...(wsInit.switchedFacs || [])]);
            }
        }
        return { entries: targetEntries, maxSlotByFac, switchedSet: targetSwitched, slotsByFac };
    };

    const renderActionsCard = () => {
        const card = document.getElementById('ms-stage-changes-card');
        const diffsEl = document.getElementById('ms-stage-diffs');
        const filterEl = document.getElementById('wtd-filter-bar');
        const headingEl = document.getElementById('ms-stage-changes-heading');
        const horizonEl = document.getElementById('ms-seeds-horizon');
        const climateEl = document.getElementById('ms-climate-note');
        if (!card || !diffsEl) return;

        const st = isMultiStageVisible && lastResult?.stages
            ? (lastResult.stages[activeStageIdx] || lastResult.stages[0])
            : null;
        const d = st?.diff || { upgrades: [], team: [], recipes: stagePlanRecipes };
        const stageKey = st ? st.id : 'single';
        if (!doneByStage[stageKey]) doneByStage[stageKey] = new Set();
        const doneSet = doneByStage[stageKey];

        const cards = [];
        const climatesSeen = new Set();

        const pushUpgrades = (list, catName, tagCls) => {
            [...list]
                .sort((a, b) => (a.fromLevel === 0 ? 0 : 1) - (b.fromLevel === 0 ? 0 : 1) || String(a.name || '').localeCompare(String(b.name || '')))
                .forEach((it) => {
                    const key = `up:${catName}:${it.name || ''}:${it.toLevel ?? ''}`;
                    const countTxt = it.count > 1 ? ` ×${it.count}` : '';
                    const lvPart = it.fromLevel === 0 ? translate('New') : `Lv.${it.fromLevel} → Lv.${it.toLevel}`;
                    const costPart = it.cost > 0 ? ` · ${formatCompact(it.cost)}` : '';
                    cards.push({
                        cat: 'Upgrades',
                        group: 'Upgrades',
                        tagCls,
                        facIconName: it.name,
                        count: it.count || 1,
                        badgeText: it.fromLevel === 0 ? translate('New') : `Lv.${it.fromLevel}→${it.toLevel}`,
                        primaryTitle: `${it.name}${countTxt}`,
                        subtitle: it.fromLevel === 0 ? translate('New') : `Lv.${it.fromLevel} → Lv.${it.toLevel}${costPart}`,
                        done: !!doneSet?.has(key),
                        onToggle: () => {
                            if (!doneSet) return;
                            if (doneSet.has(key)) doneSet.delete(key); else doneSet.add(key);
                            currentRenderBody ? currentRenderBody() : renderActionsCard();
                        },
                    });
                });
        };
        pushUpgrades((d.upgrades || []).filter(u => u.kind === 'module'), 'Modules', 'up');
        pushUpgrades((d.upgrades || []).filter(u => u.kind !== 'module'), 'Upgrades', 'up');

        const hasAuthoritativeSwitches = Array.isArray(st?.switches);
        const stageSwitches = hasAuthoritativeSwitches
            ? st.switches
            : ((d.switches?.length ? d.switches : null)
                || extractScheduleSwitches(st?.plan || stagePlan, st?.days ?? stagePlanDays));
        const stageListForSlots = (isMultiStageVisible && lastResult?.stages?.length)
            ? lastResult.stages
            : [{ diff: d, plan: st?.plan || stagePlan, switches: hasAuthoritativeSwitches ? stageSwitches : undefined }];
        const slotIdx = (isMultiStageVisible && lastResult?.stages?.length) ? activeStageIdx : 0;
        const { entries: recipeEntries, maxSlotByFac, switchedSet, slotsByFac } = computePersistentStageSlots(stageListForSlots, slotIdx);

        const seedByItem = new Map(stageSeeds.map(s => [s.rawName, s]));
        const coveredSeedIds = new Set();
        const facCounts = new Map();
        recipeEntries.forEach(({ it }) => {
            if (it.facility) facCounts.set(it.facility, (facCounts.get(it.facility) || 0) + 1);
        });

        recipeEntries.forEach(({ it, slots }) => {
            const isRes = RESOURCE_FACILITIES.has(it.facility);
            const isRemove = it.kind === 'remove';
            const countNum = (slots?.length > 0 && it.kind !== 'remove') ? slots.length : (it.count || 1);
            const countTxt = countNum > 1 ? ` ×${countNum}` : '';
            const itemKeyId = it.toId || it.fromId;
            const key = `rec:${it.facility || ''}:${it.kind || ''}:${it.modeChange || ''}:${itemKeyId || ''}`;
            const toName = it.toId ? formatName(it.toId) : '';
            const fromName = it.fromId ? formatName(it.fromId) : '';
            const isCrop = it.facility === 'Farmland' || it.facility === 'Woodland';
            const climate = isCrop && !isRemove ? (itemEnvMap.get(itemKeyId) || null) : null;
            if (climate) climatesSeen.add(climate);
            const seedInfo = isCrop && !isRemove && seedByItem.has(itemKeyId)
                ? seedByItem.get(itemKeyId)
                : null;
            if (seedInfo) coveredSeedIds.add(itemKeyId);
            const baseMeta = isRemove ? null : (stageRecipeMeta[`${it.facility}|${itemKeyId}`] || stageRecipeMeta[itemKeyId] || null);
            const group = isCrop ? 'Farm & Woods' : isRes ? 'Gathering & Leisure' : 'Processing';
            const modeNote = it.modeChange === 'to_electric'
                ? ' · → E-mode'
                : (it.modeChange === 'to_aniimo' ? ' · E-mode → Aniimo' : '');
            const showSlotNum = !isRemove && !isCrop && !isRes && it.facility
                && ((maxSlotByFac.get(it.facility) || 0) > 1 || switchedSet.has(it.facility));

            const pushRecipeCard = (cCount, cSlots, cMeta, keySuffix = '') => {
                const cKey = `${key}${keySuffix}`;
                const cCountTxt = cCount > 1 ? ` ×${cCount}` : '';
                const slotLabel = showSlotNum ? formatSlotRange(cSlots) : '';
                cards.push({
                    cat: 'Recipes',
                    group,
                    tagCls: isRes ? 'res' : 'rec',
                    facIconName: it.facility,
                    count: cCount,
                    slotLabel,
                    fromSpriteId: it.kind === 'swap' ? it.fromId : null,
                    kind: it.kind,
                    modeChange: it.modeChange || null,
                    isRemove,
                    itemName: it.toId ? formatName(it.toId) : formatName(it.fromId),
                    primaryTitle: isRemove ? `− ${fromName}` : (it.kind === 'swap' ? `${fromName} → ${toName}` : toName),
                    subtitle: `${it.facility || ''}${slotLabel ? ` ${slotLabel}` : ''}${cCountTxt}${modeNote}`,
                    sharedFacility: (facCounts.get(it.facility) || 0) > 1,
                    spriteId: itemKeyId,
                    climate,
                    seedInfo,
                    meta: cMeta,
                    done: !!doneSet?.has(cKey),
                    onToggle: () => {
                        if (!doneSet) return;
                        if (doneSet.has(cKey)) doneSet.delete(cKey); else doneSet.add(cKey);
                        currentRenderBody ? currentRenderBody() : renderActionsCard();
                    },
                });
            };

            if (!isRemove && !isCrop && !isRes && it.kind !== 'mode' && countNum >= 2
                && (showSlotNum || (baseMeta?.elecBusy > 1e-4 && baseMeta?.workerBusy > 1e-4))) {
                // Split multi-unit Processing cards into individual numbered stations (#1, #2, ...)
                // so manual workers and E-mode units (or different workers/loads) are never merged.
                const hasMixed = baseMeta?.elecBusy > 1e-4 && baseMeta?.workerBusy > 1e-4;
                const elecMeta = stageRecipeMeta[`${it.facility}|${itemKeyId}|e`] || { electric: true, loadPct: baseMeta?.loadPct, workers: [] };
                const workerMeta = stageRecipeMeta[`${it.facility}|${itemKeyId}|w`] || { electric: false, loadPct: baseMeta?.loadPct, workers: baseMeta?.workers || [] };
                const unitMetas = Array.isArray(baseMeta?.unitMetas) ? baseMeta.unitMetas : [];
                let perUnit = [];
                if (hasMixed) {
                    const elecN = Math.min(countNum - 1, Math.max(1, Math.round(baseMeta.elecBusy)));
                    const workerN = countNum - elecN;
                    const manEntries = unitMetas.filter(u => !u.electric);
                    const elecEntries = unitMetas.filter(u => u.electric);
                    for (let j = 0; j < workerN; j++) perUnit.push(manEntries[j] || workerMeta);
                    for (let j = 0; j < elecN; j++) perUnit.push(elecEntries[j] || elecMeta);
                } else if (unitMetas.length >= countNum) {
                    perUnit = unitMetas.slice(0, countNum);
                } else {
                    for (let j = 0; j < countNum; j++) perUnit.push(unitMetas[j] || baseMeta);
                }
                for (let j = 0; j < countNum; j++) {
                    const unitSlot = slots?.length ? [slots[j]].filter(s => s != null) : [];
                    pushRecipeCard(1, unitSlot, perUnit[j], `:u${j}`);
                }
            } else {
                pushRecipeCard(countNum, slots, baseMeta);
            }
        });

        if (activeStageIdx > 0) {
            const teamOrder = { remove: 0, swap: 1, add: 2 };
            const sortedTeam = [...(d.team || [])].sort((a, b) =>
                (teamOrder[a.kind] ?? 3) - (teamOrder[b.kind] ?? 3)
                || String(a.facility || '').localeCompare(String(b.facility || ''))
                || String(a.from || a.to || '').localeCompare(String(b.from || b.to || ''))
            );
            sortedTeam.forEach((it) => {
                const key = `team:${it.kind || ''}:${it.facility || ''}:${it.from || ''}:${it.to || ''}`;
                const countTxt = it.count > 1 ? ` ×${it.count}` : '';
                const facLabel = it.facility ? translate(it.facility) : '';
                const nameText = it.kind === 'remove'
                    ? `− ${it.from}`
                    : (it.kind === 'swap' ? `${it.from} → ${it.to}` : `+ ${it.to || it.from}`);
                cards.push({
                    cat: 'Team',
                    group: 'Team',
                    tagCls: 'team',
                    teamKind: it.kind,
                    isRemove: it.kind === 'remove',
                    isSwap: it.kind === 'swap',
                    isAdd: it.kind === 'add',
                    facility: it.facility || '',
                    fromName: it.from || '',
                    toName: it.to || '',
                    fromPortrait: resolvePetPortrait(it.from, it.fromPortrait),
                    toPortrait: resolvePetPortrait(it.to, it.toPortrait),
                    count: it.count || 1,
                    badgeText: facLabel || nameText,
                    teamNames: nameText,
                    primaryTitle: nameText,
                    subtitle: `${facLabel || translate('Team')}${countTxt}`,
                    done: !!doneSet?.has(key),
                    onToggle: () => {
                        if (!doneSet) return;
                        if (doneSet.has(key)) doneSet.delete(key); else doneSet.add(key);
                        currentRenderBody?.();
                    },
                });
            });
        }

        const infNote = seedsHorizonLabel && seedsHorizonLabel === translate('for 30 days')
            ? ` · ${seedsHorizonLabel}`
            : '';

        stageSeeds.forEach((s) => {
            if (coveredSeedIds.has(s.rawName)) return;
            if (s.climate) climatesSeen.add(s.climate);
            const parts = [];
            if (s.coins > 0) parts.push(formatCompact(s.coins));
            if (s.seasonCost > 0) parts.push(`${formatCompact(s.seasonCost)} ${s.seasonCurrency}`);
            const baseCost = parts.length ? parts.join(' + ') : translate('free');
            const seedKey = `seed:${s.id}`;
            const seedDone = doneSet ? doneSet.has(seedKey) : boughtSeeds.has(s.id);
            cards.push({
                cat: 'Seeds',
                group: 'Seeds',
                tagCls: 'seed',
                seedInfo: s,
                itemName: s.name,
                primaryTitle: s.name,
                subtitle: `🌱 ×${Number(s.qty).toLocaleString()} · ${baseCost}${infNote}`,
                spriteId: s.rawName,
                climate: s.climate,
                done: seedDone,
                boughtLabel: true,
                onToggle: () => {
                    if (doneSet) {
                        if (doneSet.has(seedKey)) doneSet.delete(seedKey); else doneSet.add(seedKey);
                    } else {
                        if (boughtSeeds.has(s.id)) boughtSeeds.delete(s.id); else boughtSeeds.add(s.id);
                    }
                    currentRenderBody ? currentRenderBody() : renderActionsCard();
                },
            });
        });

        if (!cards.length && !stageSwitches.length) {
            card.hidden = true;
            return;
        }
        card.hidden = false;

        const formatSwitchAfter = (sw) => {
            const recurringDaily = !!sw.recurringDaily;
            if (recurringDaily && Number.isFinite(sw.afterMinutes)) {
                const h = Math.floor(sw.afterMinutes / 60);
                const m = sw.afterMinutes % 60;
                if (m > 0) {
                    return translate('Daily switch after {h}h {m}m')
                        .replace('{h}', String(h))
                        .replace('{m}', String(m));
                }
                return translate('Daily switch after {h}h').replace('{h}', String(Math.max(1, h)));
            }
            const hTotal = Math.max(1, Math.round(sw.afterHours || 0));
            if (recurringDaily) {
                return translate('Daily switch after {h}h').replace('{h}', String(hTotal));
            }
            const d = Math.floor(hTotal / 24);
            const h = hTotal % 24;
            if (d > 0 && h > 0) return translate('Switch after {d}d {h}h').replace('{d}', String(d)).replace('{h}', String(h));
            if (d > 0) return translate('Switch after {d}d').replace('{d}', String(d));
            return translate('Switch after {h}h').replace('{h}', String(h));
        };

        const microSlotPools = new Map();
        const resolveMicroSlot = (sw) => {
            if (!sw.microPhase || (sw.count || 1) > 1) return sw.buildingNum || 0;
            const fac = sw.facility || '';
            if (!microSlotPools.has(fac)) {
                const fm = slotsByFac?.get(fac);
                const copy = new Map();
                if (fm) for (const [s, id] of fm.entries()) copy.set(s, id);
                microSlotPools.set(fac, copy);
            }
            const pool = microSlotPools.get(fac);
            if (sw.fromItem) {
                const matching = [...pool.entries()]
                    .filter(([, id]) => id === sw.fromItem)
                    .map(([s]) => s)
                    .sort((a, b) => b - a);
                if (matching.length) {
                    const chosen = matching[0];
                    if (sw.toItem) pool.set(chosen, sw.toItem);
                    else pool.delete(chosen);
                    return chosen;
                }
            }
            let nextFree = 1;
            while (pool.has(nextFree)) nextFree++;
            if (sw.toItem) pool.set(nextFree, sw.toItem);
            return nextFree;
        };

        stageSwitches.forEach((sw) => {
            const fromName = sw.fromItem ? formatName(sw.fromItem) : null;
            const toName = sw.toItem ? formatName(sw.toItem) : null;
            const countTxt = (sw.count || 1) > 1 ? ` ×${sw.count}` : '';
            const resolvedSlot = resolveMicroSlot(sw);
            const slotLabel = resolvedSlot ? `#${resolvedSlot}` : '';
            const swMins = Number.isFinite(sw.afterMinutes) ? sw.afterMinutes : (sw.afterHours || 0) * 60;
            const swKey = `sw:${sw.recurringDaily ? 'd' : 'f'}:${swMins}:${sw.facility}:${resolvedSlot || 0}:${sw.fromItem || ''}:${sw.toItem || ''}`;
            const swGroupId = `sw:${sw.recurringDaily ? 'daily:' : ''}${String(swMins).padStart(6, '0')}`;
            const timeLabel = formatSwitchAfter(sw);
            const targetItem = sw.toItem || sw.fromItem;
            const phaseMeta = (sw.microPhase && Number.isInteger(sw.phaseIndex) && Array.isArray(stageSwitchRecipeMetaByPhase))
                ? stageSwitchRecipeMetaByPhase[sw.phaseIndex]
                : null;
            const swMetaPool = (sw.microPhase && sw.toItem && phaseMeta && Object.keys(phaseMeta).length)
                ? phaseMeta
                : ((sw.microPhase && sw.toItem && stageSwitchRecipeMeta && Object.keys(stageSwitchRecipeMeta).length)
                    ? stageSwitchRecipeMeta
                    : stageRecipeMeta);
            const modeKey = sw.microPhase && sw.toItem && typeof sw.toElectric === 'boolean'
                ? `${sw.facility}|${targetItem}|${sw.toElectric ? 'e' : 'w'}`
                : null;
            const swMeta = (modeKey && swMetaPool[modeKey])
                || swMetaPool[`${sw.facility}|${targetItem}`]
                || swMetaPool[targetItem]
                || stageRecipeMeta[`${sw.facility}|${targetItem}`]
                || stageRecipeMeta[targetItem]
                || null;
            const primaryTitle = fromName && toName
                ? `${fromName} → ${toName}`
                : (toName ? translate('Start {item}').replace('{item}', toName) : translate('Stop {item}').replace('{item}', fromName));
            cards.push({
                cat: 'Switches',
                group: swGroupId,
                groupLabel: `⏱ ${timeLabel}`,
                switchAfterHours: swMins / 60,
                tagCls: 'rec',
                facIconName: sw.facility,
                fromSpriteId: sw.fromItem || undefined,
                spriteId: sw.toItem || sw.fromItem,
                count: sw.count || 1,
                slotLabel,
                meta: swMeta,
                itemName: toName || fromName,
                primaryTitle,
                subtitle: `${translate(sw.facility)}${slotLabel ? ` ${slotLabel}` : ''}${countTxt} · ${timeLabel}`,
                done: !!doneSet?.has(swKey),
                onToggle: () => {
                    if (!doneSet) return;
                    if (doneSet.has(swKey)) doneSet.delete(swKey); else doneSet.add(swKey);
                    currentRenderBody ? currentRenderBody() : renderActionsCard();
                },
            });
        });

        const presentCats = ['Upgrades', 'Recipes', 'Switches', 'Team', 'Seeds'].filter(c => cards.some(x => x.cat === c));
        if (!presentCats.includes(activeActionCat)) activeActionCat = 'All';

        const doneCount = cards.filter(c => c.done).length;
        const progressEl = document.getElementById('wtd-progress-badge');
        if (progressEl) {
            progressEl.hidden = !cards.length;
            progressEl.textContent = `${doneCount}/${cards.length}`;
        }
        const activeTabEl = document.querySelector('#ms-stage-tabs .p1-tab[aria-selected="true"]');
        if (activeTabEl) {
            const checksEl = activeTabEl.querySelector('.ms-tab-checks');
            if (checksEl) checksEl.textContent = `${doneCount}/${cards.length} ✓`;
            const barEl = activeTabEl.querySelector('.ms-step-bar i');
            if (barEl) barEl.style.width = `${cards.length ? Math.round((doneCount / cards.length) * 100) : 0}%`;
        }
        const hideEl = document.getElementById('wtd-hide-done');
        const hideWrap = document.getElementById('wtd-hide-done-wrap');
        const hideLbl = document.getElementById('wtd-hide-done-label');
        if (hideWrap) hideWrap.hidden = false;
        if (hideLbl) hideLbl.textContent = translate('Hide done');
        if (hideEl) {
            hideEl.checked = hideDone;
            hideEl.onchange = () => {
                hideDone = hideEl.checked;
                renderActionsCard();
            };
        }

        if (headingEl) {
            headingEl.textContent = presentCats.length === 1 && presentCats[0] === 'Seeds'
                ? translate('Seeds to buy')
                : translate('What to do');
        }
        if (horizonEl) {
            horizonEl.hidden = true;
            horizonEl.textContent = '';
        }

        if (filterEl) {
            if (presentCats.length <= 1) {
                filterEl.hidden = true;
                filterEl.innerHTML = '';
            } else {
                filterEl.hidden = false;
                const tabs = ['All', ...presentCats];
                filterEl.innerHTML = '';
                tabs.forEach((c) => {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.setAttribute('aria-pressed', String(activeActionCat === c));
                    b.textContent = translate(c);
                    b.onclick = () => {
                        activeActionCat = c;
                        renderActionsCard();
                    };
                    filterEl.appendChild(b);
                });
            }
        }

        let visible = activeActionCat === 'All' ? cards : cards.filter(c => c.cat === activeActionCat);
        if (hideDone) visible = visible.filter(c => !c.done);

        const ensureWtd5Overlays = () => {
            let backdrop = document.getElementById('wtd5-backdrop');
            if (!backdrop) {
                backdrop = document.createElement('div');
                backdrop.id = 'wtd5-backdrop';
                document.body.appendChild(backdrop);
            }
            let popover = document.getElementById('wtd5-popover');
            if (!popover) {
                popover = document.createElement('div');
                popover.id = 'wtd5-popover';
                document.body.appendChild(popover);
            }
            if (!document.body.dataset.wtd5Init) {
                document.body.dataset.wtd5Init = '1';
                let closeTimer = null;

                const closePop = () => {
                    clearTimeout(closeTimer);
                    const wasPinnedOrCentered = popover.dataset.pinned === '1' || popover.classList.contains('is-centered');
                    popover.classList.remove('visible', 'is-centered');
                    backdrop.classList.remove('visible');
                    document.body.style.overflow = '';
                    popover.dataset.pinned = '0';
                    popover.dataset.cardId = '';
                    document.querySelectorAll('.wtd5-info-btn.btn-active').forEach(b => b.classList.remove('btn-active'));
                    if (wasPinnedOrCentered && popover._triggerBtn?.isConnected) {
                        popover._triggerBtn.focus();
                    }
                    popover._triggerBtn = null;
                };

                backdrop.addEventListener('click', (e) => {
                    e.stopPropagation();
                    closePop();
                });
                popover.addEventListener('mouseenter', () => clearTimeout(closeTimer));
                popover.addEventListener('mouseleave', () => {
                    if (popover.dataset.pinned === '1') return;
                    closeTimer = setTimeout(closePop, 140);
                });
                document.addEventListener('click', (e) => {
                    if (e.target.closest('[data-wtd5-close]')) {
                        e.stopPropagation();
                        closePop();
                        return;
                    }
                    if (popover.classList.contains('visible') && !e.target.closest('#wtd5-popover') && !e.target.closest('.wtd5-info-btn')) {
                        closePop();
                    }
                });
                document.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape' && popover.classList.contains('visible')) closePop();
                });
                popover._closePop = closePop;
                popover._scheduleClose = () => {
                    if (popover.dataset.pinned === '1') return;
                    clearTimeout(closeTimer);
                    closeTimer = setTimeout(closePop, 140);
                };
                popover._cancelClose = () => clearTimeout(closeTimer);
            }
            return { popover, backdrop };
        };

        const isMobilePopover = () => window.innerWidth <= 640 || window.matchMedia?.('(hover: none), (pointer: coarse)')?.matches;

        const renderP4APopover = (c, cardEl, btn, pinned) => {
            const { popover, backdrop } = ensureWtd5Overlays();
            const mobile = isMobilePopover();
            popover._cancelClose?.();
            popover._triggerBtn = btn;
            document.querySelectorAll('.wtd5-info-btn.btn-active').forEach(b => b.classList.remove('btn-active'));
            if (pinned || mobile) btn.classList.add('btn-active');

            popover.innerHTML = '';
            popover.classList.remove('is-centered');
            backdrop.classList.remove('visible');
            document.body.style.overflow = '';
            popover.style.left = '';
            popover.style.top = '';
            popover.dataset.pinned = (pinned || mobile) ? '1' : '0';
            popover.dataset.cardId = cardEl.dataset.cardId || '';

            const box = document.createElement('div');
            box.className = 'wtd5-pop-card';

            const head = document.createElement('div');
            head.className = 'wtd5-pop-head';
            const hLeft = document.createElement('div');
            hLeft.className = 'wtd5-pop-hleft';
            if (c.facIconName) hLeft.appendChild(makeFacIcon(c.facIconName, 26));
            else if (c.spriteId) hLeft.appendChild(makeSprite(c.spriteId, 26));
            const hText = document.createElement('div');
            const hTitle = document.createElement('div');
            hTitle.className = 'wtd5-pop-title';
            hTitle.textContent = c.subtitle || c.primaryTitle;
            const hSub = document.createElement('div');
            hSub.className = 'wtd5-pop-sub';
            hSub.textContent = c.primaryTitle;
            hText.append(hTitle, hSub);
            hLeft.appendChild(hText);

            const hRight = document.createElement('div');
            hRight.className = 'wtd5-pop-hright';
            if (c.spriteId) hRight.appendChild(makeSprite(c.spriteId, 22));
            const closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'wtd5-pop-close';
            closeBtn.setAttribute('data-wtd5-close', '1');
            closeBtn.setAttribute('aria-label', translate('Close') || 'Close');
            closeBtn.textContent = '×';
            hRight.appendChild(closeBtn);
            head.append(hLeft, hRight);
            box.appendChild(head);

            if (c.climate || c.seedInfo) {
                const pills = document.createElement('div');
                pills.className = 'wtd5-pop-pills';
                if (c.climate) {
                    const cb = climateBadge(c.climate);
                    if (cb) {
                        const p = document.createElement('span');
                        p.className = 'wtd5-pop-pill';
                        p.textContent = cb.textContent;
                        pills.appendChild(p);
                    }
                }
                if (c.seedInfo) {
                    const p = document.createElement('span');
                    p.className = 'wtd5-pop-pill';
                    p.textContent = `🌱 ×${Number(c.seedInfo.qty).toLocaleString()}`;
                    pills.appendChild(p);
                }
                box.appendChild(pills);
            }

            if (c.meta && (c.meta.electric || c.meta.workers?.length || c.meta.loadPct != null)) {
                const lbl = document.createElement('div');
                lbl.className = 'wtd5-pop-sec';
                lbl.textContent = translate('Workers');
                box.appendChild(lbl);

                const wList = document.createElement('div');
                wList.className = 'wtd5-pop-workers';
                const loadPct = c.meta.loadPct ?? 100;
                const workerList = (c.meta.workers || []).map(w => typeof w === 'string' ? { name: w, portrait: null, trait: '' } : w);

                const appendWorkerRow = (badgeOpts, nameText, locked = false) => {
                    const row = document.createElement('div');
                    row.className = 'wtd5-pop-wrow';
                    const left = document.createElement('span');
                    left.className = 'wtd5-pop-wleft';
                    left.appendChild(makeHexWorkerBadge({ ...badgeOpts, loadPct, locked }));
                    const nm = document.createElement('span');
                    nm.textContent = nameText;
                    left.appendChild(nm);
                    if (locked) {
                        const lk = document.createElement('span');
                        lk.className = 'wtd5-pop-lock';
                        lk.title = translate('Lock this Aniimo to this facility in-game');
                        lk.textContent = `🔒 ${translate('Lock')}`;
                        left.appendChild(lk);
                    }
                    const pct = document.createElement('span');
                    pct.className = `wtd5-pop-pct${loadPct < 100 ? ' partial' : ''}`;
                    pct.textContent = `${loadPct}%`;
                    row.append(left, pct);
                    wList.appendChild(row);
                };

                if (c.meta.electric) {
                    appendWorkerRow({ electric: true, label: translate('E-mode') }, translate('E-mode'));
                } else {
                    workerList.forEach(w => appendWorkerRow({ portrait: w.portrait, label: w.name, trait: w.trait || '' }, w.name, !!w.locked));
                }
                box.appendChild(wList);
            }

            if (c.climate && getClimateDiagramsCb) {
                const articles = getClimateDiagramsCb({ itemName: c.itemName || c.primaryTitle, climate: c.climate }) || [];
                if (articles.length) {
                    box.classList.add('has-diagrams');
                    const stack = document.createElement('div');
                    stack.className = 'wtd5-gen-stack';
                    articles.forEach(art => stack.appendChild(art.cloneNode(true)));
                    box.appendChild(stack);
                }
            }

            popover.appendChild(box);
            popover.classList.add('visible');

            box.style.maxHeight = '';
            if (mobile) {
                popover.classList.add('is-centered');
                backdrop.classList.add('visible');
                document.body.style.overflow = 'hidden';
                closeBtn.focus();
                return;
            }
            if (pinned) {
                closeBtn.focus();
            }

            const cardRect = cardEl.getBoundingClientRect();
            const popW = popover.offsetWidth || 304;
            const popH = popover.offsetHeight || 220;
            const gap = 8;
            const pad = 12;
            const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
            const spaceBelow = window.innerHeight - cardRect.bottom - gap - pad;
            const spaceAbove = cardRect.top - gap - pad;
            const spaceRight = window.innerWidth - cardRect.right - gap - pad;
            const spaceLeft = cardRect.left - gap - pad;
            const centeredLeft = clamp(cardRect.left + (cardRect.width - popW) / 2, pad, Math.max(pad, window.innerWidth - popW - pad));

            let left = centeredLeft;
            let top = cardRect.bottom + gap;
            if (popH <= spaceBelow) {
                top = cardRect.bottom + gap;
            } else if (popH <= spaceAbove) {
                top = cardRect.top - popH - gap;
            } else if (popW <= spaceLeft) {
                left = cardRect.left - popW - gap;
                top = clamp(cardRect.top, pad, Math.max(pad, window.innerHeight - Math.min(popH, window.innerHeight - 2 * pad) - pad));
            } else if (popW <= spaceRight) {
                left = cardRect.right + gap;
                top = clamp(cardRect.top, pad, Math.max(pad, window.innerHeight - Math.min(popH, window.innerHeight - 2 * pad) - pad));
            } else if (pinned) {
                top = clamp(cardRect.top, pad, Math.max(pad, window.innerHeight - Math.min(popH, window.innerHeight - 2 * pad) - pad));
            } else if (spaceBelow >= spaceAbove) {
                const maxH = Math.max(120, Math.floor(spaceBelow));
                box.style.maxHeight = `${maxH}px`;
                top = cardRect.bottom + gap;
            } else {
                const maxH = Math.max(120, Math.floor(spaceAbove));
                box.style.maxHeight = `${maxH}px`;
                top = cardRect.top - Math.min(popH, maxH) - gap;
            }
            popover.style.left = `${left}px`;
            popover.style.top = `${top}px`;
        };

        const buildCardEl = (c, cardIdx) => {
            const { popover } = ensureWtd5Overlays();
            const el = document.createElement('div');
            el.className = `v4-card wtd5-card v4-cat-${c.tagCls}${(c.fromSpriteId || c.isSwap || c.modeChange === 'to_aniimo') ? ' is-swap' : ''}${c.isRemove ? ' is-remove' : ''}${c.isAdd ? ' is-add' : ''}${c.modeChange === 'to_electric' ? ' is-emode' : ''}`;
            el.dataset.done = String(c.done);
            el.dataset.cardId = `${c.cat}-${cardIdx}`;

            const top = document.createElement('div');
            top.className = 'wtd5-top';
            const topLeft = document.createElement('div');
            topLeft.className = 'wtd5-cluster';
            if (c.isRemove) {
                const cnt = document.createElement('span');
                cnt.className = 'wtd5-count is-remove';
                cnt.textContent = c.count > 1 ? `− ×${c.count}` : '−';
                topLeft.appendChild(cnt);
            } else if (c.modeChange === 'to_electric') {
                const cnt = document.createElement('span');
                cnt.className = 'wtd5-count is-emode';
                cnt.textContent = c.count > 1 ? `⚡ ×${c.count}` : '⚡';
                topLeft.appendChild(cnt);
            } else if (c.modeChange === 'to_aniimo' || (c.isSwap && c.cat === 'Team')) {
                const cnt = document.createElement('span');
                cnt.className = 'wtd5-count is-swap';
                cnt.textContent = c.count > 1 ? `⇄ ×${c.count}` : '⇄';
                topLeft.appendChild(cnt);
            } else if (c.isAdd && c.cat === 'Team') {
                const cnt = document.createElement('span');
                cnt.className = 'wtd5-count is-add';
                cnt.textContent = c.count > 1 ? `+ ×${c.count}` : '+';
                topLeft.appendChild(cnt);
            } else if (c.count > 1) {
                const cnt = document.createElement('span');
                cnt.className = 'wtd5-count';
                cnt.textContent = `×${c.count}`;
                topLeft.appendChild(cnt);
            }
            if (c.climate) {
                const hot = /scorch|warm|hot/i.test(c.climate);
                const lightMode = /adequate|bright|light|sun/i.test(c.climate);
                const humid = /humid|wet/i.test(c.climate);
                const clim = document.createElement('span');
                clim.className = `wtd5-clim${hot ? ' hot' : lightMode ? ' light-mode' : ''}`;
                clim.textContent = hot ? '🔥' : lightMode ? '☀' : humid ? '💧' : '❄';
                topLeft.appendChild(clim);
            }

            const topRight = document.createElement('div');
            topRight.className = 'wtd5-cluster';
            const infoBtn = document.createElement('button');
            infoBtn.type = 'button';
            infoBtn.className = 'wtd5-info-btn';
            infoBtn.innerHTML = '<svg class="wtd5-info-svg" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8.25" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="10" cy="6.4" r="1.05" fill="currentColor"/><path d="M10 9.4v4.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
            infoBtn.setAttribute('aria-label', `${translate('Details') || 'Details'}: ${c.primaryTitle}`);
            infoBtn.addEventListener('mouseenter', () => {
                if (isMobilePopover()) return;
                if (popover.dataset.pinned === '1' && popover.dataset.cardId !== el.dataset.cardId) return;
                if (!popover.classList.contains('visible') || popover.dataset.cardId !== el.dataset.cardId) {
                    renderP4APopover(c, el, infoBtn, popover.dataset.pinned === '1');
                }
            });
            infoBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                if (popover.classList.contains('visible') && popover.dataset.pinned === '1' && popover.dataset.cardId === el.dataset.cardId) {
                    popover._closePop?.();
                } else {
                    renderP4APopover(c, el, infoBtn, true);
                }
            });

            el.addEventListener('mouseenter', () => {
                if (isMobilePopover()) return;
                if (popover.dataset.pinned === '1' && popover.dataset.cardId !== el.dataset.cardId) return;
                renderP4APopover(c, el, infoBtn, popover.dataset.pinned === '1');
            });
            el.addEventListener('mouseleave', () => popover._scheduleClose?.());

            const check = document.createElement('button');
            check.type = 'button';
            check.className = 'wtd5-check';
            check.setAttribute('aria-label', `${translate('Done') || 'Done'}: ${c.primaryTitle}`);
            check.setAttribute('aria-pressed', String(c.done));
            check.textContent = c.done ? '✓' : '';
            check.addEventListener('click', (e) => {
                e.stopPropagation();
                c.onToggle();
            });

            topRight.append(infoBtn, check);
            top.append(topLeft, topRight);
            el.appendChild(top);

            const hero = document.createElement('div');
            hero.className = 'wtd5-hero';
            const facStage = document.createElement('div');
            facStage.className = 'wtd5-fac-stage';
            if (c.cat === 'Team') {
                const teamHero = document.createElement('div');
                teamHero.className = 'wtd5-team-hero';
                const makeTeamAvatar = (portrait, name, dim = false) => {
                    const isPrismana = /prismana/i.test(name || '') || /prismana/i.test(portrait || '');
                    const wrap = document.createElement('span');
                    wrap.className = `roster-portrait game-head wtd5-team-avatar${isPrismana ? ' prismana' : ''}${dim ? ' is-dim' : ''}`;
                    const fill = document.createElement('span');
                    fill.className = 'roster-portrait-fill';
                    if (portrait) {
                        const img = document.createElement('img');
                        img.src = portrait;
                        img.alt = name || '';
                        img.loading = 'lazy';
                        img.decoding = 'async';
                        img.referrerPolicy = 'no-referrer';
                        fill.appendChild(img);
                    } else {
                        const span = document.createElement('span');
                        span.textContent = (name || '?').replace(/[^A-Za-zА-Яа-я0-9]/g, '').slice(0, 2).toUpperCase() || '?';
                        fill.appendChild(span);
                    }
                    wrap.appendChild(fill);
                    return wrap;
                };
                if (c.isSwap) {
                    const arr = document.createElement('span');
                    arr.className = 'wtd5-team-arr';
                    arr.textContent = '→';
                    teamHero.append(
                        makeTeamAvatar(c.fromPortrait, c.fromName, true),
                        arr,
                        makeTeamAvatar(c.toPortrait, c.toName, false),
                    );
                } else if (c.isRemove) {
                    teamHero.appendChild(makeTeamAvatar(c.fromPortrait, c.fromName, false));
                } else {
                    teamHero.appendChild(makeTeamAvatar(c.toPortrait || c.fromPortrait, c.toName || c.fromName, false));
                }
                facStage.appendChild(teamHero);
            } else if (c.facIconName) {
                facStage.appendChild(makeFacIcon(c.facIconName, 118));
            } else if (c.spriteId) {
                facStage.appendChild(makeSprite(c.spriteId, 80));
            } else {
                const glyph = document.createElement('span');
                glyph.className = 'v4-icon-fallback';
                glyph.textContent = '⇄';
                facStage.appendChild(glyph);
            }
            hero.appendChild(facStage);

            const floatPill = document.createElement('div');
            floatPill.className = 'wtd5-prod-float';
            if (c.cat === 'Team' && c.facility) {
                const facMini = makeFacIcon(c.facility, 20);
                facMini.classList.add('wtd5-fac-mini');
                const txt = document.createElement('span');
                txt.className = 'wtd5-badge-txt';
                txt.textContent = translate(c.facility);
                floatPill.append(facMini, txt);
            } else if (c.fromSpriteId && c.spriteId) {
                const prev = makeSprite(c.fromSpriteId, 16);
                prev.classList.add('wtd5-swap-prev');
                const arr = document.createElement('span');
                arr.className = 'wtd5-swap-arr';
                arr.textContent = '→';
                floatPill.append(prev, arr, makeSprite(c.spriteId, 30));
            } else if (c.spriteId && c.facIconName) {
                floatPill.appendChild(makeSprite(c.spriteId, 30));
            } else {
                const txt = document.createElement('span');
                txt.className = 'wtd5-badge-txt';
                txt.textContent = c.badgeText || c.primaryTitle;
                floatPill.appendChild(txt);
            }
            hero.appendChild(floatPill);
            el.appendChild(hero);

            const bottom = document.createElement('div');
            bottom.className = 'wtd5-bottom';
            const seedEl = document.createElement('span');
            seedEl.className = 'wtd5-seed';
            if (c.seedInfo) {
                seedEl.textContent = `🌱 ×${Number(c.seedInfo.qty).toLocaleString()}`;
            } else if (c.slotLabel) {
                seedEl.textContent = c.slotLabel;
            }
            bottom.appendChild(seedEl);

            const workersWrap = document.createElement('div');
            workersWrap.className = 'wtd5-cluster';
            if (c.modeChange === 'to_electric') {
                const fromEl = document.createElement('span');
                fromEl.className = 'wtd5-mode-from';
                fromEl.textContent = '→';
                const b = makeHexWorkerBadge({ electric: true, label: '', loadPct: c.meta?.loadPct ?? 100 });
                b.removeAttribute('title');
                workersWrap.append(fromEl, b);
            } else if (c.meta && (c.meta.electric || c.meta.workers?.length)) {
                const loadPct = c.meta.loadPct ?? 100;
                const workerList = (c.meta.workers || []).map(w => typeof w === 'string' ? { name: w, portrait: null, trait: '' } : w);
                if (c.modeChange === 'to_aniimo') {
                    const fromEl = document.createElement('span');
                    fromEl.className = 'wtd5-mode-from';
                    fromEl.textContent = '⚡ →';
                    workersWrap.appendChild(fromEl);
                }
                if (c.meta.electric) {
                    const b = makeHexWorkerBadge({ electric: true, label: '', loadPct });
                    b.removeAttribute('title');
                    workersWrap.appendChild(b);
                } else {
                    workerList.slice(0, 2).forEach(w => {
                        const b = makeHexWorkerBadge({ portrait: w.portrait, label: w.name || '', trait: w.trait || '', loadPct, locked: !!w.locked });
                        b.removeAttribute('title');
                        workersWrap.appendChild(b);
                    });
                    if (workerList.length > 2) {
                        const more = document.createElement('span');
                        more.className = 'v4-hex-more';
                        more.textContent = `+${workerList.length - 2}`;
                        workersWrap.appendChild(more);
                    }
                }
            }
            bottom.appendChild(workersWrap);
            el.appendChild(bottom);

            el.onclick = () => c.onToggle();
            return el;
        };

        diffsEl.innerHTML = '';
        if (!visible.length && hideDone) {
            const empty = document.createElement('p');
            empty.className = 'hint small';
            empty.textContent = `${translate('Done')} ✓`;
            diffsEl.appendChild(empty);
        } else {
            const groupOrder = ['Upgrades', 'Farm & Woods', 'Gathering & Leisure', 'Processing', 'Team', 'Seeds'];
            const presentGroups = groupOrder.filter(g => visible.some(c => c.group === g));
            const switchGroups = [...new Map(
                visible.filter(c => String(c.group).startsWith('sw:'))
                    .sort((a, b) => (a.switchAfterHours || 0) - (b.switchAfterHours || 0))
                    .map(c => [c.group, c.groupLabel || c.group])
            ).entries()];
            const allGroups = [
                ...presentGroups.map(g => [g, translate(g)]),
                ...switchGroups,
            ];
            if ((activeActionCat === 'All' && allGroups.length > 1) || (activeActionCat === 'Switches' && switchGroups.length > 0)) {
                allGroups.forEach(([g, gLabel]) => {
                    const gWrap = document.createElement('div');
                    gWrap.className = 'v4-group';
                    const gTitle = document.createElement('div');
                    gTitle.className = 'v4-group-title';
                    gTitle.textContent = gLabel;
                    const gGrid = document.createElement('div');
                    gGrid.className = 'v4-cards';
                    visible.filter(c => c.group === g).forEach((c, idx) => gGrid.appendChild(buildCardEl(c, idx)));
                    gWrap.append(gTitle, gGrid);
                    diffsEl.appendChild(gWrap);
                });
            } else {
                const gGrid = document.createElement('div');
                gGrid.className = 'v4-cards';
                visible.forEach((c, idx) => gGrid.appendChild(buildCardEl(c, idx)));
                diffsEl.appendChild(gGrid);
            }
        }

        if (climateEl) {
            climateEl.hidden = true;
            climateEl.innerHTML = '';
        }
    };

    const renderKpis = (result) => {
        const s = result?.summary || {};
        const kpisEl = document.getElementById('ms-kpis');
        if (!kpisEl) return;
        const unitDiv = rateUnit === 'hour' ? 24 : 1;
        const unitLbl = translate(rateUnit === 'hour' ? 'hour' : 'day');
        const altDiv = rateUnit === 'hour' ? 1 : 24;
        const altLbl = translate(rateUnit === 'hour' ? 'day' : 'hour');
        const fromRv = result.route.fromRv;
        const toRv = result.route.toRv;
        const isHorizonOnly = fromRv === toRv;
        const hasProc = s.processingDays > 0;
        const totalDaysValid = Number.isFinite(s.totalDays) && s.totalDays > 0;
        const bonusPerDay = (s.c6NetGain > 0 && totalDaysValid) ? s.c6NetGain / s.totalDays : 0;
        const baselineTotal = totalDaysValid ? ((s.avgIncomePerDay || 0) * s.totalDays - (s.c6NetGain || 0) - (s.microNetGain || 0)) : 0;
        const bonusPct = (s.c6NetGain > 0 && baselineTotal > 1e-6) ? (s.c6NetGain / baselineTotal) * 100 : 0;
        const bonusBadge = bonusPct >= 0.05 ? `+${bonusPct.toFixed(1).replace(/\.0$/, '')}%` : '';
        const bonusMain = bonusPerDay > 0 ? `+${formatCompact(bonusPerDay / unitDiv)}` : '0';
        const bonusSub = bonusPerDay > 0 ? `+${formatCompact(bonusPerDay / altDiv)} / ${altLbl} · +${formatCompact(s.c6NetGain)}` : '';

        const microNetGain = s.microNetGain || 0;
        const microPerDay = (microNetGain > 0 && totalDaysValid) ? microNetGain / s.totalDays : 0;
        const microBase = (s.microBaseCoins > 0) ? s.microBaseCoins : baselineTotal;
        const microPct = (microNetGain > 0 && microBase > 1e-6) ? (microNetGain / microBase) * 100 : 0;
        const microBadge = microPct >= 0.05 ? `+${microPct.toFixed(1).replace(/\.0$/, '')}%` : '';
        const microMain = microPerDay > 0 ? `+${formatCompact(microPerDay / unitDiv)}` : '0';
        const microSub = microPerDay > 0 ? `+${formatCompact(microPerDay / altDiv)} / ${altLbl} · +${formatCompact(microNetGain)}` : '';
        const microKpi = {
            lbl: translate('Switching bonus'),
            val: microMain,
            unit: microPerDay > 0 ? `/ ${unitLbl}` : '',
            badge: microBadge,
            sub: microSub,
            tone: microPerDay > 0 ? 'accent' : 'neutral',
            tip: microPerDay > 0
                ? `+${formatCompact(microNetGain)} (+${formatCompact(microPerDay / 24)} / ${translate('hour')} · +${formatCompact(microPerDay)} / ${translate('day')}${microBadge ? ` · ${microBadge}` : ''})`
                : translate('Switching bonus'),
        };

        const ICO_RV = '<svg class="kpi-sub-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5l4.2 4.5H9.5v6.5h-3V7H3.8L8 2.5z" fill="currentColor"/></svg>';
        const ICO_PROC = '<svg class="kpi-sub-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M13 6A5 5 0 0 0 4.2 4.2L2.8 2.8v4h4L5.3 5.3A3.5 3.5 0 0 1 11.5 6H13zm-10 4a5 5 0 0 0 8.8 1.8l1.4 1.4v-4h-4l1.5 1.5A3.5 3.5 0 0 1 4.5 10H3z" fill="currentColor"/></svg>';
        const ICO_UPG = '<svg class="kpi-sub-ico" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.7 4.3a3.5 3.5 0 0 1-4.6 4.6L4.4 13.6a1.1 1.1 0 0 1-1.6-1.6l4.7-4.7a3.5 3.5 0 0 1 4.6-4.6L10.3 4.5l1.2 1.2 1.8-1.4h.4z" fill="currentColor"/></svg>';

        const kpis = isHorizonOnly ? [
            {
                lbl: translate('Horizon'),
                val: formatDurationDays(s.totalDays),
                tone: 'neutral',
                tip: `${translate('Horizon')}: ${formatDurationDays(s.totalDays)}`,
            },
            {
                lbl: translate('Avg income'),
                val: formatCompact((s.avgIncomePerDay || 0) / unitDiv),
                unit: `/ ${unitLbl}`,
                sub: `${formatCompact((s.avgIncomePerDay || 0) / altDiv)} / ${altLbl}`,
                tone: 'accent',
                tip: `${translate('Avg income')}: ${formatCompact((s.avgIncomePerDay || 0) / 24)} / ${translate('hour')} · ${formatCompact(s.avgIncomePerDay || 0)} / ${translate('day')}`,
            },
            microKpi,
            {
                lbl: translate('Base RV {rv} income').replace('{rv}', String(toRv)),
                val: formatCompact((s.finalDailyRate || 0) / unitDiv),
                unit: `/ ${unitLbl}`,
                sub: `${formatCompact((s.finalDailyRate || 0) / altDiv)} / ${altLbl}`,
                tone: 'neutral',
                tip: `${translate('Base RV {rv} income').replace('{rv}', String(toRv))}: ${formatCompact((s.finalDailyRate || 0) / 24)} / ${translate('hour')} · ${formatCompact(s.finalDailyRate || 0)} / ${translate('day')}`,
            },
        ] : [
            {
                lbl: hasProc ? translate('Total time') : translate('Time to RV {rv}').replace('{rv}', String(toRv)),
                val: formatDurationDays(s.totalDays),
                subHtml: hasProc
                    ? `<span class="kpi-sub-item">${ICO_RV}<span>${esc(formatDurationDays(s.totalLevelUpDays))}</span></span><span class="kpi-sub-sep">+</span><span class="kpi-sub-item">${ICO_PROC}<span>${esc(formatDurationDays(s.processingDays))}</span></span>`
                    : '',
                tone: 'neutral',
                tip: hasProc
                    ? `${translate('Level-up')}: ${formatDurationDays(s.totalLevelUpDays)} · ${translate('Processing')}: ${formatDurationDays(s.processingDays)}`
                    : `${translate('Time to RV {rv}').replace('{rv}', String(toRv))}: ${formatDurationDays(s.totalDays)}`,
            },
            {
                lbl: translate('Total costs'),
                val: formatCompact(s.totalCostsCoins),
                subHtml: s.totalUpgradeCoins > 0
                    ? `<span class="kpi-sub-item">${ICO_RV}<span>${esc(formatCompact(s.totalRvCoins))}</span></span><span class="kpi-sub-sep">+</span><span class="kpi-sub-item">${ICO_UPG}<span>${esc(formatCompact(s.totalUpgradeCoins))}</span></span>`
                    : '',
                sub: s.totalUpgradeCoins > 0 ? '' : translate('RV level-up only'),
                tone: 'neutral',
                tip: `RV level-up: ${formatCompact(s.totalRvCoins)} · ${translate('Upgrades')}: ${formatCompact(s.totalUpgradeCoins)}`,
            },
            (() => {
                const grossPerDay = s.avgIncomePerDay || 0;
                const hasCosts = totalDaysValid && (s.totalCostsCoins || 0) > 0;
                const netPerDay = hasCosts ? (grossPerDay * s.totalDays - s.totalCostsCoins) / s.totalDays : grossPerDay;
                const subAlt = `${formatCompact(grossPerDay / altDiv)} / ${altLbl}`;
                const subNet = hasCosts ? ` · ${translate('net')} ${formatCompact(netPerDay / unitDiv)} / ${unitLbl}` : '';
                return {
                    lbl: translate('Avg income'),
                    val: formatCompact(grossPerDay / unitDiv),
                    unit: `/ ${unitLbl}`,
                    sub: `${subAlt}${subNet}`,
                    tone: 'accent',
                    tip: hasCosts
                        ? `${translate('Avg income')}: ${formatCompact(grossPerDay / 24)} / ${translate('hour')} · ${formatCompact(grossPerDay)} / ${translate('day')} | ${translate('net')}: ${formatCompact(netPerDay / 24)} / ${translate('hour')} · ${formatCompact(netPerDay)} / ${translate('day')}`
                        : `${translate('Avg income')}: ${formatCompact(grossPerDay / 24)} / ${translate('hour')} · ${formatCompact(grossPerDay)} / ${translate('day')}`,
                };
            })(),
            {
                lbl: translate('Stockpile bonus'),
                val: bonusMain,
                unit: bonusPerDay > 0 ? `/ ${unitLbl}` : '',
                badge: bonusBadge,
                sub: bonusSub,
                tone: bonusPerDay > 0 ? 'accent' : 'neutral',
                tip: bonusPerDay > 0
                    ? `+${formatCompact(s.c6NetGain)} (+${formatCompact(bonusPerDay / 24)} / ${translate('hour')} · +${formatCompact(bonusPerDay)} / ${translate('day')}${bonusBadge ? ` · ${bonusBadge}` : ''})`
                    : translate('Stockpile bonus'),
            },
            ...(s.micromanagement || microNetGain > 0 ? [microKpi] : []),
            (() => {
                const finRate = s.finalDailyRate || 0;
                const finBase = s.finalBaseDailyRate || 0;
                const finMicroGain = finBase > 1e-6 && finRate > finBase + 1 ? (finRate - finBase) : 0;
                const finPct = finMicroGain > 0 ? (finMicroGain / finBase) * 100 : 0;
                const finBadge = finPct >= 0.05 ? `+${finPct.toFixed(1).replace(/\.0$/, '')}%` : '';
                return {
                    lbl: translate('RV {rv} income').replace('{rv}', String(toRv)),
                    val: formatCompact(finRate / unitDiv),
                    unit: `/ ${unitLbl}`,
                    badge: finBadge,
                    sub: `${formatCompact(finRate / altDiv)} / ${altLbl}`,
                    tone: 'accent',
                    tip: finMicroGain > 0
                        ? `${translate('RV {rv} income').replace('{rv}', String(toRv))}: ${formatCompact(finRate / 24)} / ${translate('hour')} · ${formatCompact(finRate)} / ${translate('day')} (${translate('Base RV {rv} income').replace('{rv}', String(toRv))}: ${formatCompact(finBase)} / ${translate('day')}, ${finBadge})`
                        : `${translate('RV {rv} income').replace('{rv}', String(toRv))}: ${formatCompact(finRate / 24)} / ${translate('hour')} · ${formatCompact(finRate)} / ${translate('day')}`,
                };
            })(),
        ];
        kpisEl.innerHTML = kpis.map((k) => {
            const cls = k.tone === 'neutral' ? ' is-neutral' : '';
            const subMarkup = k.subHtml
                ? `<span class="kpi-sub">${k.subHtml}</span>`
                : (k.sub ? `<span class="kpi-sub">${esc(k.sub)}</span>` : '');
            return `<div class="p9-kpi${cls}" title="${esc(k.tip || '')}">
                <div class="kpi-head"><span class="kpi-lbl">${esc(k.lbl)}</span>${k.badge ? `<span class="kpi-pill">${esc(k.badge)}</span>` : ''}</div>
                <strong class="kpi-val"><span>${esc(k.val)}</span>${k.unit ? `<span class="kpi-unit">${esc(k.unit)}</span>` : ''}</strong>
                ${subMarkup}
            </div>`;
        }).join('');
    };

    const renderMultiStageResult = (result, onSelectStage) => {
        lastResult = result;
        const card = document.getElementById('multi-stage-card');
        if (!card || !result?.success) return;
        isMultiStageVisible = true;
        card.hidden = false;

        const routeEl = document.getElementById('ms-route-label');
        if (routeEl) {
            routeEl.textContent = result.route.fromRv === result.route.toRv
                ? `RV ${result.route.fromRv} · ${formatDurationDays(result.summary?.totalDays ?? 30)}`
                : `RV ${result.route.fromRv} → ${result.route.toRv}`;
        }

        renderKpis(result);

        const stageLabel = (st) => {
            const sub = st.subStageCount > 1 ? ` (${st.subStageIndex}/${st.subStageCount})` : '';
            if (st.kind === 'level_up') return [`RV ${st.fromRv} → ${st.toRv}${sub}`, formatDurationDays(st.days)];
            if (st.kind === 'processing') return [`RV ${st.rv} · ${translate('Spend stock')}${sub}`, `${formatDurationDays(st.days)} · +${formatCompact(st.netGain)}`];
            if (st.kind === 'horizon') return [`RV ${st.rv} · ${translate('30-day plan')}`, `${formatDurationDays(st.days)}${st.microGain > 0 ? ` · +${formatCompact(st.microGain)}` : ''}`];
            const cycleDays = Array.isArray(st.phaseDays) && st.phaseDays.length >= 2
                ? st.phaseDays.reduce((a, b) => a + (b || 0), 0)
                : 0;
            return [
                `RV ${st.rv} · ${translate('Ongoing')}`,
                cycleDays > 0 ? `∞ · ${formatDurationDays(cycleDays)} (${st.phases.length}×)` : `∞ · ${translate('by priorities')}`,
            ];
        };

        const renderStageBody = () => {
            const st = result.stages[activeStageIdx] || result.stages[0];
            if (!st) return;
            if (!doneByStage[st.id]) doneByStage[st.id] = new Set();
            const doneSet = doneByStage[st.id];

            const tabsEl = document.getElementById('ms-stage-tabs');
            if (tabsEl) {
                tabsEl.innerHTML = '';
                const makeTabBtn = (sItem, i) => {
                    const [t] = stageLabel(sItem);
                    const teamCount = i > 0 ? (sItem.diff?.team?.length || 0) : 0;
                    const recipeCount = normalizeRecipesForCards(sItem.diff?.recipes || []).length;
                    const switchCount = sItem.switches?.length || 0;
                    const total = (sItem.diff?.upgrades?.length || 0) + teamCount + recipeCount + switchCount;
                    const done = doneByStage[sItem.id]?.size || 0;
                    const pct = total ? Math.round((done / total) * 100) : 0;
                    const durTxt = Number.isFinite(sItem.days) && sItem.days > 0 ? formatDurationDays(sItem.days) : '∞';
                    const coinsPerHour = (sItem.plan?.rate_per_second || 0) * 3600;
                    const incTxt = `${formatCompact(coinsPerHour)}/${translate('h')}`;
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.className = 'p1-tab';
                    b.setAttribute('role', 'tab');
                    b.setAttribute('aria-selected', String(i === activeStageIdx));
                    b.tabIndex = i === activeStageIdx ? 0 : -1;
                    b.innerHTML = `<span class="ms-tab-head"><strong>${esc(t)}</strong>${total ? `<span class="ms-tab-checks">${done}/${total} ✓</span>` : ''}</span><span class="ms-tab-metrics"><span class="ms-tab-time">⏱ ${esc(durTxt)}</span><span class="ms-tab-income"><img src="./home-coin.webp" alt="" class="ms-tab-coin">${esc(incTxt)}</span></span>${total ? `<span class="ms-step-bar"><i style="width:${pct}%"></i></span>` : ''}`;
                    b.onclick = () => {
                        activeStageIdx = i;
                        activePhaseIdx = 0;
                        renderStageBody();
                        onSelectStage?.(sItem, i, 0);
                    };
                    return b;
                };

                const indexed = result.stages.map((sItem, i) => ({ sItem, i }));
                const lvlItems = indexed.filter(x => x.sItem.kind === 'level_up');
                const procItems = indexed.filter(x => x.sItem.kind === 'processing');
                const steadyItems = indexed.filter(x => x.sItem.kind !== 'level_up' && x.sItem.kind !== 'processing');
                const hasProcessing = procItems.length > 0;
                const targetRv = result.route?.toRv ?? steadyItems[0]?.sItem?.rv ?? '';

                const buildPhaseGroup = (cls, title, durTxt, items) => {
                    const grp = document.createElement('div');
                    grp.className = `ms-phase-group ${cls}`;
                    grp.style.setProperty('--phase-span', String(items.length));
                    const head = document.createElement('div');
                    head.className = 'ms-phase-head';
                    head.innerHTML = `<span>${esc(title)}</span>${durTxt ? `<span class="ms-phase-dur">${esc(durTxt)}</span>` : ''}`;
                    grp.appendChild(head);

                    const cards = document.createElement('div');
                    cards.className = 'ms-phase-cards';
                    if (items.length === 1) cards.classList.add('is-single');
                    else if (items.length % 2 === 1) cards.classList.add('is-odd');

                    items.forEach((item, pos) => {
                        if (pos > 0) {
                            const arr = document.createElement('span');
                            arr.className = 'ms-step-arrow';
                            arr.setAttribute('aria-hidden', 'true');
                            arr.textContent = '›';
                            cards.appendChild(arr);
                        }
                        cards.appendChild(makeTabBtn(item.sItem, item.i));
                    });
                    grp.appendChild(cards);
                    return grp;
                };

                let phaseNum = 1;
                if (lvlItems.length) {
                    const lvlTitle = hasProcessing
                        ? translate('Level up & save goods')
                        : translate('Level up to RV {rv}').replace('{rv}', String(targetRv));
                    const totalLvlDays = lvlItems.reduce((sum, x) => sum + (Number.isFinite(x.sItem.days) ? x.sItem.days : 0), 0);
                    const lvlDur = lvlItems.length > 1 && totalLvlDays > 0 ? formatDurationDays(totalLvlDays) : '';
                    tabsEl.appendChild(buildPhaseGroup('is-lvl', `${phaseNum++}. ${lvlTitle}`, lvlDur, lvlItems));
                }

                const procGroup = procItems.length
                    ? buildPhaseGroup('is-proc', `${phaseNum++}. ${translate('Spend saved goods')}`, '', procItems)
                    : null;
                const isHorizonSteady = steadyItems.length === 1 && steadyItems[0]?.sItem?.kind === 'horizon';
                const steadyGroup = steadyItems.length
                    ? buildPhaseGroup(
                        'is-steady',
                        isHorizonSteady
                            ? `${phaseNum++}. ${translate('30-day plan')}`
                            : `${phaseNum++}. ${hasProcessing ? translate('After stock runs out') : translate('After reaching RV {rv}').replace('{rv}', String(targetRv))}`,
                        '',
                        steadyItems
                    )
                    : null;

                if (procGroup && steadyGroup) {
                    const tail = document.createElement('div');
                    tail.className = 'ms-phase-tail';
                    tail.appendChild(procGroup);
                    tail.appendChild(steadyGroup);
                    tabsEl.appendChild(tail);
                } else {
                    if (procGroup) tabsEl.appendChild(procGroup);
                    if (steadyGroup) tabsEl.appendChild(steadyGroup);
                }
                if (!tabsEl.dataset.keyInit) {
                    tabsEl.dataset.keyInit = '1';
                    tabsEl.addEventListener('keydown', (e) => {
                        const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
                        if (!keys.includes(e.key)) return;
                        const tabs = [...tabsEl.querySelectorAll('.p1-tab')];
                        if (!tabs.length) return;
                        const idx = tabs.indexOf(document.activeElement);
                        let nextIdx = idx >= 0 ? idx : activeStageIdx;
                        if (e.key === 'ArrowRight') nextIdx = (nextIdx + 1) % tabs.length;
                        else if (e.key === 'ArrowLeft') nextIdx = (nextIdx - 1 + tabs.length) % tabs.length;
                        else if (e.key === 'Home') nextIdx = 0;
                        else if (e.key === 'End') nextIdx = tabs.length - 1;
                        e.preventDefault();
                        activeStageIdx = nextIdx;
                        activePhaseIdx = 0;
                        renderStageBody();
                        tabsEl.querySelectorAll('.p1-tab')[nextIdx]?.focus();
                        const sItem = result.stages[nextIdx];
                        if (sItem) onSelectStage?.(sItem, nextIdx, 0);
                    });
                }
            }

            renderActionsCard();

            const gapWarnEl = document.getElementById('ms-gap-warning');
            if (gapWarnEl) {
                const opt = result.summary?.optimality;
                const routeGapPct = (opt && !opt.proven && Number.isFinite(opt.gap)) ? opt.gap * 100 : 0;
                const stageMicroGapPct = (st && !st.microProven && Number.isFinite(st.microGap)) ? st.microGap * 100 : 0;
                const sumMicroGapPct = Number.isFinite(result.summary?.microGap) ? result.summary.microGap * 100 : 0;
                const maxGapPct = Math.max(routeGapPct, stageMicroGapPct, sumMicroGapPct);
                if (maxGapPct > 0.3) {
                    const fmtGap = maxGapPct < 1
                        ? (Math.ceil(maxGapPct * 100) / 100).toFixed(2)
                        : (Math.ceil(maxGapPct * 10) / 10).toFixed(1);
                    gapWarnEl.textContent = `⚠ ${translate('Approximate plan: up to {gap}% more profit may be possible (the solver stopped before proving the exact optimum).').replace('{gap}', fmtGap)}`;
                    gapWarnEl.hidden = false;
                } else {
                    gapWarnEl.textContent = '';
                    gapWarnEl.hidden = true;
                }
            }

            const hasPhases = Array.isArray(st.phases) && st.phases.length >= 2;
            const phaseIdx = hasPhases ? Math.min(st.phases.length - 1, Math.max(0, activePhaseIdx)) : 0;
            const phaseCount = hasPhases ? st.phases.length : 0;
            const pDaysList = hasPhases
                ? (Array.isArray(st.phaseDays) && st.phaseDays.length === phaseCount
                    ? st.phaseDays
                    : st.phases.map(() => (Number.isFinite(st.days) ? st.days / phaseCount : 30 / phaseCount)))
                : [];
            const fmtD = (v) => (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1));
            const phaseRanges = [];
            if (hasPhases) {
                let cumD = 0;
                pDaysList.forEach((durD, pIdx) => {
                    const startD = cumD;
                    cumD += durD || 0;
                    const endD = pIdx === phaseCount - 1 && Number.isFinite(st.days) ? st.days : cumD;
                    phaseRanges.push({ startD, endD, durD: durD || 0 });
                });
            }

            const buildPhaseSwitcher = () => {
                const switcher = document.createElement('div');
                switcher.className = 'ms-phase-switcher';
                switcher.setAttribute('role', 'group');
                switcher.setAttribute('aria-label', translate('Stage phases'));
                phaseRanges.forEach(({ startD, endD }, pIdx) => {
                    const title = translate('Phase {n}').replace('{n}', String(pIdx + 1));
                    const range = translate('Day {from}–{to}')
                        .replace('{from}', fmtD(startD))
                        .replace('{to}', fmtD(endD));
                    const btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'ms-phase-btn';
                    btn.setAttribute('aria-pressed', String(phaseIdx === pIdx));
                    btn.innerHTML = `${esc(title)}<small>${esc(range)}</small>`;
                    btn.onclick = () => {
                        if (activePhaseIdx === pIdx) return;
                        activePhaseIdx = pIdx;
                        renderStageBody();
                        onSelectStage?.(st, activeStageIdx, pIdx);
                    };
                    switcher.appendChild(btn);
                });
                return switcher;
            };

            const flowPhaseBarEl = document.getElementById('flow-phase-tabs');
            if (flowPhaseBarEl) {
                flowPhaseBarEl.innerHTML = '';
                if (hasPhases) {
                    flowPhaseBarEl.appendChild(buildPhaseSwitcher());
                    flowPhaseBarEl.hidden = false;
                } else {
                    flowPhaseBarEl.hidden = true;
                }
            }

            const prodEl = document.getElementById('ms-stage-prod');
            if (prodEl) {
                const activePlan = hasPhases ? st.phases[phaseIdx] : st.plan;
                const [, sub] = stageLabel(st, activeStageIdx);
                prodEl.innerHTML = `<p class="m3-title">${esc(translate('Stage production'))} · ${esc(sub)}</p>`;
                if (hasPhases) prodEl.appendChild(buildPhaseSwitcher());

                // Per-stage income strip (Home Coins + total + active priority rates)
                const incRow = document.createElement('div');
                incRow.className = 'p-chips-row';
                incRow.style.marginBottom = '0.55rem';
                const rateMult = rateUnit === 'day' ? 24 : 1;
                const unitLbl = translate(rateUnit === 'day' ? 'day' : 'hour');
                const coinsPerHour = (activePlan?.rate_per_second || 0) * 3600;
                const coinPill = document.createElement('span');
                coinPill.className = 'p-pill accent';
                const coinImg = document.createElement('img');
                coinImg.src = './home-coin.webp';
                coinImg.alt = '';
                coinImg.style.cssText = 'width:16px;height:16px;object-fit:contain;';
                coinPill.appendChild(coinImg);
                let coinTxt = `${formatCompact(coinsPerHour * rateMult)} / ${unitLbl}`;
                const shownDays = hasPhases ? (st.phaseDays?.[phaseIdx] ?? st.days) : st.days;
                if (st.kind === 'processing' && st.netGain > 0 && !hasPhases) {
                    coinTxt += ` · +${formatCompact(st.netGain)} ${translate('net')}`;
                } else if (Number.isFinite(shownDays) && shownDays > 0) {
                    coinTxt += ` · ${translate('total')} ${formatCompact(coinsPerHour * 24 * shownDays)}`;
                }
                coinPill.appendChild(document.createTextNode(coinTxt));
                incRow.appendChild(coinPill);

                const seenTargets = new Set(['level_up', 'coins']);
                const fmtRateU = (perHour) => {
                    const v = perHour * rateMult;
                    return v < 10 ? v.toFixed(1) : formatCompact(v);
                };
                for (const p of activePlan?.priorities || []) {
                    if (!p?.target || seenTargets.has(p.target) || (p.per_second || 0) <= 1e-9) continue;
                    seenTargets.add(p.target);
                    const pill = document.createElement('span');
                    pill.className = 'p-pill';
                    pill.textContent = `${translate(p.target)}: ${fmtRateU(p.per_second * 3600)} / ${unitLbl}`;
                    incRow.appendChild(pill);
                }
                if ((activePlan?.season_points || 0) > 1e-9 && !seenTargets.has('season_points')) {
                    const pill = document.createElement('span');
                    pill.className = 'p-pill';
                    pill.textContent = `${translate('season_points')}: ${fmtRateU(activePlan.season_points * 3600)} / ${unitLbl}`;
                    incRow.appendChild(pill);
                }
                prodEl.appendChild(incRow);

                const recRow = document.createElement('div');
                recRow.className = 'p-chips-row';
                const prodNames = activePlan?.coin_items?.length
                    ? [...new Set(activePlan.coin_items.filter(s => s.status === 'producing').map(s => s.item_name))]
                    : (activePlan?.recipes || []).filter(r => (r.rate_per_second || 0) > 1e-9).map(r => r.name);
                prodNames.forEach(name => {
                    const pill = document.createElement('span');
                    pill.className = 'p-pill';
                    pill.appendChild(makeSprite(name, 18));
                    pill.appendChild(document.createTextNode(formatName(name)));
                    bindItemTooltip(pill, name, mainTooltip);
                    recRow.appendChild(pill);
                });
                prodEl.appendChild(recRow);
                if (st.carry?.length) {
                    const cRow = document.createElement('div');
                    cRow.className = 'p-chips-row';
                    cRow.style.marginTop = '0.55rem';
                    cRow.innerHTML = `<span class="hint small">${esc(translate('Stockpiled for next stage:'))}</span>`;
                    st.carry.forEach(([id, q]) => {
                        const pill = document.createElement('span');
                        pill.className = 'p-pill accent';
                        pill.appendChild(makeSprite(id, 18));
                        pill.appendChild(document.createTextNode(`${formatName(id)} ×${formatCompact(q)}`));
                        bindItemTooltip(pill, id, mainTooltip);
                        cRow.appendChild(pill);
                    });
                    prodEl.appendChild(cRow);
                }
            }
        };

        currentRenderBody = renderStageBody;
        activeStageIdx = 0;
        activePhaseIdx = 0;
        renderStageBody();
        if (result.stages.length) onSelectStage?.(result.stages[0], 0, 0);
    };

    const hideMultiStageResult = () => {
        currentRenderBody = null;
        isMultiStageVisible = false;
        const card = document.getElementById('multi-stage-card');
        if (card) card.hidden = true;
        const flowPhaseBarEl = document.getElementById('flow-phase-tabs');
        if (flowPhaseBarEl) { flowPhaseBarEl.hidden = true; flowPhaseBarEl.innerHTML = ''; }
        document.getElementById('wtd5-popover')?._closePop?.();
        renderActionsCard();
    };

    return {
        getState: () => ({ ...state, stock: { ...state.stock } }),
        getShareState: () => {
            const out = {};
            if (state.targetRv > 0) out.targetRv = state.targetRv;
            if (state.includeProcessing) out.includeProcessing = true;
            if (state.micromanagement) out.micromanagement = true;
            if (state.micromanagement && state.micromanagementIncludeFields) out.micromanagementIncludeFields = true;
            if (state.dailyCoinExpense > 0) out.dailyCoinExpense = state.dailyCoinExpense;
            if (state.coinsHave > 0) out.coinsHave = state.coinsHave;
            if (state.sandHave > 0) out.sandHave = state.sandHave;
            if (state.woodHave > 0) out.woodHave = state.woodHave;
            const cleanStock = Object.fromEntries(
                Object.entries(state.stock || {}).filter(([k, v]) => typeof k === 'string' && Number.isFinite(Number(v)) && Number(v) > 0)
                    .map(([k, v]) => [k, Number(v)])
            );
            if (Object.keys(cleanStock).length) out.stock = cleanStock;
            return out;
        },
        applyShareState: (shared, { persist = false } = {}) => {
            const src = (shared && typeof shared === 'object' && !Array.isArray(shared)) ? shared : {};
            state.targetRv = Number.isFinite(Number(src.targetRv)) && Number(src.targetRv) > 0
                ? clamp(Math.round(Number(src.targetRv)), 1, MAX_HOME_LEVEL)
                : 0;
            state.includeProcessing = Boolean(src.includeProcessing);
            state.micromanagement = Boolean(src.micromanagement);
            state.micromanagementIncludeFields = Boolean(src.micromanagement && src.micromanagementIncludeFields);
            state.dailyCoinExpense = Math.max(0, Number(src.dailyCoinExpense) || 0);
            state.coinsHave = Math.max(0, Number(src.coinsHave) || 0);
            state.sandHave = Math.max(0, Number(src.sandHave) || 0);
            state.woodHave = Math.max(0, Number(src.woodHave) || 0);
            const cleanStock = {};
            if (src.stock && typeof src.stock === 'object' && !Array.isArray(src.stock)) {
                for (const [k, v] of Object.entries(src.stock)) {
                    const num = Number(v);
                    if (typeof k === 'string' && Number.isFinite(num) && num > 0) cleanStock[k] = num;
                }
            }
            state.stock = cleanStock;
            if (expInput) expInput.value = String(state.dailyCoinExpense || 0);
            if (coinsInput) coinsInput.value = String(state.coinsHave || 0);
            if (sandInput) sandInput.value = String(state.sandHave || 0);
            if (woodInput) woodInput.value = String(state.woodHave || 0);
            if (persist) saveState(state);
            updateSummary();
            renderGrid();
            enhancePriorityList(null, getHomeLevel());
        },
        setItemsData: (allItems) => {
            itemEnvMap.clear();
            for (const it of allItems || []) {
                if (it?.name && it.environment) itemEnvMap.set(it.name, it.environment);
            }
            chains = buildChains(allItems);
            renderGrid();
        },
        setHomeLevel: (rv) => {
            normalizeTargetRv(rv);
            saveState(state);
        },
        clearState: () => {
            try { localStorage.removeItem(STORAGE_KEY); } catch (_) { /* ignore */ }
        },
        isMultiStageActive: (input, curRv) => {
            const hasLevelUp = !!input?.priorities?.includes('level_up') && curRv < MAX_HOME_LEVEL;
            if (hasLevelUp) {
                const { target } = normalizeTargetRv(curRv);
                return target > curRv;
            }
            if (state.micromanagement && (!input?.currency || input.currency === 'coins')) {
                return true;
            }
            return false;
        },
        getSolverOptions: (input = null) => {
            const curRv = getHomeLevel();
            const { target } = normalizeTargetRv(curRv);
            const combinedStock = { ...state.stock };
            if (state.coinsHave > 0) combinedStock.coins = state.coinsHave;
            if (state.sandHave > 0) combinedStock.mineral_sand = state.sandHave;
            if (state.woodHave > 0) combinedStock.wood_block = state.woodHave;
            const hasLevelUp = input ? !!input.priorities?.includes('level_up') : true;
            const isHorizonOnly = curRv >= MAX_HOME_LEVEL || !hasLevelUp;
            return {
                targetRv: isHorizonOnly ? curRv : target,
                includeProcessing: isHorizonOnly ? false : state.includeProcessing,
                micromanagement: !!state.micromanagement,
                micromanagementIncludeFields: !!state.micromanagementIncludeFields,
                stock: combinedStock,
                dailyCoinExpense: state.dailyCoinExpense,
            };
        },
        enhancePriorityList,
        renderMultiStageResult,
        hideMultiStageResult,
        setStageSeeds: ({ seeds = [], horizonLabel = '', recipeMeta = null, switchRecipeMeta = null, switchRecipeMetaByPhase = null, planRecipes = null, plan = null, planDays = null, onGotoLayout = null, onOpenClimateGuide = null, getClimateDiagrams = null } = {}) => {
            stageSeeds = seeds;
            seedsHorizonLabel = horizonLabel;
            if (recipeMeta !== null) stageRecipeMeta = recipeMeta;
            stageSwitchRecipeMeta = switchRecipeMeta || {};
            stageSwitchRecipeMetaByPhase = Array.isArray(switchRecipeMetaByPhase) ? switchRecipeMetaByPhase : null;
            if (planRecipes !== null) stagePlanRecipes = planRecipes;
            if (plan !== null) stagePlan = plan;
            stagePlanDays = planDays;
            if (onGotoLayout) onGotoLayoutCb = onGotoLayout;
            if (onOpenClimateGuide) onOpenClimateGuideCb = onOpenClimateGuide;
            if (getClimateDiagrams) getClimateDiagramsCb = getClimateDiagrams;
            renderActionsCard();
        },
        setStageRecipeMeta: (recipeMeta) => {
            if (recipeMeta != null) {
                stageRecipeMeta = recipeMeta;
                renderActionsCard();
            }
        },
        setRateUnit: (unit) => {
            rateUnit = unit === 'rv' ? 'rv' : (unit === 'hour' ? 'hour' : 'day');
            const card = document.getElementById('multi-stage-card');
            if (lastResult && card && !card.hidden) {
                renderKpis(lastResult);
                currentRenderBody?.();
            }
        },
    };
}
