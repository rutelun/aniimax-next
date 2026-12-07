import { workerTravelSeconds } from './worker-travel.js';
import { dispatchLocations, TASK_SWITCHING } from './task-switching.js';
import { prepareRecurringCropWork, firstGrowerCopy, MAX_GROWER_OUTSIDE, REGROWTH_TARGET_SECONDS, REGROWTH_P95_TARGET_SECONDS } from './recurring-crops.js';

const EPS=1e-8;
export const CROP_PEAK_TARGET_SECONDS=100;
export const criticalCropJob = name => ['Reaping','Logging','Collecting','Reclaiming','Sowing'].includes(name);

function haulingSources(layout) {
    const stores=layout.storages||[];
    const sources=[];
    for(const piece of layout.pieces){
        for(const site of piece.members){
            const point=[site.x+site.w/2,site.y+site.h/2];
            // site.weight is actual hauling trips/hour (including plot harvest pickups
            // and buffered/byproduct trips); fall back to jobs/batchWeight in synthetic tests.
            const rate=site.weight>0
                ? site.weight/3600
                : (site.jobs?.reduce((sum,j)=>sum+Math.max(0,j.rate||0),0) || (site.batchWeight??0)/3600);
            if(!(rate>0))continue;
            const distances=stores.map(s=>workerTravelSeconds(Math.hypot(point[0]-s.x-s.w/2,point[1]-s.y-s.h/2)));
            let nearest=0,nearestIdx=0;
            if(distances.length){
                nearest=distances[0];
                for(let k=1;k<distances.length;k++)if(distances[k]<nearest){nearest=distances[k];nearestIdx=k;}
            }
            sources.push({point,rate,distances,nearest,nearestIdx});
        }
    }
    const storeWeights=stores.map(()=>0);
    for(const source of sources)if(stores.length)storeWeights[source.nearestIdx]+=source.rate;
    const totalStoreW=storeWeights.reduce((a,b)=>a+b,0);
    let courierSeconds=0,courierWeight=0;
    for(const source of sources){
        if(!source.distances.length)continue;
        const approach=totalStoreW>0
            ? source.distances.reduce((sum,d,idx)=>sum+d*storeWeights[idx],0)/totalStoreW
            : source.distances.reduce((a,b)=>a+b,0)/source.distances.length;
        courierSeconds+=source.rate*(source.nearest+approach);
        courierWeight+=source.rate;
    }
    courierSeconds=courierWeight?courierSeconds/courierWeight:0;
    const storageOrigins=stores.map((s,idx)=>({
        point:[s.x+s.w/2,s.y+s.h/2],
        weight:totalStoreW>0?storeWeights[idx]:1,
    }));
    return {stores,sources,courierSeconds,storageOrigins};
}

function growerCourierSeconds(sources,workOrigins,fallbackSeconds) {
    if(!sources.length||!workOrigins.length)return fallbackSeconds;
    const originTotal=workOrigins.reduce((s,o)=>s+(o.weight||0),0);
    if(!(originTotal>EPS))return fallbackSeconds;
    let totalTrip=0,totalRate=0;
    for(const source of sources){
        if(!source.distances.length)continue;
        let approach=0;
        for(const origin of workOrigins){
            approach+=origin.weight*workerTravelSeconds(Math.hypot(source.point[0]-origin.point[0],source.point[1]-origin.point[1]));
        }
        totalTrip+=source.rate*(approach/originTotal+source.nearest);
        totalRate+=source.rate;
    }
    return totalRate>EPS?totalTrip/totalRate:fallbackSeconds;
}

// Free-worker dispatch equilibrium for hauling contention: any mobile worker
// with Hauling >= 1 (including crop growers) competes for incoming deliveries
// (from workshops, mines, wells and harvested plots) whenever free or when
// another courier is busy on a delivery.
function solveHaulingEquilibrium(totalHauling,workers,externalFree=0) {
    if(!(totalHauling>EPS))return workers.map(()=>0);
    const active=workers.map((w,i)=>({...w,i,haul:0})).filter(w=>w.freeNonHaul>EPS);
    if(!active.length&&!(externalFree>EPS))return workers.map(()=>0);
    let extHaul=0;
    for(let iter=0;iter<16;iter++){
        const extFree=Math.max(0,externalFree-extHaul);
        let sumFree=extFree;
        for(const w of active)sumFree+=Math.max(0,w.freeNonHaul-w.haul);
        if(!(sumFree>EPS))break;
        const nextExt=Math.min(externalFree,totalHauling*(extFree/sumFree));
        let maxDiff=Math.abs(nextExt-extHaul);
        extHaul=nextExt;
        for(const w of active){
            const f=Math.max(0,w.freeNonHaul-w.haul);
            const target=Math.min(w.freeNonHaul,totalHauling*(f/sumFree)*w.scale);
            const next=0.5*w.haul+0.5*target;
            maxDiff=Math.max(maxDiff,Math.abs(next-w.haul));
            w.haul=next;
        }
        if(maxDiff<1e-6)break;
    }
    const out=workers.map(()=>0);
    for(const w of active)out[w.i]=w.haul;
    return out;
}

export function cropPeakInput({layout,recipes,members,busy,permanent=[],routes=[],limit=Infinity,delivery=[]}) {
    const locations=dispatchLocations(layout),byRecipe=new Map(recipes.map(r=>[`${r.facility}|${r.name}`,r]));
    const outside=members.map(()=>({busy:0,seconds:0,origins:[],workshop:0,plotWork:0,criticalWork:0}));
    const critical=members.map(()=>0),reference=new Map(),assigned=new Map();
    for(const r of routes){
        if(!(r.job_rate>0)||!outside[r.member])continue;
        const recipe=byRecipe.get(`${r.facility}|${r.item}`);
        const work=(r.jobs||[]).reduce((sum,[,n])=>sum+n,0)+(r.walking||0);
        const urgent=(r.jobs||[]).some(([name])=>criticalCropJob(name));
        if(r.facility==='Farmland'||r.facility==='Woodland')outside[r.member].plotWork+=work;
        if(urgent){critical[r.member]+=work;outside[r.member].criticalWork+=work;}
        else {outside[r.member].busy+=work;outside[r.member].seconds+=work*work/(r.visits||r.job_rate);}
        for(const [name,load] of r.jobs||[]){
            const job=recipe?.jobs?.find(j=>j[0]===name);
            if(!job||!criticalCropJob(name))continue;
            const [,ability,level]=job,skill=members[r.member].abilities?.[ability]||0;
            const speed=1+.25*(level-1)+.5*(skill-level);
            const canonical=recipe.job_workloads?.find(([job])=>job===name)?.[1];
            reference.set(`${r.facility}|${r.item}|${name}`,canonical ?? load/(r.job_rate/r.jobs.length)*speed);
            const key=`${r.facility}|${r.item}|${ability}`;
            if(!assigned.has(key))assigned.set(key,new Set());
            assigned.get(key).add(r.member);
        }
        for(const site of locations.get(`${r.facility}|${r.item}`)||[])outside[r.member].origins.push({point:site.point,weight:site.rate});
    }
    const loads=busy.map((n,i)=>n+(delivery.find(([id])=>id===i)?.[1]||0));
    const {stores,sources,courierSeconds:duration,storageOrigins}=haulingSources(layout);
    outside.forEach((o,i)=>{
        const measured=o.busy;
        const hauling=delivery.find(([id])=>id===i)?.[1]||0;
        o.workshop=Math.max(0,busy[i]-(permanent[i]||0)-o.plotWork);
        o.otherSeconds=measured>0?o.seconds/measured:0;
        o.hauling=hauling;
        if(hauling>0&&stores.length&&sources.length){
            // A courier can finish at any storage then take any new pickup.
            // Use complete trips, never workload-per-production-batch as duration.
            o.tripSeconds=duration;
            o.storageOrigins=storageOrigins;
            o.seconds+=hauling*duration;
            const totalStoreW=storageOrigins.reduce((s,st)=>s+st.weight,0);
            for(const store of storageOrigins)o.origins.push({point:store.point,weight:duration>0&&totalStoreW>0?hauling/duration*(store.weight/totalStoreW):0});
        }
        o.seconds=measured+hauling>0?o.seconds/(measured+hauling):0;
        // Watering and deliveries consume availability, but never create urgent jobs.
        o.busy=Math.max(0,loads[i]-(permanent[i]||0)-critical[i]);
        if(!o.origins.length)o.origins=[...locations.values()].flat().map(s=>({point:s.point,weight:s.rate}));
    });
    const jobs=[];
    for(const [key,sites] of locations){
        const recipe=byRecipe.get(key);
        if(!recipe||!['Farmland','Woodland'].includes(recipe.facility))continue;
        const stages=[...(recipe.jobs||[])].filter(([name])=>criticalCropJob(name))
            .sort((a,b)=>['Reaping','Logging','Collecting','Reclaiming','Sowing'].indexOf(a[0])-['Reaping','Logging','Collecting','Reclaiming','Sowing'].indexOf(b[0]));
        for(const [plot,site] of sites.entries()){
            let previous=null;
            for(const [name,ability,level] of stages){
                const work=reference.get(`${key}|${name}`);
                if(!(work>0))continue;
                const id=`${key}|${plot}|${name}`;
                jobs.push({id,previous,key:`${key}|${ability}`,name,ability,level,point:site.point,order:plot,cycle:site.cycle||1/site.rate,
                    eligibleMembers:[...(assigned.get(`${key}|${ability}`)||[])],
                    weight:site.rate,seconds:members.map(m=>(m.abilities?.[ability]||0)>=level
                        ?work/(1+.25*(level-1)+.5*(m.abilities[ability]-level)):Infinity)});
                previous=id;
            }
        }
    }
    const counts=loads.map((n,i)=>Math.min(members[i]?.count??0,Math.max(permanent[i]||0,Math.ceil(n-1e-6))));
    // Co-courier workshop spillover: when another active courier spends sustained
    // time (>=10%) on non-plot workshop jobs, its hauling capacity drops to zero
    // during workshop batches and its deliveries spill onto remaining couriers.
    const courierMobile=counts.map((c,i)=>Math.max(0,(c||0)-(permanent[i]||0)));
    const courierFree=outside.map((o,i)=>{
        if(!(o.hauling>EPS)||!(courierMobile[i]>0))return 0;
        const nonHaul=Math.max(0,(busy[i]||0)-(permanent[i]||0));
        return Math.max(0,courierMobile[i]-nonHaul);
    });
    const totalCourierFree=courierFree.reduce((s,n)=>s+n,0);
    const workshopRisk=outside.map((o,i)=>{
        if(!(courierFree[i]>EPS)||!(o.workshop>EPS))return {prob:0,lost:0};
        const fullWs=Math.min(courierMobile[i],Math.floor(o.workshop+EPS));
        const partialWs=fullWs<courierMobile[i]?Math.max(0,o.workshop-fullWs):0;
        if(!(partialWs>EPS))return {prob:0,lost:0};
        const cleanCopies=Math.max(0,courierMobile[i]-fullWs-1);
        const lost=Math.min(Math.max(0,1-partialWs),Math.max(0,courierFree[i]-cleanCopies));
        return lost>EPS?{prob:partialWs,lost}:{prob:0,lost:0};
    });
    if(totalCourierFree>EPS){
        for(let i=0;i<outside.length;i++){
            const o=outside[i];
            if(!(o.hauling>EPS)||!(o.plotWork>EPS)||!(courierFree[i]>EPS))continue;
            let quietProb=1,expectedLost=0;
            for(let j=0;j<outside.length;j++){
                if(j===i||!(workshopRisk[j].prob>EPS))continue;
                quietProb*=(1-workshopRisk[j].prob);
                expectedLost+=workshopRisk[j].prob*workshopRisk[j].lost;
            }
            const surgeProb=1-quietProb;
            if(surgeProb>=0.10&&expectedLost>EPS){
                const condLost=expectedLost/surgeProb;
                const remFree=Math.max(courierFree[i],totalCourierFree-condLost);
                const surgeHaul=o.hauling*(totalCourierFree/remFree);
                if(surgeHaul>o.hauling+EPS){
                    o.haulingSurge=surgeHaul;
                    o.haulingSurgeFraction=surgeProb;
                }
            }
        }
    }
    // Preserve the solver's checked mean allocation. Only duplicate copies of
    // real crop pools can be activated; an unrelated idle pool needs a new solve.
    const candidates=members.map((m,i)=>({...m,count:critical[i]>0?(m?.count??0):Math.min(m?.count??0,counts[i]??0)}));
    return {members:candidates,counts,permanent,jobs,outside,limit};
}

// Compare measured teams after the workshop schedule or headcount changes.
export function growerOutsideLoad({outside,permanent=[]},counts) {
    let maximum=0;
    for(const [i,o] of outside.entries()){
        const mobile=counts[i]-(permanent[i]||0);
        const cropLoad=o.criticalWork ?? o.plotWork;
        if(mobile>0 && cropLoad>EPS){
            const first=firstGrowerCopy(mobile,o);
            maximum=Math.max(maximum,Math.min(1,o.workshop-first));
        }
    }
    return maximum;
}

export function keepsGrowerAvailability(load,reference) {
    return reference==null || load<=Math.max(MAX_GROWER_OUTSIDE,reference)+EPS;
}

// A bounded stress scenario, not a reconstruction of the game's hidden queue.
// All plots release critical work together. Watering remains average demand.
// Workers finish an already-started job before approaching a new request. Equal
// availability rotates across samples; proximity is never a dispatch priority.
export function selectCropPeakTeam({members,counts,permanent=[],jobs,outside=[],limit=Infinity,targetSeconds,p95TargetSeconds,recommend=true}) {
    jobs=jobs.filter(j=>j.ability!=='Water' && j.name!=='Watering');
    const recurring=jobs.every(j=>Number.isFinite(j.cycle)&&j.cycle>0);
    targetSeconds??=recurring?REGROWTH_TARGET_SECONDS:CROP_PEAK_TARGET_SECONDS;
    p95TargetSeconds??=recurring?REGROWTH_P95_TARGET_SECONDS:Infinity;
    const meetsTarget=res=>recurring
        ? (res.completion<targetSeconds && (!Number.isFinite(res.p95) || res.p95<p95TargetSeconds))
        : res.completion<=targetSeconds+EPS;
    const active=members.map((m,i)=>Math.max(counts[i]||0,permanent[i]||0));
    const simulate=allocation=>{
        if(!jobs.length)return {wait:0,completion:0,worstCompletion:0,shares:{},copyShares:{}};
        let totalWait=0,weight=0;
        const completions=[];
        const assigned=new Map(),byCopy=new Map();
        for(let sample=0;sample<8;sample++){
            const workers=[];
            allocation.forEach((count,id)=>{
                const mobile=Math.max(0,count-(permanent[id]||0)),other=outside[id]||{};
                for(let copy=firstGrowerCopy(mobile,other);copy<mobile;copy++){
                    // Stratified phases are reproducible and shared by all candidates.
                    const phase=((sample+.5)/8+copy*.61803398875+id*.38196601125)%1;
                    // Match the normal-work packing: an extra copy starts free,
                    // rather than splitting a long factory job across all copies.
                    const occupied=Math.min(1,Math.max(0,(other.busy||0)-copy));
                    const remaining=phase<occupied ? (other.seconds||0)*(1-phase/occupied) : 0;
                    let point=other.point||[0,0];
                    const origins=(copy+(permanent[id]||0)>=(counts[id]||0) && other.peakOrigins?.length ? other.peakOrigins : other.origins)||[],total=origins.reduce((n,p)=>n+p.weight,0);
                    let position=phase*total;
                    for(const origin of origins){point=origin.point;position-=origin.weight;if(position<=0)break;}
                    workers.push({id,copy:copy+(permanent[id]||0),ready:remaining,point});
                }
            });
            let completion=0;
            const finished=new Map();
            const pending=[...jobs];
            while(pending.length){
                let next=-1,earliest=Infinity;
                for(let i=0;i<pending.length;i++){
                    const j=pending[i];if(j.previous&&!finished.has(j.previous))continue;
                    const release=Math.max(j.release||0,finished.get(j.previous)||0);
                    if(release<earliest){next=i;earliest=release;}
                }
                if(next<0)return {wait:Infinity,completion:Infinity,worstCompletion:Infinity,shares:{},copyShares:{}};
                const [job]=pending.splice(next,1);
                const eligible=workers.filter(w=>(!job.eligibleMembers||job.eligibleMembers.includes(w.id))
                    &&(members[w.id].abilities?.[job.ability]||0)>=job.level
                    && Number.isFinite(job.seconds[w.id]));
                if(!eligible.length)return {wait:Infinity,completion:Infinity,worstCompletion:Infinity,shares:{},copyShares:{}};
                const release=Math.max(job.release||0,finished.get(job.previous)||0);
                let chosen=eligible[(sample+(job.order||0))%eligible.length];
                for(const w of eligible)if(Math.max(release,w.ready)<Math.max(release,chosen.ready)-EPS)chosen=w;
                const travel=workerTravelSeconds(Math.hypot(chosen.point[0]-job.point[0],chosen.point[1]-job.point[1]));
                const start=Math.max(release,chosen.ready)+travel;
                const frequency=job.weight||1;
                totalWait+=(start-release)*frequency;weight+=frequency;
                chosen.ready=start+job.seconds[chosen.id];chosen.point=job.point;
                completion=Math.max(completion,chosen.ready);
                if(job.id!=null)finished.set(job.id,chosen.ready);
                if(!assigned.has(job.key))assigned.set(job.key,new Map());
                const values=assigned.get(job.key);values.set(chosen.id,(values.get(chosen.id)||0)+frequency);
                const copyKey=`${job.key}|${chosen.id}`;
                if(!byCopy.has(copyKey))byCopy.set(copyKey,new Map());
                const copies=byCopy.get(copyKey);copies.set(chosen.copy,(copies.get(chosen.copy)||0)+frequency);
            }
            completions.push(completion);
        }
        const shares={};
        for(const [key,values] of assigned){
            const sum=[...values.values()].reduce((a,b)=>a+b,0);
            shares[key]=[...values].map(([member,value])=>({member,share:value/sum}));
        }
        const copyShares={};
        for(const [key,values] of byCopy){
            const sum=[...values.values()].reduce((a,b)=>a+b,0);
            copyShares[key]=[...values].map(([copy,n])=>[copy,n/sum]);
        }
        return {wait:totalWait/weight,completion:completions.reduce((a,b)=>a+b,0)/8,worstCompletion:Math.max(...completions),shares,copyShares};
    };
    // Candidate selection, pruning and the removal tooltip revisit the same
    // team. All eight scenarios share fixed inputs throughout this search.
    const recurringWork=recurring && prepareRecurringCropWork({jobs,members,counts,permanent,outside});
    const scenariosByTeam=new Map();
    const evaluate=(allocation,trackShares=false)=>{
        const key=allocation.join(',');
        if(!scenariosByTeam.has(key))scenariosByTeam.set(key,recurring?
            recurringWork(allocation,trackShares):simulate(allocation));
        return scenariosByTeam.get(key);
    };
    const originalTeam=active.join(',');
    let result=evaluate(active,true);const beforeWait=result.wait,beforeCompletion=result.completion,beforeP95=result.p95;
    const better=(a,b)=>{
        if((a.uncovered||0)!==(b.uncovered||0))return (a.uncovered||0)<(b.uncovered||0);
        // When both candidates already clear the mean deadline, optimize the p95 tail first.
        if(recurring && a.completion<targetSeconds && b.completion<targetSeconds && Number.isFinite(a.p95) && Number.isFinite(b.p95)){
            if(Math.abs(a.p95-b.p95)>EPS)return a.p95<b.p95;
        }
        return a.completion<b.completion-EPS
            || (Math.abs(a.completion-b.completion)<=EPS && a.wait<b.wait-EPS);
    };
    const improvesMeaningfully=(cand,cur)=>{
        const meanGain=cur.completion-cand.completion;
        if(cur.completion>=targetSeconds)return meanGain>=1.0;
        const p95Gain=Number.isFinite(cur.p95)&&Number.isFinite(cand.p95)?cur.p95-cand.p95:0;
        return meanGain>=1.0 || p95Gain>=1.5;
    };
    const improve=(allocation,initial,available,floor=counts,cap=limit)=>{
        let current=initial;
        // Each pass adds one copy. Stop at the deadline, not at the smallest wait.
        // The finite safety bound also covers callers without an RV limit.
        const ceiling=Number.isFinite(cap)?cap:allocation.reduce((a,b)=>a+b,0)+jobs.length;
        const isSuggested=(id,countAfter)=>Boolean(members[id]?.catalogTemplate || members[id]?.assumed || countAfter>(members[id]?.count??0));
        while(!meetsTarget(current) && allocation.reduce((a,b)=>a+b,0)<ceiling){
            let best=null;
            for(let id=0;id<members.length;id++){
                if(!available(id,allocation) || !jobs.some(j=>(!j.eligibleMembers||j.eligibleMembers.includes(id)) && Number.isFinite(j.seconds[id])))continue;
                allocation[id]++;const candidate=evaluate(allocation);allocation[id]--;
                if(!better(candidate,current))continue;
                // Do not pile on extra Suggested / Crop support copies when they cannot reach
                // the target and shave less than 1 second off mean/p95 completion.
                if(isSuggested(id,allocation[id]+1) && !meetsTarget(candidate)
                    && (candidate.uncovered||0)>=(current.uncovered||0)
                    && !improvesMeaningfully(candidate,current))continue;
                if(!best||better(candidate,best.result))best={id,result:candidate};
            }
            if(!best)break;
            allocation[best.id]++;current=best.result;
        }
        // Remove any now-redundant additions, without touching mean-production staff.
        // Prune suggested additions first, then weaker Phase-1 helpers.
        const pruneIds=Array.from({length:members.length},(_,id)=>id).sort((a,b)=>{
            const sA=isSuggested(a,allocation[a])?0:1;
            const sB=isSuggested(b,allocation[b])?0:1;
            if(sA!==sB)return sA-sB;
            return a-b;
        });
        for(const id of pruneIds)while(allocation[id]>(floor[id]||0)){
            allocation[id]--;const candidate=evaluate(allocation);
            const redundant=!meetsTarget(current)
                && (candidate.uncovered||0)<=(current.uncovered||0)
                && !improvesMeaningfully(current,candidate);
            if(meetsTarget(candidate) || redundant)current=candidate;
            else {allocation[id]++;break;}
        }
        return current;
    };
    result=improve(active,result,(id,allocation)=>members[id]&&(!members[id].assumed||members[id].catalogTemplate)&&allocation[id]<(members[id].count??0));
    const isRarePool=m=>Boolean(m&&(m.rare||/\b(?:Prismana|Legendary|Irisalis|Somniwing)\b/i.test(`${m.name||''} ${m.form||''}`)||/(?:prismana|legendary|irisalis|somniwing)/i.test(m.catalogId||'')));
    const hasNonRareForJob=id=>{
        const myJobs=jobs.filter(j=>(!j.eligibleMembers||j.eligibleMembers.includes(id))&&Number.isFinite(j.seconds[id]));
        return myJobs.length>0&&myJobs.every(j=>members.some((m,other)=>other!==id&&!isRarePool(m)&&(!j.eligibleMembers||j.eligibleMembers.includes(other))&&Number.isFinite(j.seconds[other])));
    };
    const isStrictlyDominatedForCrops=id=>{
        const m=members[id];
        if(!m||isRarePool(m))return false;
        const myJobs=jobs.filter(j=>(!j.eligibleMembers||j.eligibleMembers.includes(id))&&Number.isFinite(j.seconds[id]));
        if(!myJobs.length)return false;
        return members.some((other,oid)=>oid!==id&&!isRarePool(other)
            && myJobs.every(j=>(!j.eligibleMembers||j.eligibleMembers.includes(oid))&&Number.isFinite(j.seconds[oid])&&j.seconds[oid]<=j.seconds[id]+EPS)
            && myJobs.some(j=>j.seconds[oid]<j.seconds[id]-EPS));
    };
    const recommendable=id=>(!isRarePool(members[id])||!hasNonRareForJob(id))&&!isStrictlyDominatedForCrops(id);
    const proposed=[...active];
    const recommendation=recommend&&!meetsTarget(result)
        ?improve(proposed,result,recommendable,counts):result;
    // If Phase 2 added a stronger specialist that made Phase 1 owned helpers redundant,
    // trim those redundant Phase 1 helpers out of `active` too (never below base `counts`).
    if (recommend && !meetsTarget(result)) {
        let trimmedPhase1 = false;
        for (let id = 0; id < active.length; id++) {
            if (proposed[id] < active[id]) {
                active[id] = Math.max(counts[id] || 0, proposed[id]);
                trimmedPhase1 = true;
            }
        }
        if (trimmedPhase1) result = evaluate(active, true);
    }
    // Measure a single removal with the final team and the same eight arrival
    // scenarios. Copies of a pool are interchangeable for this comparison.
    const withoutHelper=active.map((n,id)=>{
        if(n<=counts[id])return null;
        const remaining=[...active];
        remaining[id]--;
        return evaluate(remaining).completion;
    });
    const required=[...proposed];
    const shortfall = recommend && !meetsTarget(recommendation)
        ? improve(required,recommendation,recommendable,proposed,required.reduce((a,b)=>a+b,0)+8) : recommendation;
    // Candidate comparisons only consume timing. Materialize the full dispatch
    // shares once if a different team supplied the accepted timing.
    if (recurring && active.join(',')!==originalTeam)
        result=recurringWork(active,true);
    return {...result,recurring,growerOutsideLoad:growerOutsideLoad({outside,permanent},active),counts:active,baseCounts:[...counts],withoutHelper,beforeWait,beforeCompletion,beforeP95,targetSeconds,p95TargetSeconds,
        targetMet:meetsTarget(result),
        additions:proposed.flatMap((n,member)=>n>active[member]?[{member,count:n-active[member]}]:[]),
        shortfall:required.flatMap((n,member)=>n>proposed[member]?[{member,count:n-proposed[member],abilities:members[member].abilities}]:[]),
        shortfallCompletion:shortfall.completion,
        recommendedCompletion:recommendation.completion,recommendedP95:recommendation.p95,recommendedTargetMet:meetsTarget(recommendation)};
}

// Generated teams retain each shift's real production allocation. Peak helpers
// duplicate eligible crop pools; permanent posts are never treated as free staff.
export function plannedCropPeakTeam({layout,recipes,pools,limit=Infinity,recommend=true,haulingBusy=0}) {
    const locations=dispatchLocations(layout);
    const members=pools.map(p=>({
        count:p.count,
        abilities:p.abilities,
        name:p.name??p.entry?.name,
        form:p.form??p.entry?.form,
        catalogId:p.catalogId??p.entry?.id,
        rare:p.rare??p.entry?.rare,
    }));
    const permanent=pools.map(p=>Math.round((p.allocations||[]).filter(a=>a.fixed).reduce((n,a)=>n+a.busy,0)));
    const {stores,sources,courierSeconds,storageOrigins}=haulingSources(layout);
    const jobs=[];
    for(const recipe of recipes){
        if(!['Farmland','Woodland'].includes(recipe.facility))continue;
        const key=`${recipe.facility}|${recipe.name}`,sites=locations.get(key)||[];
        const work=new Map(recipe.job_workloads||[]);
        const order=['Reaping','Logging','Collecting','Reclaiming','Sowing'];
        const stages=(recipe.jobs||[]).filter(([name])=>criticalCropJob(name)).toSorted((a,b)=>order.indexOf(a[0])-order.indexOf(b[0]));
        for(const [plot,site] of sites.entries()){
            let previous=null;
            for(const [name,ability,level] of stages){
                const duration=work.get(name);
                if(!(duration>0))throw new Error(`Missing crop workload: ${recipe.name}/${name}`);
                const id=`${key}|${plot}|${name}`;
                const eligibleMembers=pools.flatMap((p,i)=>(p.abilities[ability]||0)>=level && (p.count>permanent[i] || (p.count===0 && !permanent[i]))?[i]:[]);
                jobs.push({id,previous,key:`${key}|${ability}`,name,ability,level,point:site.point,order:plot,cycle:site.cycle||1/site.rate,weight:site.rate,eligibleMembers,
                    seconds:members.map(m=>(m.abilities[ability]||0)>=level?duration/(1+.25*(level-1)+.5*(m.abilities[ability]-level)):Infinity)});
                previous=id;
            }
        }
    }
    const peakOriginsByPool=pools.map(pool=>jobs.filter(j=>(pool.abilities[j.ability]||0)>=j.level).map(j=>({point:j.point,weight:j.weight||1})));
    const poolMeta=pools.map((p,i)=>{
        const mobile=Math.max(0,(p.count||0)-(permanent[i]||0));
        const hasHauling=(p.abilities?.Hauling||0)>=1;
        let explicitHauling=0,nonHaulAlloc=0,otherAllocBusy=0,otherAllocWeighted=0;
        const workOrigins=[];
        for(const a of p.allocations||[]){
            if(!a.fixed){
                if(a.ability==='Hauling')explicitHauling+=a.busy;
                else{
                    nonHaulAlloc+=a.busy;
                    if(!a.critical){otherAllocBusy+=a.busy;otherAllocWeighted+=a.busy*(a.duration||0);}
                }
            }
            if(a.ability!=='Hauling'){
                const sites=a.point?[{point:a.point,rate:1}]:(locations.get(a.siteKey)||[]);
                for(const site of sites)workOrigins.push({point:site.point,weight:site.rate});
            }
        }
        const effectiveOrigins=workOrigins.length?workOrigins:peakOriginsByPool[i];
        const pureCourier=explicitHauling>EPS&&nonHaulAlloc<=EPS;
        const tripSec=hasHauling&&stores.length&&sources.length&&!pureCourier
            ? growerCourierSeconds(sources,effectiveOrigins,courierSeconds)
            : courierSeconds;
        const scale=courierSeconds>EPS?Math.max(1,tripSec/courierSeconds):1;
        const freeNonHaul=mobile>0&&hasHauling?Math.max(0,mobile-nonHaulAlloc):0;
        return {mobile,hasHauling,explicitHauling,nonHaulAlloc,otherAllocBusy,otherAllocWeighted,workOrigins,effectiveOrigins,tripSec,scale,freeNonHaul};
    });
    const poolHauling=poolMeta.reduce((sum,m)=>sum+(m.mobile>0?m.explicitHauling:0),0);
    const totalHauling=Math.max(poolHauling,typeof haulingBusy==='number'?haulingBusy:0);
    const externalFree=poolHauling<=EPS&&totalHauling>EPS?Math.ceil(totalHauling-1e-6):0;
    const activeHauling=stores.length&&sources.length&&totalHauling>EPS
        ? solveHaulingEquilibrium(totalHauling,poolMeta.map(m=>({freeNonHaul:m.freeNonHaul,scale:m.scale})),externalFree)
        : poolMeta.map(()=>0);
    const outside=pools.map((p,i)=>{
        const m=poolMeta[i];
        let hauling=m.explicitHauling;
        if(totalHauling>EPS&&m.hasHauling&&stores.length&&sources.length){
            if(m.mobile>0){
                hauling=Math.max(m.explicitHauling,activeHauling[i]);
            }else if((p.count||0)===0&&!permanent[i]){
                const withCand=solveHaulingEquilibrium(
                    totalHauling,
                    [...poolMeta.map(x=>({freeNonHaul:x.freeNonHaul,scale:x.scale})),{freeNonHaul:1,scale:m.scale}],
                    externalFree
                );
                hauling=withCand.at(-1);
            }
        }
        const origins=[...m.workOrigins];
        if(hauling>EPS&&stores.length){
            const totalStoreW=storageOrigins.reduce((s,st)=>s+st.weight,0);
            for(const store of storageOrigins)origins.push({point:store.point,weight:totalStoreW>0?hauling*(store.weight/totalStoreW):hauling/stores.length});
        }
        let otherBusy=m.otherAllocBusy,otherWeighted=m.otherAllocWeighted;
        const accounted=(p.allocations||[]).reduce((sum,a)=>sum+a.busy,0);
        const switching=p.tasks instanceof Map
            ? (p.tasks.get(TASK_SWITCHING)||0)
            : Math.max(0,(p.meanBusy??p.busy??0)-accounted);
        if(switching>EPS){
            let nonCropDur=0,nonCropTotal=0,allDur=0,allTotal=0;
            for(const recipe of recipes){
                const requirements=recipe.aniimo
                    ? [[recipe.aniimo[0], (recipe.raw_materials?.length || recipe.ingredients?.length) ? 1 : recipe.aniimo[1]]]
                    : (recipe.jobs||[]).map(([,ability,level])=>[ability,level]);
                if(!requirements.some(([ability,level])=>(p.abilities[ability]||0)>=level))continue;
                const isCrop=recipe.facility==='Farmland'||recipe.facility==='Woodland';
                for(const site of (locations.get(`${recipe.facility}|${recipe.name}`)||[]).filter(s=>!s.occupied))for(const origin of origins){
                    const weight=site.rate*origin.weight;
                    const leg=weight*2*workerTravelSeconds(Math.hypot(site.point[0]-origin.point[0],site.point[1]-origin.point[1]));
                    allDur+=leg;allTotal+=weight;
                    if(!isCrop){nonCropDur+=leg;nonCropTotal+=weight;}
                }
            }
            if(m.hasHauling&&totalHauling>EPS&&stores.length&&sources.length){
                // Hauling contention is modeled directly via `hauling` + `tripSec` + `storageOrigins`;
                // retain switching only when non-crop workshop distractions also exist.
                if(nonCropTotal>EPS){
                    const remSwitch=Math.max(0,switching-hauling);
                    otherBusy+=remSwitch;
                    otherWeighted+=remSwitch*(nonCropDur/nonCropTotal);
                }
            }else{
                otherBusy+=switching;
                otherWeighted+=switching*(allTotal?allDur/allTotal:0);
            }
        }
        const cap=Math.max(1,m.mobile);
        const busy=Math.min(cap,otherBusy+hauling);
        const effHauling=Math.min(hauling,busy);
        const effOther=Math.max(0,busy-effHauling);
        const otherSeconds=effOther>EPS&&otherBusy>EPS?otherWeighted/otherBusy:0;
        const seconds=busy>EPS?(effOther*otherSeconds+effHauling*m.tripSec)/busy:0;
        const finalOrigins=origins.length?origins:peakOriginsByPool[i];
        return {busy,seconds,hauling:effHauling,tripSeconds:m.tripSec,storageOrigins,
            otherSeconds,origins:finalOrigins,peakOrigins:peakOriginsByPool[i]};
    });
    return selectCropPeakTeam({members,counts:pools.map(p=>p.count),permanent,outside,jobs,limit,recommend});
}
