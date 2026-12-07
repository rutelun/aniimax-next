// Keep a bounded native model per WASM runtime. Only the planner's small, explicit
// LP dialect is patched; unknown syntax always takes the ordinary native parser.
const runtimes = new WeakMap();

function parseNumSlice(str, start, end) {
    while (start < end && str.charCodeAt(start) <= 32) start++;
    while (end > start && str.charCodeAt(end - 1) <= 32) end--;
    if (start >= end) return NaN;
    let p = start;
    const c0 = str.charCodeAt(p);
    if (c0 === 43 || c0 === 45) p++;
    let hasDigits = false;
    while (p < end) {
        const c = str.charCodeAt(p);
        if (c >= 48 && c <= 57) { hasDigits = true; p++; }
        else break;
    }
    if (p < end && str.charCodeAt(p) === 46) {
        p++;
        while (p < end) {
            const c = str.charCodeAt(p);
            if (c >= 48 && c <= 57) { hasDigits = true; p++; }
            else break;
        }
    }
    if (!hasDigits) return NaN;
    if (p < end && (str.charCodeAt(p) === 101 || str.charCodeAt(p) === 69)) {
        p++;
        if (p < end && (str.charCodeAt(p) === 43 || str.charCodeAt(p) === 45)) p++;
        let expDigits = false;
        while (p < end && str.charCodeAt(p) >= 48 && str.charCodeAt(p) <= 57) { expDigits = true; p++; }
        if (!expDigits) return NaN;
    }
    if (p !== end) return NaN;
    const v = Number(str.slice(start, end));
    return Number.isFinite(v) ? v : NaN;
}

function parseVarToken(str, start, end, variables) {
    while (start < end && str.charCodeAt(start) <= 32) start++;
    while (end > start && str.charCodeAt(end - 1) <= 32) end--;
    if (end - start < 2 || str.charCodeAt(start) !== 120) return -1;
    let v = 0;
    for (let p = start + 1; p < end; p++) {
        const d = str.charCodeAt(p) - 48;
        if (d < 0 || d > 9) return -1;
        v = v * 10 + d;
    }
    return v < variables ? v : -1;
}

export function parseLinearLp(lp, variables, includeOrder = true, includeKeys = true) {
    if (typeof lp !== 'string' || !Number.isInteger(variables) || variables < 1) return null;
    if (!lp.startsWith('Maximize\n')) return null;
    const stIdx = lp.indexOf('\nSubject To\n', 9);
    if (stIdx < 0) return null;
    const objColon = lp.indexOf(':', 9);
    if (objColon < 0 || objColon >= stIdx || lp.slice(9, objColon).trim() !== 'obj') return null;

    const stBodyStart = stIdx + 12;
    let stBodyEnd, boundsStart;
    if (lp.startsWith('Bounds\n', stBodyStart)) {
        stBodyEnd = stBodyStart;
        boundsStart = stBodyStart + 7;
    } else {
        const boundsHdr = lp.indexOf('\nBounds\n', stBodyStart);
        if (boundsHdr < 0) return null;
        stBodyEnd = boundsHdr;
        boundsStart = boundsHdr + 8;
    }

    let endPos = lp.length;
    while (endPos > 0 && lp.charCodeAt(endPos - 1) <= 32) endPos--;
    const endIdx = lp.lastIndexOf('\nEnd', endPos);
    if (endIdx < boundsStart - 1 || endIdx + 4 !== endPos) return null;

    const genHdr = lp.indexOf('\nGeneral\n', boundsStart);
    const hasGeneral = genHdr >= 0 && genHdr < endIdx;
    const boundsEnd = hasGeneral ? genHdr : endIdx;
    const genStart = hasGeneral ? genHdr + 9 : -1;

    const seen = includeOrder ? new Uint8Array(variables) : null;
    const order = includeOrder ? [] : undefined;
    const recordOrder = (v) => {
        if (seen && !seen[v]) { seen[v] = 1; order.push(v); }
    };

    const parseTerms = (start, end) => {
        while (start < end && lp.charCodeAt(start) <= 32) start++;
        while (end > start && lp.charCodeAt(end - 1) <= 32) end--;
        if (start >= end || (end - start === 1 && lp.charCodeAt(start) === 48)) return [];
        const out = [];
        let byVar = null;
        let p = start;
        while (p < end) {
            while (p < end && lp.charCodeAt(p) <= 32) p++;
            if (p >= end) break;
            let sign = 1;
            const c0 = lp.charCodeAt(p);
            if (c0 === 43) p++;
            else if (c0 === 45) { sign = -1; p++; }
            while (p < end && lp.charCodeAt(p) <= 32) p++;
            const numStart = p;
            let hasDigits = false;
            while (p < end) {
                const c = lp.charCodeAt(p);
                if (c >= 48 && c <= 57) { hasDigits = true; p++; }
                else break;
            }
            if (p < end && lp.charCodeAt(p) === 46) {
                p++;
                while (p < end) {
                    const c = lp.charCodeAt(p);
                    if (c >= 48 && c <= 57) { hasDigits = true; p++; }
                    else break;
                }
            }
            if (p > numStart && !hasDigits) return null;
            if (hasDigits && p < end && (lp.charCodeAt(p) === 101 || lp.charCodeAt(p) === 69)) {
                p++;
                if (p < end && (lp.charCodeAt(p) === 43 || lp.charCodeAt(p) === 45)) p++;
                let expDigits = false;
                while (p < end && lp.charCodeAt(p) >= 48 && lp.charCodeAt(p) <= 57) { expDigits = true; p++; }
                if (!expDigits) return null;
            }
            const value = hasDigits ? sign * Number(lp.slice(numStart, p)) : sign;
            if (!Number.isFinite(value)) return null;
            while (p < end && lp.charCodeAt(p) <= 32) p++;
            if (p >= end || lp.charCodeAt(p) !== 120) return null;
            p++;
            if (p >= end || lp.charCodeAt(p) < 48 || lp.charCodeAt(p) > 57) return null;
            let v = 0;
            while (p < end) {
                const d = lp.charCodeAt(p) - 48;
                if (d < 0 || d > 9) break;
                v = v * 10 + d;
                p++;
            }
            if (v >= variables) return null;
            recordOrder(v);
            if (byVar) {
                const slot = byVar.get(v);
                if (slot != null) out[slot][1] += value;
                else { byVar.set(v, out.length); out.push([v, value]); }
            } else {
                let found = -1;
                for (let i = 0; i < out.length; i++) {
                    if (out[i][0] === v) { found = i; break; }
                }
                if (found >= 0) out[found][1] += value;
                else {
                    if (out.length === 16) {
                        byVar = new Map();
                        for (let i = 0; i < out.length; i++) byVar.set(out[i][0], i);
                        byVar.set(v, out.length);
                    }
                    out.push([v, value]);
                }
            }
        }
        return out;
    };

    const objective = parseTerms(objColon + 1, stIdx);
    if (!objective) return null;
    const costs = Array(variables).fill(0), bounds = Array.from({length:variables}, () => [0, Infinity]);
    for (let i = 0; i < objective.length; i++) costs[objective[i][0]] = objective[i][1];

    const rows = [];
    for (let pos = stBodyStart; pos < stBodyEnd;) {
        let nl = lp.indexOf('\n', pos);
        if (nl < 0 || nl > stBodyEnd) nl = stBodyEnd;
        let s = pos, e = nl;
        pos = nl + 1;
        while (s < e && lp.charCodeAt(s) <= 32) s++;
        while (e > s && lp.charCodeAt(e - 1) <= 32) e--;
        if (s >= e) continue;
        const colon = lp.indexOf(':', s);
        if (colon < 0 || colon >= e) return null;
        const eq = lp.indexOf('=', colon + 1);
        if (eq < 0 || eq >= e) return null;
        const prevCh = lp.charCodeAt(eq - 1);
        const isLe = prevCh === 60, isGe = prevCh === 62;
        const opIdx = (isLe || isGe) ? eq - 1 : eq;
        const rhs = parseNumSlice(lp, eq + 1, e);
        if (!Number.isFinite(rhs)) return null;
        const coefficients = parseTerms(colon + 1, opIdx);
        if (!coefficients) return null;
        const name = lp.slice(s, colon).trim();
        rows.push(includeKeys
            ? { name, key: lp.slice(colon + 1, opIdx).trim().replace(/\s+/g, ' '), coefficients, lo: isLe ? -Infinity : rhs, hi: isGe ? Infinity : rhs }
            : { name, coefficients, lo: isLe ? -Infinity : rhs, hi: isGe ? Infinity : rhs });
    }

    for (let pos = boundsStart; pos < boundsEnd;) {
        let nl = lp.indexOf('\n', pos);
        if (nl < 0 || nl > boundsEnd) nl = boundsEnd;
        let s = pos, e = nl;
        pos = nl + 1;
        while (s < e && lp.charCodeAt(s) <= 32) s++;
        while (e > s && lp.charCodeAt(e - 1) <= 32) e--;
        if (s >= e) continue;
        const le1 = lp.indexOf('<=', s);
        if (le1 >= 0 && le1 < e) {
            const le2 = lp.indexOf('<=', le1 + 2);
            if (le2 < 0 || le2 >= e) return null;
            const lo = parseNumSlice(lp, s, le1), hi = parseNumSlice(lp, le2 + 2, e);
            const v = parseVarToken(lp, le1 + 2, le2, variables);
            if (v < 0 || !Number.isFinite(lo) || !Number.isFinite(hi)) return null;
            recordOrder(v);
            bounds[v] = [lo, hi];
        } else {
            const ge = lp.indexOf('>=', s);
            if (ge < 0 || ge >= e) return null;
            const v = parseVarToken(lp, s, ge, variables);
            const lo = parseNumSlice(lp, ge + 2, e);
            if (v < 0 || !Number.isFinite(lo)) return null;
            recordOrder(v);
            bounds[v] = [lo, Infinity];
        }
    }

    const integers = Array(variables).fill(0);
    if (hasGeneral) {
        for (let pos = genStart; pos < endIdx;) {
            let nl = lp.indexOf('\n', pos);
            if (nl < 0 || nl > endIdx) nl = endIdx;
            let s = pos, e = nl;
            pos = nl + 1;
            while (s < e) {
                while (s < e && lp.charCodeAt(s) <= 32) s++;
                if (s >= e) break;
                let tokEnd = s;
                while (tokEnd < e && lp.charCodeAt(tokEnd) > 32) tokEnd++;
                const v = parseVarToken(lp, s, tokEnd, variables);
                if (v < 0) return null;
                recordOrder(v);
                integers[v] = 1;
                s = tokEnd;
            }
        }
    }
    return {costs,bounds,integers,rows,order};
}

export function discardReusableModel(highs) {
    const state = runtimes.get(highs);
    if (state?.model) { state.model.dispose(); state.model = null; }
}

export const reuseStatistics = highs => ({...(runtimes.get(highs)?.stats || {})});

// Polish a catalogue shift on its original rows. A freshly parsed native
// matrix has those rows in file order, followed by any temporary cover rows.
export function refitNativeShift(highs, problem, integers, fixed, trailingRows) {
    const state = runtimes.get(highs);
    if (!state?.model || state.parsed || state.names.length !== problem.variables) return null;
    if (!trailingRows.length && state.lp !== problem.lp) return null;
    const boundary = problem.lp.indexOf('\nBounds\n');
    if (boundary < 0) return null;
    const prefix = problem.lp.slice(0, boundary);
    const tail = problem.lp.slice(boundary);
    if (trailingRows.length && state.lp !== prefix + '\n' + trailingRows.join('\n') + tail) return null;

    // Adding integer equalities before Bounds can change first-seen column
    // order. Keep the original LP's tie-breaking in that case.
    const seen = new Set();
    function sameColumn(name) {
        if (seen.has(name)) return true;
        if (state.names[seen.size] !== name) return false;
        seen.add(name);
        return true;
    }
    for (const match of prefix.matchAll(/\bx\d+\b/g)) if (!sameColumn(match[0])) return null;
    for (const v of integers) if (!sameColumn('x' + v)) return null;
    if (seen.size < state.names.length) {
        for (const match of tail.matchAll(/\bx\d+\b/g)) if (!sameColumn(match[0])) return null;
    }
    const model = highs.createModel();
    try {
        const lp = state.model.getLp();
        lp.integrality.fill(0);
        model.passModel(lp);
        if (trailingRows.length) model.deleteRows({kind:'range',from:lp.numRows-trailingRows.length,to:lp.numRows-1});
        model.addRows({lower:fixed,upper:fixed,matrix:{format:'csr',numRows:integers.length,numCols:lp.numCols,
            starts:integers.map((_,i)=>i).concat(integers.length),indices:integers.map(v=>state.index.get(v)),values:integers.map(()=>1)}});
        model.options.set({primal_feasibility_tolerance:1e-10,dual_feasibility_tolerance:1e-10});
        model.run();
        if (model.getModelStatus() !== highs.constants.modelStatus.optimal) return null;
        const native = model.getSolution().colValue;
        return {score:model.getObjectiveValue(),values:Array.from({length:problem.variables},(_,v)=>native[state.index.get(v)])};
    } finally {
        model.dispose();
    }
}

export function acquireModel(highs, problem, reuse = true) {
    let state = runtimes.get(highs);
    if (!state) { state = {stats:{created:0,reused:0,addedRows:0,removedRows:0}}; runtimes.set(highs,state); }
    const sameKeys = !problem.variable_keys && !state.keys || problem.variable_keys?.length === state.keys?.length
        && problem.variable_keys?.every((key,i) => key === state.keys[i]);
    const compatible = reuse && state.model && sameKeys && state.names.length === problem.variables;
    if (compatible && state.lp === problem.lp) {
        state.stats.reused++;
        return {model:state.model,names:state.names,persistent:true};
    }
    // The native parser already read the initial LP. Only construct a second
    // matrix in JS when a subsequent solve can actually patch this model.
    // The reader assigns column numbers on first sight. A different objective
    // can change MIP branching. Detect that mismatch before parsing every row.
    let orderMatches=true;
    if(compatible && problem.lp.includes('\nGeneral\n')){
        const seen=new Set();
        for(const match of problem.lp.matchAll(/\bx\d+\b/g)){
            const name=match[0];
            if(seen.has(name))continue;
            if(name!==state.names[seen.size]){orderMatches=false;break;}
            seen.add(name);
            if(seen.size===state.names.length)break;
        }
        orderMatches &&= seen.size===state.names.length;
    }
    const parsed = compatible && orderMatches ? parseLinearLp(problem.lp,problem.variables,false) : null;
    if (parsed && !state.parsed) {
        const original = parseLinearLp(state.lp,problem.variables,false);
        if (original) {
            const byName = new Map(original.rows.map(row=>[row.name,row]));
            const rows = Array.from({length:state.model.getDimensions().numRows},(_,i)=>byName.get(state.model.getRowName(i)));
            if (rows.length === original.rows.length && byName.size === rows.length && rows.every(Boolean)) {
                state.parsed = {...original,rows};
            }
        }
    }
    if (!parsed || !state.parsed) {
        discardReusableModel(highs);
        const model = highs.createModel({format:'lp',data:problem.lp});
        state.stats.created++;
        const names = Array.from({length:model.getDimensions().numCols},(_,i) => model.getColName(i));
        const index = new Map(names.map((name,i) => [Number(name.slice(1)),i]));
        // Native LP readers may omit unused columns. Rebuild rather than guessing their order.
        const persistent = reuse && names.length === problem.variables
            && names.every(name => /^x\d+$/.test(name)) && index.size === problem.variables;
        if (persistent) Object.assign(state,{model,names,index,lp:problem.lp,parsed:null,keys:problem.variable_keys?.slice()});
        return {model,names,persistent};
    }
    const {model,index} = state, old = state.parsed;
    try {
        const columns = {cost:[],bounds:[],integers:[]};
        for (let i=0;i<problem.variables;i++) {
            if (old.costs[i] !== parsed.costs[i]) columns.cost.push(i);
            if (old.bounds[i][0] !== parsed.bounds[i][0] || old.bounds[i][1] !== parsed.bounds[i][1]) columns.bounds.push(i);
            if (old.integers[i] !== parsed.integers[i]) columns.integers.push(i);
        }
        const update = (indices, method, arrays) => {
            if (!indices.length) return;
            indices.sort((a,b) => index.get(a)-index.get(b));
            model[method]({kind:'set',indices:indices.map(i=>index.get(i))},...arrays.map(values=>indices.map(values)));
        };
        update(columns.cost,'changeColsCost',[i=>parsed.costs[i]]);
        update(columns.bounds,'changeColsBounds',[i=>parsed.bounds[i][0],i=>parsed.bounds[i][1]]);
        update(columns.integers,'changeColsIntegrality',[i=>parsed.integers[i]]);
        // Match rows by their complete left-hand side, not c0/c1 names: adding a floor
        // can renumber every later constraint. Duplicate rows keep independent bounds.
        const groups = new Map();
        old.rows.forEach((row,i) => { if (!groups.has(row.key)) groups.set(row.key,[]); groups.get(row.key).push(i); });
        const matches = parsed.rows.map(row => groups.get(row.key)?.shift() ?? -1);
        const retained = new Set(matches.filter(i=>i>=0)), removed = old.rows.flatMap((_,i)=>retained.has(i)?[]:[i]);
        if (removed.length) model.deleteRows({kind:'set',indices:removed});
        const nativeRows = [], positions = new Map();
        old.rows.forEach((row,i) => { if (retained.has(i)) { positions.set(i,nativeRows.length); nativeRows.push(row); } });
        const changed = [], additions = [];
        parsed.rows.forEach((row,i) => {
            const before = matches[i];
            if (before < 0) { additions.push(row); return; }
            const native = positions.get(before);
            if (old.rows[before].lo !== row.lo || old.rows[before].hi !== row.hi) changed.push([native,row]);
            nativeRows[native] = row;
        });
        changed.sort((a,b)=>a[0]-b[0]);
        if (changed.length) model.changeRowsBounds({kind:'set',indices:changed.map(([i])=>i)},changed.map(([,r])=>r.lo),changed.map(([,r])=>r.hi));
        if (additions.length) {
            const starts = [0], indices = [], values = [];
            for (const row of additions) {
                for (const [variable,value] of row.coefficients) { indices.push(index.get(variable)); values.push(value); }
                starts.push(indices.length);
            }
            model.addRows({lower:additions.map(r=>r.lo),upper:additions.map(r=>r.hi),
                matrix:{format:'csr',numRows:additions.length,numCols:problem.variables,starts,indices,values}});
            nativeRows.push(...additions);
        }
        state.parsed = {...parsed,rows:nativeRows};
        state.lp = problem.lp;
        state.stats.reused++; state.stats.addedRows+=additions.length; state.stats.removedRows+=removed.length;
        return {model,names:state.names,persistent:true};
    } catch (error) {
        discardReusableModel(highs);
        throw error;
    }
}
