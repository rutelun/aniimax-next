// Lossless collapsing of identical owned roster members before LP/MILP solving
// and exact greedy expansion back to original member indices.

function memberKey(member, idx, relevantTraits, movementByMember, dispatchByMember) {
    const abilities = Object.entries(member.abilities || {})
        .filter(([, lv]) => lv > 0)
        .sort(([a], [b]) => a.localeCompare(b));
    const traits = [...new Set((member.personalities || []).filter(t => relevantTraits.has(t)))].sort();
    const family = member.family ?? null;
    const locked = [...new Set(member.locked_facilities || [])].sort();
    const movement = movementByMember[idx] ?? movementByMember[String(idx)] ?? null;
    return JSON.stringify([abilities, traits, family, locked, movement, dispatchByMember[idx]]);
}

function remapSeed(seed, oldToNew, origLen, shift) {
    if (!seed?.keys?.length || seed.keys.length !== seed.values?.length) return seed;
    const keys = [];
    const values = [];
    const idxByKey = new Map();
    for (let i = 0; i < seed.keys.length; i++) {
        const nk = seed.keys[i].replace(/(:owned:|__byowned:)(\d+)/g, (_, pfx, id) => {
            const m = Number(id);
            return `${pfx}${m < origLen ? oldToNew[m] : m - shift}`;
        });
        const prev = idxByKey.get(nk);
        if (prev !== undefined) {
            values[prev] += seed.values[i];
        } else {
            idxByKey.set(nk, keys.length);
            keys.push(nk);
            values.push(seed.values[i]);
        }
    }
    return { ...seed, keys, values };
}

export function collapseRosterInput(input, initialWitness) {
    const roster = input?.roster;
    if (!roster?.members?.length || roster._collapsed
        || (input.aniimo && !String(input.aniimo).startsWith('roster'))) {
        return { input, initialWitness, map: null };
    }
    const origMembers = roster.members;
    const origLen = origMembers.length;
    const relevantTraits = new Set(Object.values(roster.personalities || {}));
    const mv = roster.movement_by_member || {};
    const dispatchByMember = Array.from({ length: origLen }, () => []);
    for (const [key, entries] of Object.entries(roster.dispatch || {}).sort(([a], [b]) => a.localeCompare(b))) {
        const perMember = new Map();
        for (const e of entries || []) {
            if (!e || e.member == null || e.member >= origLen || !(e.share > 0)) continue;
            const prev = perMember.get(e.member);
            if (prev) {
                const s = prev.share + e.share;
                prev.travel = (prev.travel * prev.share + (e.travel_seconds || 0) * e.share) / s;
                prev.share = s;
            } else {
                perMember.set(e.member, { share: e.share, travel: e.travel_seconds || 0 });
            }
        }
        for (const [m, v] of perMember) dispatchByMember[m].push([key, v.share, v.travel]);
    }

    const groups = [];
    const groupByKey = new Map();
    const oldToNew = new Array(origLen);
    for (let i = 0; i < origLen; i++) {
        const sig = memberKey(origMembers[i], i, relevantTraits, mv, dispatchByMember);
        let gIdx = groupByKey.get(sig);
        if (gIdx === undefined) {
            gIdx = groups.length;
            groupByKey.set(sig, gIdx);
            groups.push([]);
        }
        groups[gIdx].push(i);
        oldToNew[i] = gIdx;
    }

    const collapsedLen = groups.length;
    if (collapsedLen === origLen) {
        return { input, initialWitness, map: null };
    }
    const shift = origLen - collapsedLen;
    const collapsedMembers = groups.map((ms) => ({
        ...origMembers[ms[0]],
        count: ms.reduce((sum, idx) => sum + (origMembers[idx].count || 0), 0),
    }));

    const newMv = {};
    for (let c = 0; c < collapsedLen; c++) {
        const m0 = groups[c][0];
        const val = mv[m0] ?? mv[String(m0)];
        if (val != null) newMv[c] = val;
    }

    const newDispatch = {};
    for (const [key, entries] of Object.entries(roster.dispatch || {})) {
        const merged = new Map();
        for (const e of entries || []) {
            if (!e || e.member == null) continue;
            const nm = e.member < origLen ? oldToNew[e.member] : e.member - shift;
            const prev = merged.get(nm);
            if (prev) {
                const s = prev.share + e.share;
                prev.travel_seconds = s > 0
                    ? (prev.travel_seconds * prev.share + (e.travel_seconds || 0) * e.share) / s
                    : prev.travel_seconds;
                prev.share = s;
            } else {
                merged.set(nm, { ...e, member: nm });
            }
        }
        newDispatch[key] = [...merged.values()];
    }

    const collapsedInput = {
        ...input,
        roster: {
            ...roster,
            members: collapsedMembers,
            movement_by_member: newMv,
            dispatch: newDispatch,
            _collapsed: true,
        },
    };

    let collapsedWitness = initialWitness;
    if (initialWitness && (initialWitness.seed || initialWitness.comparison_seed)) {
        collapsedWitness = {
            ...initialWitness,
            ...(initialWitness.seed ? { seed: remapSeed(initialWitness.seed, oldToNew, origLen, shift) } : {}),
            ...(initialWitness.comparison_seed ? { comparison_seed: remapSeed(initialWitness.comparison_seed, oldToNew, origLen, shift) } : {}),
        };
    }

    const map = {
        origMembers,
        origLen,
        collapsedLen,
        groups,
        oldToNew,
        residents: new Set(roster.residents || []),
        origDispatch: roster.dispatch || {},
    };
    return { input: collapsedInput, initialWitness: collapsedWitness, map };
}

function distributeGreedy(ms, total, capArr, integerOnly = false) {
    const out = [];
    if (ms.length === 1) {
        const m = ms[0];
        capArr[m] -= total;
        return [[m, total]];
    }
    let rem = total;
    for (let i = 0; i < ms.length && rem > 1e-12; i++) {
        const m = ms[i];
        const avail = Math.max(0, capArr[m]);
        let take = integerOnly
            ? Math.min(Math.floor(avail + 1e-9), Math.round(rem))
            : Math.min(avail, rem);
        if (take <= 1e-12) continue;
        capArr[m] -= take;
        rem -= take;
        out.push([m, take]);
    }
    if (rem > 1e-12 && !integerOnly && out.length) {
        const target = out[out.length - 1];
        if (capArr[target[0]] - rem >= -1e-9) {
            target[1] += rem;
            capArr[target[0]] -= rem;
        }
    }
    return out;
}

function splitProportional(ms, total, weights, fallback = ms[0]) {
    if (ms.length === 1) return [[ms[0], total]];
    const wSum = ms.reduce((s, m, i) => s + Math.max(0, weights[i]), 0);
    if (wSum <= 1e-12) return [[fallback, total]];
    const out = [];
    for (let i = 0; i < ms.length; i++) {
        const w = Math.max(0, weights[i]);
        if (w <= 1e-12) continue;
        out.push([ms[i], total * (w / wSum)]);
    }
    return out;
}

export function expandRosterPlan(plan, map) {
    if (!plan || !map) return plan;
    const { origMembers, origLen, collapsedLen, groups, oldToNew, residents, origDispatch } = map;
    const shift = origLen - collapsedLen;
    const remCap = origMembers.map(m => m.count || 0);
    const nonHaulWork = new Float64Array(origLen);
    const haulWork = new Float64Array(origLen);
    const walkWork = new Float64Array(origLen);
    const firstActive = (c) => groups[c].find(m => (origMembers[m].count || 0) > 0) ?? groups[c][0];
    const shiftMember = (m) => (m >= collapsedLen ? m + shift : firstActive(m));

    // 1. Whole posts & residents: staffing, resident coin_items, roster_posts, workplace_anchors
    const staffing = (plan.staffing || []).flatMap(([building, member, share]) => {
        if (member >= collapsedLen) return [[building, member + shift, share]];
        const isInt = Math.abs(share - Math.round(share)) < 1e-6;
        return distributeGreedy(groups[member], share, remCap, isInt).map(([m, take]) => {
            nonHaulWork[m] += take;
            return [building, m, take];
        });
    });

    const residentSteps = [];
    const postAlloc = new Map();
    const postRem = new Map();
    const rosterPosts = (plan.roster_posts || []).flatMap(([station, member, count]) => {
        if (member >= collapsedLen) return [[station, member + shift, count]];
        const isInt = Math.abs(count - Math.round(count)) < 1e-6;
        let allocMap = postAlloc.get(station);
        if (!allocMap) { allocMap = new Map(); postAlloc.set(station, allocMap); }
        let remMap = postRem.get(station);
        if (!remMap) { remMap = new Map(); postRem.set(station, remMap); }
        return distributeGreedy(groups[member], count, remCap, isInt).map(([m, take]) => {
            allocMap.set(m, (allocMap.get(m) || 0) + take);
            remMap.set(m, (remMap.get(m) || 0) + take);
            return [station, m, take];
        });
    });

    let workplaceAnchors;
    if (plan.roster_posts?.length) {
        const anchors = new Map();
        for (const [, m, count] of rosterPosts) {
            anchors.set(m, (anchors.get(m) || 0) + Math.round(count));
        }
        workplaceAnchors = [...anchors.entries()].sort((a, b) => a[0] - b[0]);
    } else {
        workplaceAnchors = (plan.workplace_anchors || []).flatMap(([member, count]) => {
            if (member >= collapsedLen) return [[member + shift, count]];
            return distributeGreedy(groups[member], count, remCap, true);
        });
    }

    const hasRoutes = (plan.roster_routes?.length || 0) > 0;
    for (const step of plan.coin_items || []) {
        if (step.crew == null) {
            residentSteps.push(step);
            continue;
        }
        if (step.crew >= collapsedLen) {
            residentSteps.push({ ...step, crew: step.crew + shift });
            continue;
        }
        const ms = groups[step.crew];
        const totalCount = step.facility_count || 0;
        if (residents.has(step.facility)) {
            if (ms.length === 1) {
                remCap[ms[0]] -= totalCount;
                nonHaulWork[ms[0]] += totalCount;
                residentSteps.push({ ...step, crew: ms[0] });
            } else {
                for (const [m, take] of distributeGreedy(ms, totalCount, remCap, true)) {
                    nonHaulWork[m] += take;
                    residentSteps.push({
                        ...step,
                        crew: m,
                        facility_count: take,
                        busy_units: step.busy_units != null && totalCount > 0
                            ? step.busy_units * (take / totalCount) : step.busy_units,
                    });
                }
            }
        } else if (ms.length === 1) {
            if (!hasRoutes && step.busy_units != null) {
                remCap[ms[0]] -= step.busy_units;
                nonHaulWork[ms[0]] += step.busy_units;
            }
            residentSteps.push({ ...step, crew: ms[0] });
        } else {
            const pMap = postAlloc.get(`recipe:${step.item_name}`) || postAlloc.get(step.facility);
            const weights = pMap ? ms.map(m => pMap.get(m) || 0) : ms.map(m => origMembers[m].count || 0);
            let splits;
            if (pMap || totalCount === 0) {
                splits = splitProportional(ms, totalCount, weights, firstActive(step.crew));
            } else {
                splits = distributeGreedy(ms, totalCount, remCap.slice(), true);
                const placed = splits.reduce((s, [, v]) => s + v, 0);
                if (placed < totalCount - 1e-9) {
                    const remWeights = ms.map(m => Math.max(0, remCap[m]));
                    const remSum = remWeights.reduce((a, b) => a + b, 0);
                    splits = splitProportional(ms, totalCount, remSum > 1e-12 ? remWeights : weights, firstActive(step.crew));
                }
            }
            for (const [m, take] of splits) {
                const frac = totalCount > 0 ? take / totalCount : 1 / splits.length;
                const busy = step.busy_units != null ? step.busy_units * frac : step.busy_units;
                if (!hasRoutes && busy != null) {
                    if (!pMap) remCap[m] -= busy;
                    nonHaulWork[m] += busy;
                }
                residentSteps.push({ ...step, crew: m, facility_count: take, busy_units: busy });
            }
        }
    }

    // 2. Roster routes (anchored posts first via postRem, mobile via remCap)
    const mobileRouteShare = new Map();
    const cropRouteShare = new Map();
    const rosterRoutes = (plan.roster_routes || []).flatMap((route) => {
        if (route.member >= collapsedLen) return [{ ...route, member: route.member + shift }];
        const ms = groups[route.member];
        const jobSum = (route.jobs || []).reduce((s, [, t]) => s + t, 0);
        const routeBusy = jobSum + (route.walking || 0);
        const isCrop = (route.local_plots || 0) > 0 || (route.jobs || []).some(([st]) => st === 'Sowing' || st === 'Watering' || st === 'Collecting');
        const recordShare = (m, f) => {
            if (route.station == null) {
                const mk = `${route.member}|${route.item}|${route.facility}`;
                let mm = mobileRouteShare.get(mk);
                if (!mm) { mm = new Map(); mobileRouteShare.set(mk, mm); }
                mm.set(m, (mm.get(m) || 0) + f);
            }
            if (isCrop) {
                let cm = cropRouteShare.get(route.member);
                if (!cm) { cm = new Map(); cropRouteShare.set(route.member, cm); }
                cm.set(m, (cm.get(m) || 0) + f);
            }
        };
        if (ms.length === 1) {
            const m = ms[0];
            if (route.station == null) {
                remCap[m] -= routeBusy;
            } else {
                const rm = postRem.get(route.station) || postRem.get(`recipe:${route.item}`);
                if (rm?.has(m)) rm.set(m, rm.get(m) - routeBusy);
            }
            nonHaulWork[m] += routeBusy;
            walkWork[m] += route.walking || 0;
            recordShare(m, 1);
            return [{ ...route, member: m }];
        }
        let allocs;
        if (route.station != null) {
            const rm = postRem.get(route.station) || postRem.get(`recipe:${route.item}`);
            if (rm) {
                const postCaps = new Float64Array(origLen);
                for (const m of ms) postCaps[m] = rm.get(m) || 0;
                allocs = distributeGreedy(ms, routeBusy, postCaps, false);
                for (const m of ms) rm.set(m, postCaps[m]);
            } else {
                allocs = distributeGreedy(ms, routeBusy, remCap, false);
            }
        } else {
            allocs = distributeGreedy(ms, routeBusy, remCap, false);
        }
        return allocs.map(([m, take]) => {
            const f = routeBusy > 0 ? take / routeBusy : 1 / allocs.length;
            nonHaulWork[m] += take;
            walkWork[m] += (route.walking || 0) * f;
            recordShare(m, f);
            return {
                ...route,
                member: m,
                jobs: (route.jobs || []).map(([st, t]) => [st, t * f]),
                visits: (route.visits || 0) * f,
                job_rate: (route.job_rate || 0) * f,
                walking: (route.walking || 0) * f,
                local_plots: (route.local_plots || 0) * f,
            };
        });
    });

    // 3. Hauling shares within remaining capacity
    const haulingStaffing = (plan.hauling_staffing || []).flatMap(([member, share]) => {
        if (member >= collapsedLen) return [[member + shift, share]];
        return distributeGreedy(groups[member], share, remCap, false).map(([m, take]) => {
            haulWork[m] += take;
            return [m, take];
        });
    });

    // 4. Crop assignments, movement_staffing, mobile_work, fixed_site_jobs
    const cropAssignments = (plan.crop_assignments || []).flatMap(([ability, level, member, busy]) => {
        if (member >= collapsedLen) return [[ability, level, member + shift, busy]];
        const ms = groups[member];
        if (ms.length === 1) {
            if (!hasRoutes) { remCap[ms[0]] -= busy; nonHaulWork[ms[0]] += busy; }
            return [[ability, level, ms[0], busy]];
        }
        const cm = cropRouteShare.get(member);
        if (hasRoutes && cm?.size) {
            return splitProportional(ms, busy, ms.map(m => cm.get(m) || 0)).map(([m, s]) => [ability, level, m, s]);
        }
        return distributeGreedy(ms, busy, remCap, false).map(([m, take]) => {
            if (!hasRoutes) nonHaulWork[m] += take;
            return [ability, level, m, take];
        });
    });

    const movementStaffing = (plan.movement_staffing || []).flatMap(([member, travel]) => {
        if (member >= collapsedLen) return [[member + shift, travel]];
        const ms = groups[member];
        if (ms.length === 1) return [[ms[0], travel]];
        const wTot = ms.reduce((s, m) => s + walkWork[m], 0);
        const weights = wTot > 1e-12 ? ms.map(m => walkWork[m]) : ms.map(m => origMembers[m].count || 0);
        return splitProportional(ms, travel, weights);
    });

    const mobileWork = (plan.mobile_work || []).flatMap(([item, facility, member, visitsPerHour, isCrop]) => {
        if (member >= collapsedLen) return [[item, facility, member + shift, visitsPerHour, isCrop]];
        const ms = groups[member];
        if (ms.length === 1) return [[item, facility, ms[0], visitsPerHour, isCrop]];
        const mm = mobileRouteShare.get(`${member}|${item}|${facility}`);
        const weights = mm?.size
            ? ms.map(m => mm.get(m) || 0)
            : ms.map(m => (nonHaulWork[m] > 1e-12 ? nonHaulWork[m] : origMembers[m].count || 0));
        return splitProportional(ms, visitsPerHour, weights).map(([m, v]) => [item, facility, m, v, isCrop]);
    });

    const fixedSiteJobs = (plan.fixed_site_jobs || []).map(job => (
        job.crew == null ? job : { ...job, crew: shiftMember(job.crew) }
    ));

    // 5. Shift assumed_aniimo by +(origLen - collapsedLen)
    const assumedAniimo = (plan.assumed_aniimo || []).map(([id, ability, level, count, family]) => (
        [shiftMember(id), ability, level, count, family]
    ));

    // 6. Expand roster_workload
    let rosterWorkload = plan.roster_workload;
    if (plan.roster_workload?.length) {
        rosterWorkload = new Array(origLen);
        for (let c = 0; c < collapsedLen; c++) {
            const ms = groups[c];
            const target = plan.roster_workload[c] ?? 0;
            if (ms.length === 1) {
                rosterWorkload[ms[0]] = target;
            } else {
                const assignedSum = ms.reduce((s, m) => s + nonHaulWork[m], 0);
                if (Math.abs(assignedSum - target) <= 1e-5 * Math.max(1, target)) {
                    for (const m of ms) rosterWorkload[m] = nonHaulWork[m];
                } else {
                    const caps = new Float64Array(origLen);
                    for (const m of ms) caps[m] = Math.max(0, (origMembers[m].count || 0) - haulWork[m]);
                    for (const m of ms) rosterWorkload[m] = 0;
                    for (const [m, take] of distributeGreedy(ms, target, caps, false)) {
                        rosterWorkload[m] = take;
                    }
                }
            }
        }
        rosterWorkload.push(...plan.roster_workload.slice(collapsedLen));
    }

    // 7. Expand schedule_sources[].hauling_seconds
    const scheduleSources = (plan.schedule_sources || []).map(src => {
        if (!src.hauling_seconds?.length) return src;
        const hs = new Array(origLen).fill(0);
        for (let c = 0; c < collapsedLen; c++) {
            const val = src.hauling_seconds[c] ?? 0;
            if (!val) continue;
            const ms = groups[c];
            if (ms.length === 1) { hs[ms[0]] = val; continue; }
            const hTot = ms.reduce((s, m) => s + haulWork[m], 0);
            const weights = hTot > 1e-12 ? ms.map(m => haulWork[m]) : ms.map(m => origMembers[m].count || 0);
            if (weights.some(w => w > 1e-12)) {
                for (const [m, share] of splitProportional(ms, val, weights, firstActive(c))) hs[m] = share;
            }
        }
        hs.push(...src.hauling_seconds.slice(collapsedLen));
        return { ...src, hauling_seconds: hs };
    });

    // 8. Expand roster_dispatch
    let rosterDispatch = plan.roster_dispatch;
    if (plan.roster_dispatch && Object.keys(plan.roster_dispatch).length) {
        rosterDispatch = {};
        for (const [key, entries] of Object.entries(plan.roster_dispatch)) {
            const expanded = [];
            for (const e of entries) {
                if (e.member >= collapsedLen) {
                    expanded.push({ ...e, member: e.member + shift });
                    continue;
                }
                const ms = groups[e.member];
                if (ms.length === 1) {
                    expanded.push({ ...e, member: ms[0] });
                    continue;
                }
                const origShares = ms.map(m => origDispatch[key]?.find(x => x.member === m)?.share ?? 0);
                const sumOrig = origShares.reduce((a, b) => a + b, 0);
                const weights = sumOrig > 1e-12 ? origShares : ms.map(m => origMembers[m].count || 0);
                for (const [m, s] of splitProportional(ms, e.share, weights)) {
                    expanded.push({ ...e, member: m, share: s });
                }
            }
            rosterDispatch[key] = expanded;
        }
    }

    // 9. Expand comparison_seed
    let comparisonSeed = plan.comparison_seed;
    if (plan.comparison_seed?.keys?.length && plan.comparison_seed.keys.length === plan.comparison_seed.values?.length) {
        const keys = [];
        const values = [];
        for (let i = 0; i < plan.comparison_seed.keys.length; i++) {
            const key = plan.comparison_seed.keys[i];
            const val = plan.comparison_seed.values[i];
            const match = /(:owned:|__byowned:)(\d+)/.exec(key);
            if (!match) {
                keys.push(key);
                values.push(val);
                continue;
            }
            const c = Number(match[2]);
            const ms = groups[c];
            if (!ms) {
                keys.push(key);
                values.push(val);
                continue;
            }
            const replaceId = (m) => key.replace(/(:owned:|__byowned:)(\d+)/g, (_, pfx) => `${pfx}${m}`);
            if (ms.length === 1) {
                keys.push(replaceId(ms[0]));
                values.push(val);
                continue;
            }
            if (Math.abs(val) <= 1e-12) {
                for (const m of ms) { keys.push(replaceId(m)); values.push(0); }
                continue;
            }
            if (/^(staff:|post:|units:|active:)/.test(key) && Math.abs(val - Math.round(val)) < 1e-6) {
                const caps = new Float64Array(origLen);
                for (const m of ms) caps[m] = origMembers[m].count || 0;
                const alloc = new Map(distributeGreedy(ms, Math.round(val), caps, true));
                for (const m of ms) { keys.push(replaceId(m)); values.push(alloc.get(m) || 0); }
            } else {
                const totCount = ms.reduce((s, m) => s + (origMembers[m].count || 0), 0);
                for (const m of ms) {
                    const w = totCount > 0 ? (origMembers[m].count || 0) / totCount : 1 / ms.length;
                    keys.push(replaceId(m));
                    values.push(val * w);
                }
            }
        }
        comparisonSeed = { ...plan.comparison_seed, keys, values };
    }

    return {
        ...plan,
        coin_items: residentSteps,
        staffing,
        roster_posts: rosterPosts,
        workplace_anchors: workplaceAnchors,
        roster_routes: rosterRoutes,
        hauling_staffing: haulingStaffing,
        crop_assignments: cropAssignments,
        movement_staffing: movementStaffing,
        mobile_work: mobileWork,
        fixed_site_jobs: fixedSiteJobs,
        ...(plan.assumed_aniimo !== undefined ? { assumed_aniimo: assumedAniimo } : {}),
        ...(plan.roster_workload !== undefined ? { roster_workload: rosterWorkload } : {}),
        ...(plan.schedule_sources !== undefined ? { schedule_sources: scheduleSources } : {}),
        ...(plan.roster_dispatch !== undefined ? { roster_dispatch: rosterDispatch } : {}),
        ...(plan.comparison_seed !== undefined ? { comparison_seed: comparisonSeed } : {}),
    };
}
