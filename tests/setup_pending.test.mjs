import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { workerTravelSeconds } from '../web/worker-travel.js';

const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
const setupCode = source.slice(source.indexOf('function selectedAniimoSetup()'), source.indexOf('// The most recently computed goal result'));
const payloadCode = source.slice(source.indexOf('function rosterPayload('), source.indexOf('const escapeText'));

function page() {
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) elements.set(id, { style: {}, checked: false, classList: { toggle() {} } });
        return elements.get(id);
    };
    const workers = [], timers = new Map(), shown = [], steps = [];
    const state = { tab: 'custom', resets:0, starts:0 };
    const context = {
        document: { getElementById: element, querySelectorAll: () => [] },
        selectedSetupTab: () => state.tab, levelledAbilities: () => [],
        Worker: class {
            constructor() { workers.push(this); }
            postMessage(message) { this.request = message; }
            terminate() { this.stopped = true; }
        },
        setTimeout(callback) { const id = timers.size + 1; timers.set(id, callback); return id; },
        clearTimeout(id) { timers.delete(id); },
        displayPlan: (plan,keepLayout) => {shown.push(plan);state.keepLayout=keepLayout;}, runTimeToGoal() {},
        resetPlanButton() {state.resets++;}, showError(error) {state.error=error;},
        startProgress() {state.starts++;}, finishSolveSteps() {}, renderProgress() {}, setStep: (...args) => steps.push(args), translate: s => s,
        stopRanking() {}, stopLayout() {}, stopRosterSwaps() {}, swapInputs: new WeakMap(), swapPlanData: plan => plan,
        renderImprovements() {}, restartWorker() {}, refreshRosterTileWorkloads() {},
        ENVIRONMENT_BUILDING_ABILITY: {}, RESIDENT_FACILITIES: [], FACILITIES: [], workerTravelSeconds,
        ANIIMO_MAX: [26], layoutHomeLevel: () => 1, aniimoCatalog: { entries: [] }, recipeIndex: [],
        rosterCatalogId: id => id ?? null,
        useRosterBestPersonalities: () => false,
        buildPrismanaSearchRoster: ({ userRoster }) => ({ members: userRoster, templates: {} }),
    };
    const run = code => runInNewContext(code, context);
    run(`let roster = [{count:1, abilities:{Water:3}, personalities:[], family:null}];
        let lastStage1Templates = {};
        let reactiveDispatch = {}; let haulingSeconds = {}, haulingDefaultSeconds = 0; let movementDistances = {0:40}, movementDefaultDistance = 20, lastPlan = null, plansBySetup = {}, planRunId = 1, ranking, progress=null;
        const WORKER_URL = 'worker.js';` + setupCode + payloadCode + `
        function aniimoInput(setup) { return {aniimo:'roster', roster:rosterPayload()}; }
        lastPlanInput = {facilities:{Well:[{count:2,level:1}]}};`);
    return { run, element, workers, timers, shown, state, steps };
}

test('a missing selected plan starts exactly one solve and clears pending on completion', () => {
    const p = page();
    p.run('showSelectedPlan(); showSelectedPlan();');
    assert.equal(p.workers.length, 1);
    assert.equal(p.element('aniimo-pending').style.display, 'block');
    p.workers[0].onmessage({ data: { ok: true, result: '{"success":true}' } });
    assert.equal(p.element('aniimo-pending').style.display, 'none');
    assert.equal(p.shown.length, 1);
    assert.equal(p.timers.size, 0);
});

test('showing an in-flight primary setup does not duplicate its solve', () => {
    const p = page();
    p.run('mainSolve = {setup:selectedAniimoSetup(), runId:planRunId}; showSelectedPlan();');
    assert.equal(p.workers.length, 0);
});

test('a correction reports real solver progress instead of silently waiting behind the old results', () => {
    const p = page();
    p.run('showSelectedPlan();');
    p.workers[0].onmessage({data:{type:'progress',count:{step:'priority:coins',state:'start'}}});
    assert.deepEqual(p.steps[0],['priority:coins','start',undefined,undefined]);
    assert.equal(p.element('aniimo-pending').textContent,'Updating Aniimo setup...');
    assert.equal(p.timers.size,0);
    p.workers[0].onmessage({data:{ok:true,result:'{"success":true}'}});
    assert.equal(p.element('aniimo-pending').style.display,'none');
});

test('an invalid or unreadable response settles as an error instead of waiting forever', () => {
    for (const failure of ['invalid', 'messageerror']) {
        const p = page();
        p.run('showSelectedPlan();');
        if (failure === 'invalid') p.workers[0].onmessage({ data: { ok: true, result: 'broken JSON' } });
        else p.workers[0].onmessageerror();
        assert.equal(p.element('aniimo-pending').style.display, 'none', failure);
        assert.equal(p.shown[0].success, false, failure);
        assert.ok(p.shown[0].error, failure);
        assert.ok(p.workers[0].stopped, failure);
        assert.equal(p.timers.size, 0, failure);
        assert.equal(p.state.resets,1,failure);
    }
});

test('automatic refinement keeps completed progress and updates the map in place',()=>{
    const p=page();
    p.element('aniimo-pending').style.display='none';
    p.run("progress={runId:1,steps:[{key:'plan',state:'done'}]};ensurePlanFor(selectedAniimoSetup(),true)");
    assert.equal(p.state.starts,0);
    assert.equal(p.element('aniimo-pending').style.display,'none');
    assert.equal(p.run('progress.steps[0].state'),'done');
    assert.deepEqual(p.steps,[['refine','start']]);
    p.workers[0].onmessage({data:{type:'progress',count:{step:'priority:coins',state:'start'}}});
    assert.equal(p.steps.length,1,'internal solves must not restart completed progress rows');
    p.run('let measuredMapOnly; function prepareOrdinaryRoute(plan,setup,runId,layoutOnly){measuredMapOnly=layoutOnly;}');
    p.workers[0].onmessage({data:{type:'progress',count:{ordinaryForMap:'{}',layoutOnly:true}}});
    assert.equal(p.run('measuredMapOnly'),true);
    p.workers[0].onmessage({data:{ok:true,result:'{"success":true}'}});
    assert.equal(p.state.keepLayout,true);
});

test('failed refinement retains results and releases the calculate button',()=>{
    const p=page();
    p.run("progress={runId:1,steps:[]};ensurePlanFor(selectedAniimoSetup(),true)");
    p.workers[0].onmessage({data:{ok:false,error:'failure'}});
    assert.equal(p.shown.length,0);
    assert.equal(p.state.resets,1);
    assert.match(p.state.error,/failure/);
    assert.deepEqual(p.steps.at(-1),['refine','fail']);
});

function pendingRoute(page) {
    page.run(`let finishPreview, cancelled=false;
        const previous={continuous_production_checked:true, active_continuous_recipes:['rice'],
            comparison_seed:{keys:['rate:rice'],values:[1]}};
        routePreview={runId:planRunId, setup:selectedAniimoSetup(), controller:{abort(){cancelled=true;}},
            request:JSON.stringify(setupPlanRequest(selectedAniimoSetup(),previous)),
            measured:new Promise(resolve=>{finishPreview=resolve;})};`);
}

test('an identical measured request joins the search already running for this map',async()=>{
    const p=page();
    pendingRoute(p);
    p.run('ensurePlanFor(selectedAniimoSetup(),true,previous)');
    assert.equal(p.workers.length,0);
    assert.equal(p.shown.length,0);
    p.run('finishPreview({success:true,rate_per_second:12})');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(p.shown[0].rate_per_second,12);
    assert.equal(p.state.keepLayout,true);
});

test('a different production seed discards the preview and starts the measured search',()=>{
    const p=page();
    pendingRoute(p);
    p.run('previous.comparison_seed.values=[2];ensurePlanFor(selectedAniimoSetup(),true,previous)');
    assert.equal(p.run('cancelled'),true);
    assert.equal(p.workers.length,1);
    assert.deepEqual([...p.workers[0].request.routeWitness.seed.values],[2]);
});

test('a failed preview retries normally and a cancelled preview cannot update a newer setup',async()=>{
    for (const cancel of [false,true]) {
        const p=page();
        pendingRoute(p);
        p.run('ensurePlanFor(selectedAniimoSetup(),true,previous)');
        if(cancel)p.run('stopSetupSolve()');
        p.run(cancel?'finishPreview({success:true})':'finishPreview(null)');
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(p.workers.length,cancel?0:1);
        assert.equal(p.run('cancelled'),cancel);
        assert.equal(p.shown.length,0);
    }
});

test('a roster always accounts for walking and a corrected distance restarts its solve', () => {
    const p = page();
    p.run('showSelectedPlan();');
    const withTravel = JSON.parse(p.workers[0].request.payload).roster;
    assert.equal(withTravel.movement_seconds, 5);
    assert.deepEqual(withTravel.movement_by_member, {0:10});
    const key = p.run('selectedAniimoSetup()');
    p.run('movementDistances = {0:100}; switchAniimoSetup();');
    assert.ok(p.workers[0].stopped);
    assert.equal(p.timers.size, 0);
    const payload = JSON.parse(p.workers[1].request.payload);
    assert.equal(payload.roster.movement_seconds, 5);
    assert.deepEqual(payload.roster.movement_by_member, {0:25});
    assert.notEqual(p.run('selectedAniimoSetup()'), key);
    p.workers[1].onmessage({ data: { ok: true, result: '{"success":true}' } });
    assert.equal(p.element('aniimo-pending').style.display, 'none');
});

test('a completed older setup starts the newly selected plan rather than leaving it pending', () => {
    const p = page();
    p.run(`const original = selectedAniimoSetup(); mainSolve = {setup:original, runId:1};
        roster[0].count = 2; plansBySetup[original] = {success:true}; mainSolve = null;
        showSelectedPlan();`);
    assert.equal(p.workers.length, 1);
    assert.equal(JSON.parse(p.workers[0].request.payload).roster.members[0].count, 2);
});

test('returning to a cached setup cancels the old worker and removes its unfinished progress', () => {
    const p = page();
    p.run(`const original = selectedAniimoSetup(); plansBySetup[original] = {success:true};
        roster[0].count = 2; showSelectedPlan(); progress = {steps:[{state:'running'}]};
        roster[0].count = 1; switchAniimoSetup();`);
    assert.ok(p.workers[0].stopped);
    assert.equal(p.run('progress'),null);
    assert.equal(p.element('aniimo-pending').style.display,'none');
    assert.equal(p.timers.size,0);
});

test('an empty measured dispatch still finishes the pending workshop plan exactly once', () => {
    const p=page();
    p.run(`const provisional={success:true,pending_workshop_routes:true};
        const setup=selectedAniimoSetup();
        plansBySetup[setup]=provisional;
        ensurePlanFor(setup,true,provisional);
        ensurePlanFor(setup,true,provisional);`);
    assert.equal(p.workers.length,1);
    assert.equal(JSON.parse(p.workers[0].request.payload).map_dispatch_pending,false);
    p.workers[0].onmessage({data:{ok:true,result:JSON.stringify({success:true})}});
    p.run('ensurePlanFor(setup,true,provisional)');
    assert.equal(p.workers.length,1);
});

test('switching to an uncomputed setup hides previous results until all stages finish', () => {
    const p = page();
    p.element('results-section').style.display = 'block';
    p.element('results-nav').hidden = false;
    p.run('showSelectedPlan();');
    assert.equal(p.element('results-section').style.display, 'none');
    assert.equal(p.element('results-nav').hidden, true);
    assert.equal(p.run('planResultsDeferred'), true);
});

test('deferred reveal keeps results hidden through intermediate stages and reveals once all stages finish', () => {
    const revealCode = source.slice(
        source.indexOf('// Reveals the finished plan once every planning'),
        source.indexOf('// Render a time-to-goal result:')
    );
    const progressCode = source.slice(
        source.indexOf('function renderProgress()'),
        source.indexOf('function announcePlanner(')
    );
    const cancelCode = source.slice(
        source.indexOf('function cancelActiveSolve()'),
        source.indexOf('// Initialize the worker and its wasm module.')
    );
    const errorCode = source.slice(
        source.indexOf('function showError(message)'),
        source.indexOf('// The goal card\'s choices:')
    );
    const elements = new Map();
    const element = id => {
        if (!elements.has(id)) {
            elements.set(id, {
                id,
                style: {},
                hidden: false,
                textContent: '',
                innerHTML: '',
                value: 'day',
                classList: {
                    _set: new Set(),
                    add(c) { this._set.add(c); },
                    remove(c) { this._set.delete(c); },
                    toggle(c, on) { on ? this._set.add(c) : this._set.delete(c); },
                    contains(c) { return this._set.has(c); },
                },
                querySelector: () => null,
                querySelectorAll: () => [],
                append() {},
            });
        }
        return elements.get(id);
    };
    const calls = { draw: 0, nav: 0, stale: 0, scroll: 0, announce: [], layout: 0, aniimo: 0, resets: 0 };
    const ctx = {
        document: { getElementById: element, querySelectorAll: () => [], createElement: () => ({ className: '', textContent: '' }) },
        selectedSetupTab: () => 'custom',
        translate: s => s,
        escapeText: s => s,
        formatNumber: String,
        formatElapsed: () => '',
        computeApproxProgress: () => 0,
        simplePhaseLabel: () => '',
        performance: { now: () => 0 },
        progressTimer: null,
        formatGapPercent: String,
        prettyItem: s => s,
        facilityIconUrl: () => '',
        formatScheduleSummary: () => '',
        renderRecipeSchedule: () => '',
        renderProductionFlow: Object.assign(() => {}, { syncPeriod() {} }),
        updateRateDisplay() {},
        renderGoalTargets() {},
        renderHomelandLayout() { calls.layout++; },
        renderSeedTable() {},
        renderFlowCarryStrip() {},
        activeMultiStage: null,
        activePrevStage: null,
        renderLevelUp() {},
        renderProfitBreakdown() {},
        renderFacilityPlan() {},
        renderAniimoSummary() { calls.aniimo++; },
        refreshRosterTileWorkloads() {},
        drawLayout() { calls.draw++; },
        updateResultsNav() { calls.nav++; },
        setResultsTab() {},
        activeResultsTab: 'base',
        clearResultsStale() { calls.stale++; },
        scrollSmoothly() { calls.scroll++; },
        announcePlanner(msg) { calls.announce.push(msg); },
        showRosterShortfall() {},
        showSetupOnly() {},
        discardRoutePreview() {},
        restartWorker() {},
        stopSetupSolve() {},
        stopLayout() {},
        stopRanking() {},
        resetPlanButton() { calls.resets++; },
        searchNote: () => '',
        planRunId: 1,
        mainSolve: null,
        lastPlan: null,
        lastPlanInput: { facilities: {} },
        lastLayout: null,
        planContext: { skipped: [] },
        rateUnitChosen: false,
        globalRateMode: 'day',
        unverifiedRowKeys: new Set(),
        planResultsDeferred: false,
        pendingPlanScroll: false,
        progress: null,
    };
    const hideCode = source.slice(
        source.indexOf('function hidePlanResults('),
        source.indexOf('function ensurePlanFor(')
    );
    const run = code => runInNewContext(code, ctx);
    run(hideCode + progressCode + cancelCode + errorCode + revealCode);

    // 1. Start full run: hidden while Draft -> Layout -> Refining -> Fitting execute
    run(`hidePlanResults({ scroll: true });
        progress = { runId: 1, steps: [{ key: 'layout', label: 'Homeland Layout', state: 'done' }, { key: 'refine', label: 'Refining', state: 'pending' }] };
        renderProgress();`);
    assert.equal(element('results-section').style.display, 'none');
    assert.equal(element('solve-progress').classList.contains('is-complete'), false);

    // Intermediate Draft plan arrives -> displayPlan keeps results hidden
    const draftPlan = { success: true, rate_per_second: 10 };
    ctx.lastPlan = draftPlan;
    run('displayPlan(lastPlan, false);');
    assert.equal(element('results-section').style.display, 'none');
    assert.equal(element('results-nav').hidden, true);
    assert.equal(calls.layout, 1);
    assert.equal(calls.draw, 0);
    assert.equal(calls.scroll, 0);
    assert.equal(calls.announce.length, 0);

    // Even if all current steps briefly show 'done' between stages, progress stays open while deferred
    run(`progress.steps[1].state = 'done'; renderProgress();`);
    assert.equal(element('solve-progress').classList.contains('is-complete'), false);
    assert.doesNotMatch(element('solve-progress').innerHTML, /Plan ready/);

    // Intermediate Refined plan arrives -> still hidden
    const refinedPlan = { success: true, rate_per_second: 12 };
    ctx.lastPlan = refinedPlan;
    run('displayPlan(lastPlan, true);');
    assert.equal(element('results-section').style.display, 'none');
    assert.equal(calls.draw, 0);
    assert.equal(calls.scroll, 0);

    // Final stage completes -> revealPlanResults shows results, draws layout, collapses progress, scrolls
    ctx.lastLayout = { plan: refinedPlan, layout: {}, homeLevel: 17 };
    run('revealPlanResults(lastPlan);');
    assert.equal(element('results-section').style.display, 'block');
    assert.equal(ctx.planResultsDeferred, false);
    assert.equal(ctx.pendingPlanScroll, false);
    assert.equal(calls.draw, 1);
    assert.equal(calls.nav, 1);
    assert.equal(calls.stale, 1);
    assert.equal(calls.scroll, 1);
    assert.equal(calls.announce.length, 1);
    assert.equal(element('solve-progress').style.display, 'none');

    // 2. Cancel during deferred run clears deferred state and does NOT claim 'Plan ready'
    run(`hidePlanResults({ scroll: true });
        progress = { runId: planRunId, steps: [{ key: 'plan', label: 'Plan', state: 'running' }] };
        cancelActiveSolve();`);
    assert.equal(ctx.planResultsDeferred, false);
    assert.equal(ctx.pendingPlanScroll, false);
    assert.equal(element('results-section').style.display, 'none');
    assert.equal(element('solve-progress').classList.contains('is-complete'), false);
    assert.doesNotMatch(element('solve-progress').innerHTML, /Plan ready/);

    // 3. Failed plan reveals error immediately
    run(`hidePlanResults({ scroll: true });
        displayPlan({ success: false, error: 'No feasible plan' });`);
    assert.equal(ctx.planResultsDeferred, false);
    assert.equal(element('results-section').style.display, 'block');
    assert.equal(element('error-message').style.display, 'block');
});

test('ensurePlanFor preserves suggested_templates on workshop_route_fallback plans', () => {
    const p = page();
    p.run(`aniimoInput = () => {
            lastStage1Templates = { 25: { catalogId: 'fragrancier', name: 'Fragrancier', abilities: { Dark: 3 }, count: 6 } };
            return { aniimo: 'roster', roster: { members: roster } };
        };
        ensurePlanFor(selectedAniimoSetup(), true);`);
    p.workers[0].onmessage({
        data: {
            ok: true,
            result: JSON.stringify({
                success: true,
                workshop_route_fallback: { success: true, rate_per_second: 10 },
            }),
        },
    });
    assert.equal(p.shown.length, 1);
    assert.equal(p.shown[0].suggested_templates[25].name, 'Fragrancier');
    assert.equal(p.shown[0].workshop_route_fallback.suggested_templates[25].name, 'Fragrancier');
});

test('measuredDispatchOverload triggers refinement and ensurePlanFor allows re-refining the current plan', () => {
    const overloadCode = source.slice(
        source.indexOf('function measuredDispatchOverload('),
        source.indexOf('function haulingRouteBound('),
    );
    const p = page();
    p.run(overloadCode);
    // 1. Worker overloaded by uncharged walking delta (1.00 + 0.1105 > 1.00) is detected.
    const plan = {
        roster_workload: [1.0, 0.5],
        hauling_staffing: [],
        coin_items: [{ status: 'producing', facility: 'Woodworking Bench', item_name: 'rough_lumber', busy_units: 1 }],
    };
    const members = [{ count: 1 }, { count: 2 }];
    const measured = { walking: [[0, 0.1105], [1, -0.02]], delivery: [] };
    const over = p.run(`measuredDispatchOverload(${JSON.stringify(plan)}, ${JSON.stringify(measured)}, ${JSON.stringify(members)})`);
    assert.equal(over.overloaded, true, 'walking overload above member cap is detected');
    assert.equal(over.overloadedIds.has(0), true);
    assert.ok(over.maxExcess > 0.11);

    // 2. freshRelievesOverload recognizes when fresh policy reduces overloaded worker share.
    const oldPol = { 'Woodworking Bench|rough_lumber|Production': [{ member: 0, share: 0.425 }, { member: 1, share: 0.575 }] };
    const freshPol = { 'Woodworking Bench|rough_lumber|Production': [{ member: 0, share: 0.347 }, { member: 1, share: 0.653 }] };
    assert.equal(
        p.run(`freshRelievesOverload(${JSON.stringify(oldPol)}, ${JSON.stringify(freshPol)}, new Set([0]))`),
        true,
        'fresh policy reducing overloaded worker share relieves overload',
    );

    // 3. ensurePlanFor allows refining the current cached plan even without pending_workshop_routes.
    p.run(`const cur = { success: true, rate_per_second: 10 };
        const s = selectedAniimoSetup();
        plansBySetup[s] = cur;
        ensurePlanFor(s, true, cur);`);
    assert.equal(p.workers.length, 1, 'refining the current cached plan must start a refinement solve');
});

test('multi-stage roster phases get owned substitution and rosterWorkload falls back to lastStage1Templates', () => {
    // 1. Multi-stage post-processing must run substituteOwnedInPlan on every phase in st.phases.
    const msBlockStart = source.indexOf('for (const st of parsedMs.stages)');
    const msBlockEnd = source.indexOf('multiStageUi.renderMultiStageResult(parsedMs', msBlockStart);
    assert.ok(msBlockStart > 0 && msBlockEnd > msBlockStart, 'multi-stage stage loop exists');
    const msBlock = source.slice(msBlockStart, msBlockEnd);
    assert.match(msBlock, /Array\.isArray\(st\?\.phases\)/, 'multi-stage loop processes st.phases');
    assert.match(msBlock, /st\.phases\s*=\s*st\.phases\.map\([\s\S]*substituteOwnedInPlan\(/, 'st.phases maps each phase through substituteOwnedInPlan');

    // 2. rosterWorkload falls back to lastStage1Templates when a roster plan omits suggested_templates.
    const rwStart = source.indexOf('function rosterWorkload(plan)');
    const rwEnd = source.indexOf('function rosterCopyShifts(', rwStart);
    const p = page();
    p.run(`roster = [{ count: 1, abilities: { Fire: 4 }, personalities: [], family: null }];
        const RESIDENT_FACILITIES = new Set(['Dewy House']);
        const permanentWorkers = () => [0, 1];
        lastStage1Templates = {
            1: { count: 2, catalogId: 'fragrancier', name: 'Fragrancier', abilities: { Dark: 3, Leisure: 3 }, personalities: ['Instinctive'], family: '1035' },
        };
        ${source.slice(rwStart, rwEnd)}`);
    const out = p.run(`rosterWorkload({ roster_workload: [1, 1], staffing: [], coin_items: [] })`);
    assert.equal(out.members[1].catalogId, 'fragrancier');
    assert.equal(out.members[1].abilities.Leisure, 3);
    assert.equal(out.members[1].assumed, true);
});
