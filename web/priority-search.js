export const CURRENCY_RELATIVE_GAP = 0.001;
export const CURRENCY_GAP_FACTOR = 1 + CURRENCY_RELATIVE_GAP;

// Intermediate lexicographic stages need the largest production value, not a preferred
// staffing/layout among equal producers. Those preferences are optimized by the final model.
// Mixing tiny staffing penalties into every stage makes branch-and-bound prove irrelevant
// distinctions repeatedly, and can even trade a little of an earlier production priority away.
export function productionObjective(problem,{prune=false}={}) {
    if (!problem.primary_objective?.length) return problem;
    let lp = problem.lp;
    if (lp) {
        const objective = problem.primary_objective.map(([v,c])=>`${c<0?'-':'+'} ${Math.abs(c)} x${v}`).join(' ');
        lp = lp.replace(/Maximize\n[\s\S]*?\nSubject To\n/,
            `Maximize\n obj: ${objective}\nSubject To\n`);
        if (prune && problem.production_zero?.length) {
            const zero = new Set(problem.production_zero);
            lp = lp.replace(/^ (?:0 <= x(\d+) <= [^\n]+|x(\d+) >= 0)$/gm,
                (line,a,b)=>zero.has(Number(a??b)) ? ` 0 <= x${a??b} <= 0` : line);
        }
    }
    let csrLp = problem.csrLp;
    let csr = problem.csr;
    if (csrLp) {
        const colCost = new Float64Array(csrLp.numCols);
        for (const [v, c] of problem.primary_objective) colCost[v] = (colCost[v] || 0) + c;
        let colUpper = csrLp.colUpper;
        if (prune && problem.production_zero?.length) {
            colUpper = new Float64Array(colUpper);
            for (const v of problem.production_zero) {
                if (csrLp.colLower[v] === 0) colUpper[v] = 0;
            }
        }
        csrLp = { ...csrLp, colCost, colUpper };
        if (csr) csr = { ...csr, colCost, colUpper };
    }
    return {...problem,production_only:true,tiebreak:[],lp,...(csrLp ? {csrLp, csr} : {})};
}

export function productionCertificate(problem,result) {
    const upper=result?.proven ? result.objective : result?.upper;
    if (!problem.production_only || !Number.isFinite(upper) || upper < result.objective-1e-9
        || problem.variable_keys?.length !== problem.variables) return null;
    return {upper:upper+1e-6+Math.abs(upper)*1e-9,
        terms:problem.primary_objective.map(([v,c])=>[problem.variable_keys[v],c])};
}

// An integer search's certified dual bound remains valid when later priorities add constraints.
// Carrying it into their relaxations prevents repeatedly branching to rediscover that bound.
// Certificates belong to this input/run only; they are never carried across upgrades.
export function withProductionBounds(problem,certificates) {
    if (!certificates.length || problem.variable_keys?.length !== problem.variables) return problem;
    const variables=new Map(problem.variable_keys.map((key,i)=>[key,i]));
    const rows=certificates.flatMap((bound,i)=>{
        if (!bound.terms.every(([key])=>variables.has(key))) return [];
        const terms=bound.terms.map(([key,c])=>`${c<0?'-':'+'} ${Math.abs(c)} x${variables.get(key)}`).join(' ');
        return [` priority_upper_${i}: ${terms} ${bound.lower==null?'<=':'>='} ${bound.lower??bound.upper}`];
    });
    return rows.length ? {...problem,lp:problem.lp.replace('\nBounds\n',`\n${rows.join('\n')}\nBounds\n`)} : problem;
}
