// Runs the homeland layout (see layout.js) off the page's own thread, since a large homeland
// takes a few seconds: posts back what `layOutHomeland` returns for the pieces and open cells
// it's sent. Loaded with the page's own load tag (see `WORKER_URL` in app.js), passed on to
// layout.js so a cached older copy is never used with newer page code.
import { normalizeMapStyle } from './map-style.js';
import { parkIdleBuildings } from './idle-layout.js';
import { optimizePowerNetworks } from './power-islands.js';

const ready = import('./layout.js');
const powerReady = import('./power-layout.js');
let refinementReady;
function loadRefinement() {
    return refinementReady ??= import(new URL('./pkg/aniimax.js' + new URL(import.meta.url).search, import.meta.url).href).then(async pkg => {
        if(typeof pkg.refine_layout !== 'function')return null;
        await pkg.default({module_or_path:fetch(new URL('./pkg/aniimax_bg.wasm'+new URL(import.meta.url).search,import.meta.url))});
        return pkg.refine_layout;
    });
}

self.onmessage = event => buildLayout(event).catch(error => {
    self.postMessage({error:error?.message || String(error)});
});

async function buildLayout(event) {
    const { centralDeliverySeed, createInsideTest, improveFixedStorage, layOutHomeland, layoutDeliveryCost, layoutTravelCost,
        refineDistrictClimate, refineDistrictDeliveries, refineStorageNeighborhood, refineSuppliedLayout, seededStorageLayouts } = await ready;
    const { connectPower, repackPower, updatePowerConnections } = await powerReady;
    const { pieces, cells } = event.data;
    const storageCount = event.data.storageCount ?? 1;
    const poleLimit = event.data.poleLimit ?? 0;
    const { recipes, staffing } = event.data;
    if (event.data.groupPackings) {
        const { searchGroupPackings } = await import('./production-groups.js');
        let connected = false;
        const layout = searchGroupPackings(pieces,cells,event.data.groupPackings,{storageCount,poleLimit,recipes,staffing,
            onCandidate: candidate => { if (candidate.disconnected === 0) connected = true; }});
        self.postMessage({layout,connected});
        return;
    }
    const style = normalizeMapStyle(event.data.style);
    const grouped = style === 'groups';
    let groupFailure = 'space';
    const deliver = layout => self.postMessage(optimizePowerNetworks(parkIdleBuildings(layout,cells),cells,poleLimit));
    if (grouped && storageCount > 0) {
        const { productionGroupLayout, searchGroupPackings } = await import('./production-groups.js');
        const options = {storageCount,poleLimit,recipes,staffing,onCandidate: candidate => {
            if (candidate.disconnected === 0) groupFailure = 'workload';
        }};
        if (pieces.length >= 24 && typeof Worker !== 'undefined' && (self.navigator?.hardwareConcurrency || 0) >= 4) {
            options.searchPackings = async variants => {
                const workers = [];
                try {
                    const n = Math.min(4,Math.floor(self.navigator.hardwareConcurrency / 2));
                    const results = await Promise.all(Array.from({length:n},(_,i)=>new Promise((resolve,reject)=>{
                        const child = new Worker(import.meta.url,{type:'module'});
                        workers.push(child);
                        child.onmessage = ({data}) => {
                            if (data.error) return reject(new Error(data.error));
                            if (data.connected) groupFailure = 'workload';
                            resolve(data.layout);
                        };
                        child.onerror = child.onmessageerror = reject;
                        child.postMessage({...event.data,groupPackings:variants.slice(Math.floor(i*variants.length/n),Math.floor((i+1)*variants.length/n))});
                    })));
                    // Keep the original variant order when two packings tie.
                    return results.reduce((best,layout)=>layout && (!best || layoutDeliveryCost(layout)<layoutDeliveryCost(best)) ? layout : best,null);
                } catch {
                    return searchGroupPackings(pieces,cells,variants,options);
                } finally {
                    workers.forEach(child=>child.terminate());
                }
            };
        }
        const arranged = await productionGroupLayout(pieces, cells, options);
        if (arranged) {
            self.postMessage(optimizePowerNetworks(arranged,cells,poleLimit));
            return;
        }
    }
    const storage = { w: 2, h: 2 };
    // A failed grouped layout explicitly falls back to Shortest delivery.
    const accountForWorkers = !grouped && style !== 'delivery';
    let incompleteRegularSeed, triedNetworkOnRegular = false, fastRefine = null;
    if(!accountForWorkers&&storageCount>0&&cells.length) {
        try {
            const query = new URL(import.meta.url).search;
            const [refineJSON,{fastLayoutSeed,refineFastLayout,polishFastLayout},{layoutKeepsIncome}]=await Promise.all([
                loadRefinement(),import(`./fast-layout.js${query}`),
                import(`./group-layout.js${query}`),
            ]);
            if(refineJSON) {
                fastRefine = { refineJSON, refineFastLayout, polishFastLayout, layoutKeepsIncome };
                let seed=fastLayoutSeed({pieces,cells,storageCount,poleLimit});
                if(!seed.unplaced.length && seed.power.disconnected) {
                    triedNetworkOnRegular = true;
                    const networked=optimizePowerNetworks(seed,cells,poleLimit);
                    if(!networked.power.disconnected || networked.power.disconnected < seed.power.disconnected)seed=networked;
                }
                if(seed.unplaced.length || seed.power.disconnected)incompleteRegularSeed=seed;
                else {
                    try {
                        const provisional=Boolean(event.data.provisional);
                        const broad=refineFastLayout(seed,cells,refineJSON,provisional?{iterations:1500000}:{});
                        const polished=polishFastLayout(broad,seed,cells,refineJSON,provisional);
                        const candidate=layoutKeepsIncome(polished,staffing,recipes||[])?polished:broad;
                        if(layoutKeepsIncome(candidate,staffing,recipes||[])) {
                            deliver(grouped?{...candidate,groupFallback:groupFailure}:candidate);
                            return;
                        }
                    } catch {
                        incompleteRegularSeed=seed;
                    }
                }
            }
        }catch(error) {
            // Older cached WASM or unsupported inputs retain the previous full
            // search; failed refinement must never leave the map unusable.
            console.warn('Fast layout refinement unavailable; using fallback search.',error);
        }
    }
    const cost = accountForWorkers ? layoutTravelCost : layoutDeliveryCost;
    const options = { fast: true, accountForWorkers };
    const place = () => layOutHomeland(pieces, cells, storage, storageCount, options);
    const centered = accountForWorkers || !pieces.some(piece => piece.members?.some(member => member.electric_level != null))
        ? null : centralDeliverySeed(pieces, cells, storage, storageCount, options);
    const centerCost = centered ? cost(centered) : 0;
    // An incomplete fast seed is the ordinary placement with power already
    // connected. The fallback compares that same placement with the centered one.
    const regularSeed=()=>incompleteRegularSeed ?? connectPower(place(),cells,poleLimit);
    let best = centered ? connectPower(centered,cells,poleLimit) : regularSeed();
    const complete = current => !current.unplaced.length && !current.power.disconnected;
    const fewerProblems = (candidate, previous) => candidate.unplaced.length < previous.unplaced.length
        || (candidate.unplaced.length === previous.unplaced.length && candidate.power.disconnected < previous.power.disconnected);
    let usedCentered = Boolean(centered);
    if (centered && (!complete(best) || cost(best) > centerCost * 1.3)) {
        // When wiring scatters the central placement, compare it with the regular seed
        // after both have had a chance to move their storage units.
        const regular = regularSeed();
        if (fewerProblems(regular, best) || (complete(regular) && (!complete(best)
            || cost(improveFixedStorage(regular, cells, 0)) < cost(improveFixedStorage(best, cells, 0))))) {
            best = regular;
            usedCentered = false;
        }
    }
    if (!complete(best)) {
        for (const trial of seededStorageLayouts(best, pieces, cells, storage, storageCount, options)) {
            const supplied = connectPower(trial, cells, poleLimit);
            if (complete(supplied)) {
                best = supplied;
                break;
            }
            if (fewerProblems(supplied, best)) {
                best = supplied;
            }
        }
    }
    if (!complete(best)) {
        const candidates = [];
        if (!(triedNetworkOnRegular && best === incompleteRegularSeed)) candidates.push(best);
        if (incompleteRegularSeed && incompleteRegularSeed !== best && !triedNetworkOnRegular) candidates.push(incompleteRegularSeed);
        for (const candidate of candidates) {
            const networked = optimizePowerNetworks(candidate, cells, poleLimit);
            if (complete(networked)) { best = networked; break; }
            if (fewerProblems(networked, best)) best = networked;
        }
    }
    if (complete(best) && fastRefine) {
        try {
            const provisional = Boolean(event.data.provisional);
            const { refineJSON, refineFastLayout, polishFastLayout, layoutKeepsIncome } = fastRefine;
            const broad = refineFastLayout(best, cells, refineJSON, provisional ? { iterations: 1500000 } : {});
            const polished = polishFastLayout(broad, best, cells, refineJSON, provisional);
            const candidate = layoutKeepsIncome(polished, staffing, recipes || []) ? polished : broad;
            if (layoutKeepsIncome(candidate, staffing, recipes || [])) {
                deliver(grouped ? { ...candidate, groupFallback: groupFailure } : candidate);
                return;
            }
        } catch (error) {
            console.warn('Fast layout refinement failed on fallback seed; continuing with JS search.', error);
        }
    }
    if (!accountForWorkers && !usedCentered && complete(best) && storageCount > 1) {
        // A complete first placement can still be far from useful storage locations
        // after the power routing moves consumers. Try one cheaper storage seed.
        const currentCost = cost(best);
        for (const trial of seededStorageLayouts(best, pieces, cells, storage, storageCount, options)) {
            if (cost(trial) >= currentCost * .97) continue;
            const supplied = connectPower(trial, cells, poleLimit);
            if (complete(supplied) && cost(supplied) < currentCost - 1e-9) best = supplied;
            break;
        }
    }
    if (complete(best)) {
        const moveStorage = layout => improveFixedStorage(layout, cells, accountForWorkers ? .01 : 0);
        if (cells.length && best.storages.length) {
            const x = Math.min(...cells.map(c => c.x)), y = Math.min(...cells.map(c => c.y));
            const w = Math.max(...cells.map(c => c.x + c.w)) - x, h = Math.max(...cells.map(c => c.y + c.h)) - y;
            const inside = createInsideTest(cells);
            const groups = [{ bounds: { x, y, w, h }, reserved: [] }];
            const moveBuildings = layout => refineDistrictDeliveries(layout, groups, {
                swapsOnly: accountForWorkers, passes: accountForWorkers ? 1 : 6, costOf: cost,
                includeMines: !accountForWorkers, targetLimit: accountForWorkers ? 24 : Infinity,
                canPlace: (_, __, rectangles) => rectangles.every(inside),
            });
            for (let round = 0; round < (accountForWorkers ? 1 : 2); round++) {
                let trial = moveStorage(best);
                if (!accountForWorkers) trial = refineDistrictClimate(trial, pieces, cells, { ...options, costOf: cost, clusterTries: 3 });
                trial = moveBuildings(trial);
                if (!accountForWorkers && round === 0) {
                    // Let a storage unit move into occupied space when nearby buildings can move together.
                    trial = refineStorageNeighborhood(trial, pieces, cells, 3, { cost });
                }
                trial = updatePowerConnections(trial);
                if (!complete(trial) || cost(trial) >= cost(best) - 1e-9) break;
                best = trial;
            }
        }
        if (!accountForWorkers && cells.length) {
            const x=Math.min(...cells.map(c=>c.x)),y=Math.min(...cells.map(c=>c.y));
            const w=Math.max(...cells.map(c=>c.x+c.w))-x,h=Math.max(...cells.map(c=>c.y+c.h))-y;
            const inside=createInsideTest(cells);
            let trial=refineSuppliedLayout(best,pieces,cells,{
                costOf:cost,accountForWorkers:false,fast:true,clusterTries:3,exchangeBudget:0,storageTrials:0,
            });
            // Joint local repacks can escape a single-building minimum. Pin everything
            // outside one storage neighborhood; evaluate every store on equal terms.
            for (const store of trial.storages) {
                const fixedPieces=new Set(trial.pieces.flatMap((piece,i)=>
                    piece.members.some(r=>r.generator) || !piece.members.some(r=>
                        Math.hypot(r.x+r.w/2-store.x-store.w/2,r.y+r.h/2-store.y-store.h/2)<11) ? [i] : []));
                trial=refineSuppliedLayout(trial,pieces,cells,{
                    costOf:cost,accountForWorkers:false,fast:true,clusterTries:3,
                    exchangeBudget:16,storageTrials:0,fixedPieces,
                });
            }
            trial=refineStorageNeighborhood(trial,pieces,cells,5,{cost,quarterGrid:true});
            trial=refineDistrictDeliveries(trial,[{bounds:{x,y,w,h},reserved:[]}],{
                costOf:cost,includeMines:true,passes:4,quarterGrid:true,
                canPlace:(_,__,rs)=>rs.every(inside),
            });
            trial=updatePowerConnections(trial);
            if(complete(trial)&&cost(trial)<cost(best)-1e-9)best=trial;
        }
        const poles = best.power.poles.length;
        if (poles >= 5) {
            const maximumCost = cost(best) * (accountForWorkers ? 1.02 : 1);
            best = repackPower(best, cells, poleLimit, { attempts: 2, accept: candidate => {
                if (poles - candidate.power.poles.length < 3) return false;
                const relocated = moveStorage(candidate);
                if (cost(relocated) > maximumCost) return false;
                Object.assign(candidate, relocated);
                return true;
            } });
        }
    }
    const fallback = storageCount === 0 ? 'storage' : groupFailure;
    deliver(grouped ? { ...best, groupFallback: fallback } : best);
}
