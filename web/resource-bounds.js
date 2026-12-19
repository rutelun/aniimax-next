// Bound integer assignments against a feasible score for this exact objective.
// The LP may split buildings. Its optimal dual prices bound the loss from
// moving a variable away from a bound, even after other decisions are reoptimized.
import {parseLinearLp} from './highs-reuse.js';
import {requiredSiteRows} from './priority-ceilings.js';

export function resourceBounds(highs, problem, witness) {
    const values=witness?.values;
    if(!problem.recipe_options?.length || problem.variable_keys?.length!==problem.variables
        || values?.length!==problem.variables || !values.every(Number.isFinite))return null;
    const parsed=parseLinearLp(problem.lp,problem.variables,false,false);
    if(!parsed || !parsed.integers.some(Boolean))return null;
    const score=parsed.costs.reduce((sum,c,v)=>sum+c*values[v],0);
    if(!Number.isFinite(score))return null;
    // Callers supply a feasible result from the same model (or a restriction
    // of it). Reject a misaligned witness before using its score as a floor.
    const eps=1e-7;
    for(let v=0;v<values.length;v++){
        const [lo,hi]=parsed.bounds[v],x=values[v];
        if(x<lo-eps || x>hi+eps || parsed.integers[v] && Math.abs(x-Math.round(x))>eps)return null;
    }
    for(const row of parsed.rows){
        const lhs=row.coefficients.reduce((sum,[v,c])=>sum+c*values[v],0);
        if(lhs<row.lo-eps || lhs>row.hi+eps)return null;
    }
    const rows=requiredSiteRows(problem,parsed);
    const required=rows.length;
    const withRows=lp=>rows.length?lp.replace('\nBounds\n','\n'+rows.join('\n')+'\nBounds\n'):lp;
    const model=highs.createModel({format:'lp',data:withRows(problem.lp.replace(/\nGeneral\n[\s\S]*?\nEnd/,'\nEnd'))});
    try{
        model.options.set({primal_feasibility_tolerance:1e-9,dual_feasibility_tolerance:1e-9});
        model.run();
        if(model.getModelStatus()!==highs.constants.modelStatus.optimal)return null;
        const upper=model.getObjectiveValue();
        const margin=1e-7*Math.max(1,Math.abs(score),Math.abs(upper));
        if(!Number.isFinite(upper) || upper<score-margin)return null;
        const gap=Math.max(0,upper-score)+margin;
        const solution=model.getSolution();
        for(let i=0;i<solution.colValue.length;i++){
            const v=Number(model.getColName(i).slice(1));
            if(!parsed.integers[v])continue;
            const [lo,hi]=parsed.bounds[v],x=solution.colValue[i],price=solution.colDual[i];
            if(lo===hi || !Number.isFinite(price))continue;
            if(price < -eps && Math.abs(x-lo)<eps){
                const cap=Math.floor(lo+gap/-price+eps);
                if(cap<hi && values[v]<=cap+eps)rows.push(' priced_upper_'+v+': x'+v+' <= '+cap);
            }else if(price > eps && Math.abs(x-hi)<eps){
                const minimum=Math.ceil(hi-gap/price-eps);
                if(minimum>lo && values[v]>=minimum-eps)rows.push(' priced_lower_'+v+': x'+v+' >= '+minimum);
            }
        }
        return {upper,score,pricedColumns:rows.length-required,problem:rows.length?{...problem,lp:withRows(problem.lp)}:problem};
    }finally{model.dispose();}
}

// Exact reduced-cost variable fixing (RCF) from a proven scalar objective floor.
// Tightens integer and continuous bounds directly in the LP Bounds section without
// requiring an aligned witness vector. Any solution strictly beating `floorScore`
// is mathematically preserved; if `upper <= floorScore`, returns `{ provenBelow: true }`.
export function resourceBoundsFromFloor(highs, problem, floorScore) {
    if (!highs?.createModel || !problem?.lp || !Number.isFinite(floorScore) || !(floorScore > 0)) return null;
    const genIdx = problem.lp.indexOf('\nGeneral\n');
    const bndIdx = problem.lp.indexOf('\nBounds\n');
    if (genIdx < 0 || bndIdx < 0 || bndIdx > genIdx) return null;
    const pureLp = problem.lp.slice(0, genIdx) + '\nEnd\n';
    const model = highs.createModel({ format: 'lp', data: pureLp });
    try {
        const statuses = highs.constants.modelStatus;
        model.options.set({ primal_feasibility_tolerance: 1e-8, dual_feasibility_tolerance: 1e-8, simplex_strategy: 1 });
        const lpData = model.getLp();
        const numCols = lpData.numCols;
        const colIdxByVar = new Map();
        const varByColIdx = new Int32Array(numCols);
        for (let i = 0; i < numCols; i++) {
            const v = Number(model.getColName(i).slice(1));
            varByColIdx[i] = v;
            colIdxByVar.set(v, i);
        }
        const intVars = new Set(Array.from(problem.lp.slice(genIdx).matchAll(/\bx(\d+)\b/g), m => Number(m[1])));
        const curLo = lpData.colLower.slice();
        const curHi = lpData.colUpper.slice();
        const tieMargin = problem.production_only
            ? 1e-6 * Math.max(1, Math.abs(floorScore))
            : Math.max(0.02, 2e-4 * Math.abs(floorScore));
        const safeFloor = floorScore - tieMargin;
        let upper = Infinity;
        let totalPriced = 0;
        let intPriced = 0;
        for (let round = 0; round < 2; round++) {
            model.run();
            const st = model.getModelStatus();
            if (st === statuses.infeasible) return { provenBelow: true, upper: -Infinity, pricedColumns: totalPriced };
            if (st !== statuses.optimal) return null;
            upper = model.getObjectiveValue();
            if (!Number.isFinite(upper)) return null;
            if (upper <= safeFloor - 1e-7) return { provenBelow: true, upper, pricedColumns: totalPriced };
            const gap = Math.max(0, upper - safeFloor) + 1e-6 * Math.max(1, Math.abs(upper));
            const sol = model.getSolution();
            const colVal = sol?.colValue, colDual = sol?.colDual;
            if (!colVal || !colDual) break;
            const chgIdx = [], chgLo = [], chgHi = [];
            let roundInts = 0;
            for (let i = 0; i < numCols; i++) {
                const lo = curLo[i], hi = curHi[i];
                if (hi <= lo + 1e-9) continue;
                const val = colVal[i], rc = colDual[i];
                const isInt = intVars.has(varByColIdx[i]);
                if (isInt) {
                    if (val <= lo + 1e-7 && rc < -1e-7) {
                        const newHi = Math.max(lo, Math.floor(lo + (gap + 1e-6) / (-rc)));
                        if (newHi < hi) {
                            curHi[i] = newHi;
                            chgIdx.push(i); chgLo.push(lo); chgHi.push(newHi);
                            roundInts++;
                        }
                    } else if (Number.isFinite(hi) && val >= hi - 1e-7 && rc > 1e-7) {
                        const newLo = Math.min(hi, Math.ceil(hi - (gap + 1e-6) / rc));
                        if (newLo > lo) {
                            curLo[i] = newLo;
                            chgIdx.push(i); chgLo.push(newLo); chgHi.push(hi);
                            roundInts++;
                        }
                    }
                } else if (val <= lo + 1e-7 && rc < -1e-7) {
                    const newHi = Math.max(lo, lo + (gap + 1e-5) / (-rc));
                    if (newHi < hi * 0.99) {
                        curHi[i] = newHi;
                        chgIdx.push(i); chgLo.push(lo); chgHi.push(newHi);
                    }
                }
            }
            if (!chgIdx.length) break;
            totalPriced += chgIdx.length;
            intPriced += roundInts;
            model.changeColsBounds({ kind: 'set', indices: chgIdx }, chgLo, chgHi);
            if (roundInts < Math.max(8, intVars.size * 0.05)) break;
        }
        if (intPriced === 0 && totalPriced < 20) return { provenBelow: false, upper, pricedColumns: 0, problem };
        const bndLines = problem.lp.slice(bndIdx + 8, genIdx).split('\n').map(line => {
            const m = line.match(/\bx(\d+)\b/);
            if (!m) return line;
            const v = Number(m[1]);
            const ci = colIdxByVar.get(v);
            if (ci == null) return line;
            const lo = curLo[ci], hi = curHi[ci];
            if (lo === lpData.colLower[ci] && hi === lpData.colUpper[ci]) return line;
            return Number.isFinite(hi) ? ` ${lo} <= x${v} <= ${hi}` : ` x${v} >= ${lo}`;
        });
        const newLp = problem.lp.slice(0, bndIdx + 8) + bndLines.join('\n') + problem.lp.slice(genIdx);
        return { provenBelow: false, upper, pricedColumns: totalPriced, intPriced, problem: { ...problem, lp: newLp } };
    } finally {
        model.dispose();
    }
}
