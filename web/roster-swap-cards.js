import { personalityLetter, PERSONALITY_PAIRS } from './facility-config.js';
import { placeRosterCopy } from './roster-slots.js';

const SWAP_UNITS = {
    second: { scale: 1 / 3600, label: 'Home Coins/s' },
    minute: { scale: 1 / 60, label: 'Home Coins/min' },
    hour: { scale: 1, label: 'Home Coins/hour' },
    day: { scale: 24, label: 'Home Coins/day' },
};

function createPortrait(member) {
    const frame = document.createElement('span');
    frame.className = 'production-portrait' + (member.prismana ? ' prismana' : '');
    frame.title = member.name;
    const art = document.createElement('span');
    art.className = 'production-portrait-art';
    const fallback = document.createElement('span');
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = member.name.slice(0, 2);
    art.append(fallback);
    if (member.photo) {
        const img = document.createElement('img');
        img.alt = member.name;
        img.src = member.photo;
        img.className = 'game-head';
        img.loading = 'lazy';
        img.decoding = 'async';
        img.referrerPolicy = 'no-referrer';
        img.draggable = false;
        img.onload = () => { img.classList?.add('loaded'); };
        if (img.complete && img.naturalWidth) img.classList?.add('loaded');
        art.append(img);
    }
    frame.append(art);
    return frame;
}

function resolveTarget(row, members, portraitOf) {
    if (row.target) {
        const owned = row.target.ownedMember != null ? members[row.target.ownedMember] : null;
        const photo = (row.target.catalogId ? portraitOf(row.target.catalogId) : '') || owned?.photo || '';
        return {
            catalogId: row.target.catalogId ?? null,
            name: row.target.name || owned?.name || '',
            photo,
            prismana: Boolean(row.target.prismana),
            equivalents: row.target.equivalents ?? [],
            useOwnedUnused: row.target.useOwnedUnused ?? null,
        };
    }
    if (row.to != null && members[row.to]) {
        return { catalogId: null, ...members[row.to], equivalents: [], useOwnedUnused: null };
    }
    return null;
}

// Each tile is an independent swap measured against the same base plan.
export function renderRosterSwaps(section, report, members, translate, format, rateUnit = 'hour', options = {}) {
    const grid = section.querySelector('#roster-swaps-grid');
    grid.replaceChildren();
    const rows = report?.rows ?? [];
    const hasHiddenPrismana = Boolean(!rows.length && report?.skippedPrismana > 0 && !report?.includePrismana);
    section.hidden = !rows.length && !hasHiddenPrismana;
    const { scale, label: unitKey } = SWAP_UNITS[rateUnit] || SWAP_UNITS.hour;
    const headingUnit = section.querySelector?.('#roster-swaps-unit');
    const hasIncomeGain = rows.some(r => Math.round(r.gain ?? 0) > 0);
    if (headingUnit) {
        headingUnit.textContent = translate(unitKey);
        headingUnit.hidden = rows.length > 0 && !hasIncomeGain;
    }
    const prismanaLabel = section.querySelector?.('#roster-swaps-prismana-label');
    if (prismanaLabel) prismanaLabel.textContent = translate('Include Prismana');
    const emptyNote = section.querySelector?.('#roster-swaps-empty');
    if (emptyNote) {
        emptyNote.hidden = !hasHiddenPrismana;
        if (hasHiddenPrismana) {
            emptyNote.textContent = translate('No non-Prismana swaps found. Turn on Include Prismana to check Prismana forms.');
        }
    }
    if (section.hidden) return;

    const portraitOf = options.portraitOf ?? (() => '');
    const onSelect = typeof options.onSelect === 'function' ? options.onSelect : null;

    for (const row of rows) {
        const fromList = Array.isArray(row.fromList) ? row.fromList : (row.from != null ? [row.from] : []);
        const fromMembers = fromList.map(i => members[i]).filter(Boolean);
        if (fromList.length > 0 && fromMembers.length !== fromList.length) continue;
        const toMember = resolveTarget(row, members, portraitOf);
        if ((row.to != null || row.target != null) && !toMember) continue;

        const tile = document.createElement(onSelect ? 'button' : 'div');
        if (onSelect) {
            tile.type = 'button';
            tile.setAttribute('aria-haspopup', 'dialog');
        }
        tile.className = 'roster-swap';
        const hasGain = Math.round(row.gain ?? 0) > 0;
        const savedSlots = row.savedSlots ?? 0;
        const filledAssumed = row.filledAssumed ?? 0;
        const scaledGain = (row.gain ?? 0) * scale;
        const scaledTotal = (row.hour ?? 0) * scale;
        const formatVal = v => scale < 1 && Math.abs(v) < 10 ? format(Number(v.toFixed(1))) : format(Math.round(v));
        const amount = '+' + formatVal(scaledGain);
        const totalFormatted = formatVal(scaledTotal);
        const unit = translate(unitKey);

        const needed = row.traits ?? [];
        const letters = needed.map(personalityLetter).filter(Boolean).join('');
        const traitNames = needed.map(t => {
            const letter = personalityLetter(t);
            const label = translate(t);
            return letter ? `${label} (${letter})` : label;
        }).join(', ');

        const sourceLabel = fromMembers.length ? fromMembers.map(m => m.name).join(' + ') : translate('Add Aniimo');
        const equivNames = (toMember?.equivalents ?? []).map(e => e.name);
        const targetLabel = toMember
            ? (equivNames.length ? `${toMember.name} (${translate('or')} ${equivNames.join(', ')})` : toMember.name)
            : translate('Unassign');

        const effectParts = [];
        if (hasGain) effectParts.push(`${amount} ${unit} (${totalFormatted} ${unit})`);
        if (savedSlots > 0) {
            const slotText = translate('-{n} Aniimo').replace('{n}', String(savedSlots));
            effectParts.push(row.peakLoad != null ? `${slotText} · ${Math.round(row.peakLoad * 100)}%` : slotText);
        } else if (filledAssumed > 0 && !hasGain) {
            effectParts.push(translate('Replaces assumed Aniimo'));
        }
        if (traitNames) effectParts.push(traitNames);
        const summaryText = `${sourceLabel} → ${targetLabel}: ${effectParts.join(' · ')}`;
        tile.title = summaryText;
        tile.setAttribute('aria-label', summaryText);

        const arrow = document.createElement('span');
        arrow.className = 'roster-swap-arrow';
        arrow.textContent = '→';
        arrow.setAttribute('aria-hidden', 'true');

        // Left side: 1 portrait (legacy flat layout), multi-portrait group, or '+' add marker
        if (fromMembers.length === 1) {
            tile.append(createPortrait(fromMembers[0]));
        } else if (fromMembers.length > 1) {
            const group = document.createElement('span');
            group.className = 'roster-swap-group';
            for (const m of fromMembers) group.append(createPortrait(m));
            tile.append(group);
        } else {
            const add = document.createElement('span');
            add.className = 'roster-swap-add';
            add.textContent = '+';
            add.title = translate('Add Aniimo');
            add.setAttribute('aria-hidden', 'true');
            tile.append(add);
        }

        tile.append(arrow);

        // Right side: target portrait (+ optional equivalent count), or '✕' unassign marker
        if (toMember) {
            tile.append(createPortrait(toMember));
            if (equivNames.length) {
                const equiv = document.createElement('span');
                equiv.className = 'roster-swap-equiv';
                equiv.textContent = '+' + equivNames.length;
                equiv.title = equivNames.join(', ');
                tile.append(equiv);
            }
        } else {
            const remove = document.createElement('span');
            remove.className = 'roster-swap-remove';
            remove.textContent = '✕';
            remove.title = translate('Unassign');
            remove.setAttribute('aria-hidden', 'true');
            tile.append(remove);
        }

        if (letters) {
            const badge = document.createElement('span');
            badge.className = 'roster-swap-traits';
            badge.textContent = letters;
            badge.title = traitNames;
            tile.append(badge);
        }

        if (savedSlots > 0) {
            const slots = document.createElement('span');
            slots.className = 'roster-swap-slots';
            slots.textContent = translate('-{n} Aniimo').replace('{n}', String(savedSlots));
            if (row.peakLoad != null) slots.title = `${Math.round(row.peakLoad * 100)}%`;
            tile.append(slots);
        }

        if (hasGain) {
            const gain = document.createElement('span');
            gain.className = 'roster-swap-gain';
            gain.textContent = amount;
            tile.append(gain);
        } else if (filledAssumed > 0 && savedSlots === 0) {
            const fill = document.createElement('span');
            fill.className = 'roster-swap-fill';
            fill.textContent = translate('−1 assumed');
            tile.append(fill);
        }

        if (onSelect) {
            const details = {
                fromMembers,
                toMember,
                sourceLabel,
                targetLabel,
                summaryText,
                effectParts,
                traitNames,
                amount,
                totalFormatted,
                unit,
                hasGain,
                savedSlots,
                filledAssumed,
            };
            tile.addEventListener?.('click', () => onSelect(row, details));
        }

        grid.append(tile);
    }

    if (!grid.childNodes?.length && !grid.children?.length && !hasHiddenPrismana) section.hidden = true;
}

export function renderRosterSwapDialog(body, row, details, options = {}) {
    const translate = options.translate ?? (s => s);
    const portraitOf = options.portraitOf ?? (() => '');
    const onChoose = options.onChoose ?? (() => {});
    body.replaceChildren();

    const { fromMembers, toMember, traitNames, amount, totalFormatted, unit, hasGain, savedSlots, filledAssumed } = details;
    const choices = toMember
        ? [
            { id: toMember.catalogId, name: toMember.name, photo: toMember.photo, prismana: toMember.prismana },
            ...(toMember.equivalents ?? []).map(e => ({
                id: e.id,
                name: e.name,
                photo: portraitOf(e.id),
                prismana: Boolean(e.prismana),
            })),
        ]
        : [];
    let selected = choices[0] ?? null;

    const visual = document.createElement('div');
    visual.className = 'roster-swap-dialog-visual';

    const leftSide = document.createElement('span');
    leftSide.className = 'roster-swap-dialog-side';
    if (fromMembers.length) {
        fromMembers.forEach((m, idx) => {
            if (idx > 0) {
                const plus = document.createElement('span');
                plus.className = 'roster-swap-dialog-plus';
                plus.textContent = '+';
                plus.setAttribute('aria-hidden', 'true');
                leftSide.append(plus);
            }
            const item = document.createElement('span');
            item.className = 'roster-swap-dialog-member';
            item.append(createPortrait(m));
            const label = document.createElement('span');
            label.textContent = m.name;
            item.append(label);
            leftSide.append(item);
        });
    } else {
        const item = document.createElement('span');
        item.className = 'roster-swap-dialog-member';
        const add = document.createElement('span');
        add.className = 'roster-swap-add';
        add.textContent = '+';
        add.setAttribute('aria-hidden', 'true');
        const label = document.createElement('span');
        label.textContent = translate('Add Aniimo');
        item.append(add, label);
        leftSide.append(item);
    }

    const arrow = document.createElement('span');
    arrow.className = 'roster-swap-dialog-arrow';
    arrow.textContent = '→';
    arrow.setAttribute('aria-hidden', 'true');

    const rightSide = document.createElement('span');
    rightSide.className = 'roster-swap-dialog-side';

    const note = document.createElement('p');
    note.className = 'roster-swap-dialog-note';

    const describeTarget = target => {
        if (!target) return '';
        return traitNames ? `${target.name} (${traitNames})` : target.name;
    };

    const renderTargetAndNote = () => {
        rightSide.replaceChildren();
        if (selected) {
            const item = document.createElement('span');
            item.className = 'roster-swap-dialog-member';
            item.append(createPortrait(selected));
            const label = document.createElement('span');
            label.textContent = selected.name;
            item.append(label);
            rightSide.append(item);
        } else {
            const item = document.createElement('span');
            item.className = 'roster-swap-dialog-member';
            const remove = document.createElement('span');
            remove.className = 'roster-swap-remove';
            remove.textContent = '✕';
            remove.setAttribute('aria-hidden', 'true');
            const label = document.createElement('span');
            label.textContent = translate('Unassign');
            item.append(remove, label);
            rightSide.append(item);
        }

        const ownedFromMembers = fromMembers.filter(m => !m.suggested);
        const sourceText = ownedFromMembers.map(m => m.name).join(' + ');
        const targetText = describeTarget(selected);
        const usesOwned = toMember?.useOwnedUnused != null && selected?.id === toMember.catalogId;
        if (!selected) {
            note.textContent = translate('Removes {source} from My Aniimo and recalculates the plan.')
                .replace('{source}', sourceText || fromMembers.map(m => m.name).join(' + '));
        } else if (usesOwned && ownedFromMembers.length) {
            note.textContent = translate('Removes {source}, uses owned {target}, and recalculates the plan.')
                .replace('{source}', sourceText)
                .replace('{target}', targetText);
        } else if (usesOwned) {
            note.textContent = translate('Updates {target} in My Aniimo and recalculates the plan.')
                .replace('{target}', targetText);
        } else if (!ownedFromMembers.length) {
            note.textContent = translate('Adds {target} to My Aniimo and recalculates the plan.')
                .replace('{target}', targetText);
        } else {
            note.textContent = translate('Replaces {source} with {target} in My Aniimo and recalculates the plan.')
                .replace('{source}', sourceText)
                .replace('{target}', targetText);
        }
    };

    renderTargetAndNote();
    visual.append(leftSide, arrow, rightSide);
    body.append(visual);

    const effects = document.createElement('div');
    effects.className = 'roster-swap-dialog-effects';
    if (hasGain) {
        const pill = document.createElement('span');
        pill.className = 'roster-swap-dialog-pill is-gain';
        pill.textContent = `${amount} ${unit} (${totalFormatted} ${unit})`;
        effects.append(pill);
    }
    if (savedSlots > 0) {
        const pill = document.createElement('span');
        pill.className = 'roster-swap-dialog-pill is-slots';
        const slotText = translate('-{n} Aniimo').replace('{n}', String(savedSlots));
        pill.textContent = row.peakLoad != null ? `${slotText} · ${Math.round(row.peakLoad * 100)}%` : slotText;
        effects.append(pill);
    } else if (filledAssumed > 0 && !hasGain) {
        const pill = document.createElement('span');
        pill.className = 'roster-swap-dialog-pill';
        pill.textContent = translate('Replaces assumed Aniimo');
        effects.append(pill);
    }
    if (traitNames) {
        const pill = document.createElement('span');
        pill.className = 'roster-swap-dialog-pill';
        pill.textContent = traitNames;
        effects.append(pill);
    }
    if (effects.childNodes?.length || effects.children?.length) body.append(effects);

    if (choices.length > 1) {
        const box = document.createElement('div');
        box.className = 'roster-swap-dialog-choices';
        const label = document.createElement('span');
        label.className = 'roster-swap-dialog-choices-label';
        label.textContent = translate('Choose Aniimo');
        const list = document.createElement('div');
        list.className = 'roster-swap-dialog-choice-list';
        const buttons = [];
        for (const choice of choices) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'roster-swap-choice';
            btn.setAttribute('aria-pressed', choice === selected ? 'true' : 'false');
            btn.append(createPortrait(choice));
            const nameEl = document.createElement('span');
            nameEl.textContent = choice.name;
            btn.append(nameEl);
            btn.addEventListener?.('click', () => {
                selected = choice;
                for (const b of buttons) b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
                renderTargetAndNote();
                onChoose(choice.id, choice.name);
            });
            buttons.push(btn);
            list.append(btn);
        }
        box.append(label, list);
        body.append(box);
    }

    body.append(note);
    return { catalogId: selected?.id ?? null, name: selected?.name ?? '' };
}

function traitsVector(traits, base = null, personalityPairs = PERSONALITY_PAIRS) {
    const result = Array.isArray(base)
        ? personalityPairs.map((_, i) => base[i] ?? null)
        : personalityPairs.map(() => null);
    for (const trait of traits ?? []) {
        const pairIndex = personalityPairs.findIndex(pair => pair.names.includes(trait));
        if (pairIndex >= 0) result[pairIndex] = trait;
    }
    return result;
}

// Pure roster mutation for applying a Roster Swaps recommendation to My Aniimo.
export function applyRosterSwapToList(roster, rosterSlots, row, {
    catalogEntries = [],
    chosenCatalogId = null,
    personalityPairs = PERSONALITY_PAIRS,
    formName = entry => entry.form ? `${entry.name} (${entry.form})` : entry.name,
    placeCopy = placeRosterCopy,
} = {}) {
    if (!Array.isArray(roster) || !Array.isArray(rosterSlots) || !row) return null;
    const nextRoster = structuredClone(roster);
    let nextSlots = [...rosterSlots];
    const fromList = Array.isArray(row.fromList) ? [...row.fromList] : (row.from != null ? [row.from] : []);
    if (fromList.some(i => !Number.isInteger(i) || i < 0)) return null;
    const ownedFromList = fromList.filter(i => i < nextRoster.length);
    if (fromList.length && !ownedFromList.length && row.target == null && row.to == null) return null;

    const targetId = chosenCatalogId ?? row.target?.catalogId ?? null;
    const useOwnedUnused = row.target?.useOwnedUnused != null && targetId === row.target.catalogId
        ? row.target.useOwnedUnused
        : null;
    const neededTraits = row.traits ?? [];

    let replacement = null;
    if (useOwnedUnused != null) {
        if (!nextRoster[useOwnedUnused]) return null;
        if (neededTraits.length) {
            const owned = nextRoster[useOwnedUnused];
            if (owned.count > 1) {
                owned.count--;
                const copy = {
                    ...structuredClone(owned),
                    count: 1,
                    personalities: traitsVector(neededTraits, owned.personalities, personalityPairs),
                };
                const newIdx = nextRoster.length;
                nextRoster.push(copy);
                const slot = nextSlots.indexOf(useOwnedUnused);
                if (slot >= 0) nextSlots[slot] = newIdx;
                else placeCopy(nextSlots, newIdx);
            } else {
                owned.personalities = traitsVector(neededTraits, owned.personalities, personalityPairs);
            }
        }
    } else if (targetId != null) {
        const entry = catalogEntries.find(e => e.id === targetId);
        if (!entry?.abilities) return null;
        replacement = {
            name: formName(entry),
            count: 1,
            abilities: { ...entry.abilities },
            personalities: traitsVector(neededTraits, null, personalityPairs),
            family: entry.family ?? null,
            catalogId: entry.id,
        };
    } else if (row.to != null && nextRoster[row.to]) {
        const source = nextRoster[row.to];
        replacement = {
            ...structuredClone(source),
            count: 1,
            personalities: traitsVector(neededTraits, source.personalities, personalityPairs),
        };
    } else if (row.target != null || row.to != null) {
        return null;
    }

    const firstSlot = ownedFromList.length ? nextSlots.indexOf(ownedFromList[0]) : -1;
    // Remove 1 copy of each owned index in ownedFromList (descending so splices don't shift earlier indices).
    const sortedRem = [...ownedFromList].sort((a, b) => b - a);
    for (const index of sortedRem) {
        const pos = nextSlots.indexOf(index);
        if (pos >= 0) nextSlots[pos] = null;
        if (--nextRoster[index].count <= 0) {
            nextRoster.splice(index, 1);
            nextSlots = nextSlots.map(m => (m != null && m > index ? m - 1 : m));
        }
    }

    if (replacement) {
        const newIdx = nextRoster.length;
        nextRoster.push(replacement);
        if (firstSlot >= 0 && nextSlots[firstSlot] == null) {
            placeCopy(nextSlots, newIdx, firstSlot);
        } else {
            placeCopy(nextSlots, newIdx);
        }
    }

    return { roster: nextRoster, rosterSlots: nextSlots, changed: true };
}
