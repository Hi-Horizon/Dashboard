// ─── ROUTE COMPARISON ────────────────────────────────────────────────────────
// For races where the team picks its own route: every route option (see the
// "Route options" list in viewer.html) is planned from the start line with the
// same values, so the options can be compared side by side before the race.
//
// The values are those of the manual calculation (SoC, speed, SoC decay, solar
// and motor power), taken as the situation at the start line at the start
// time typed here. Each option gets its own race context (S.contextForRoute):
// its own laps or duration, zones and rules, with the boat model, zone powers,
// last-lap margin and forecast of the website. Every solver runs on each
// option; the table shows the one picked.
//
// No ranking: what counts as better depends on the race's rules.

window.Strategy = window.Strategy || {};

(function (S) {
    const KEY = 'strategy.compare';
    const PREFERRED = ['power-scale', 'power-model', 'motor-soc', 'soc-per-km'];
    const saved = Object.assign({ startClock: '11:00', solverId: null },
        (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } })());
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(saved)); } catch { /* ignore */ } };
    const $ = id => document.getElementById(id);
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    let rows = null;           // [{ option, ctx, results, error }] of the last comparison
    let stale = false;         // options or values changed since

    function build() {
        const el = $('route-compare');
        if (!el) return;
        el.innerHTML = `
            <legend>Compare route options <em>(every option planned from the start, with the values above)</em></legend>
            <div class="manual-inputs">
                <label class="st-field">Start time <em>hh:mm</em>
                    <input type="text" id="rc-start" size="6"></label>
                <label class="st-field">Solver
                    <select id="rc-solver"></select></label>
                <button type="button" id="rc-run">Compare</button>
            </div>
            <div id="rc-status" class="st-small"></div>
            <div style="overflow-x:auto"><table id="rc-table" class="st-table"></table></div>`;
        $('rc-start').value = saved.startClock;
        $('rc-start').onchange = e => {
            if (!/^\d{1,2}:\d{2}$/.test(e.target.value.trim())) { e.target.value = saved.startClock; return; }
            saved.startClock = e.target.value.trim(); save(); run();
        };
        $('rc-solver').onchange = e => { saved.solverId = e.target.value; save(); render(); };
        $('rc-run').onclick = run;
        fillSolvers();
        render();
    }

    function fillSolvers() {
        const sel = $('rc-solver');
        if (!sel) return;
        const solvers = S.getSolvers().filter(s => s.id !== 'example-fixed-power');
        sel.innerHTML = '<option value="">automatic (S4, S2, S3, S1)</option>' +
            solvers.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
        sel.value = solvers.some(s => s.id === saved.solverId) ? saved.solverId : '';
    }

    // Plan every option from the start line
    function run() {
        const opts = S.getRouteOptions ? S.getRouteOptions() : { list: [] };
        if (!opts.list.length) { rows = null; render(); return; }
        const t0 = performance.now();
        const clockTimeS = S.parseClock(saved.startClock);
        const live = S.getContext(), liveRoute = S.getRouteData();
        rows = opts.list.map(option => {
            try {
                const route = JSON.parse(JSON.stringify(option.route));
                const ctx = S.contextForRoute(route);
                // The selected route: use the rules as set in "Race rules" (they may differ from the file)
                if (option.id === opts.selectedId && live && liveRoute) {
                    ctx.finishAfterTimeEnds = live.finishAfterTimeEnds;
                    ctx.tieBreaker = live.tieBreaker;
                }
                const state = S.makeRaceState(ctx, { elapsedS: 0, distanceCoveredM: 0, clockTimeS,
                                                     measurements: S.manualMeasurements() });
                return { option, ctx, results: S.runAllSolvers(ctx, state, {}) };
            } catch (err) {
                return { option, error: err.message };
            }
        });
        stale = false;
        listSig = opts.list.map(o => o.id + o.name + JSON.stringify(o.route).length).join('|');
        render(performance.now() - t0);
    }

    function pick(results) {
        const ok = results.filter(r => r.status === 'ok' && r.raw && r.raw.race);
        if (saved.solverId) return results.find(r => r.id === saved.solverId) || null;
        return PREFERRED.map(id => ok.find(r => r.id === id)).find(Boolean) || null;
    }

    const clock = t => isFinite(t) ? S.formatDuration((S.parseClock(saved.startClock) + t) % 86400).padStart(8, '0') : '–';
    const kmTxt = m => (m / 1000).toFixed(2) + ' km';
    const laps = n => `${n} lap${n === 1 ? '' : 's'}`;

    // The planned result in words, depending on the race type and rules
    function resultText(race, plan, ctx) {
        const finT = race.finishS;                 // from the start (elapsed 0)
        switch (race.kind) {
            case 'tt': return finT !== null ? `Finish ${clock(finT)} (${S.formatDuration(finT)})` : 'Finish not reached';
            case 'A': return `${laps(race.laps)} · last lap starts ${clock(plan.lastLapStartT)}` +
                (finT !== null ? ` · finish ${clock(finT)}` : '');
            case 'B1': return `${laps(race.laps)} · last one done ${clock(finT)}`;
            case 'B2': return `${laps(race.laps)} + ${kmTxt(race.extraM)} when the time is up`;
            default: return '';
        }
    }

    function rulesText(ctx) {
        if (ctx.raceType === 'timetrial') return `Time trial, ${ctx.totalLaps} × ${kmTxt(ctx.lapDistanceM)}`;
        const rule = ctx.finishAfterTimeEnds ? 'last lap may end after the time'
            : ctx.tieBreaker === 'lastLapDistance' ? 'counts the distance into the last lap' : 'counts the finish time of the last lap';
        return `Endurance ${S.formatDuration(ctx.durationS)}, lap ${kmTxt(ctx.lapDistanceM)}, ${rule}`;
    }

    function render(ms) {
        const table = $('rc-table');
        if (!table) return;
        const opts = S.getRouteOptions ? S.getRouteOptions() : { list: [] };
        if (opts.list.length < 2) {
            table.innerHTML = '';
            $('rc-status').textContent = 'Load two or more routes (several files at once with “Load route(s)”) to compare them.';
            return;
        }
        if (!rows) { table.innerHTML = ''; renderStatus(); return; }
        table.innerHTML = '<tr><th>Route</th><th>Planned result</th><th>Distance</th><th>Start speed</th>' +
            '<th>Average</th><th>End SoC</th></tr>' + rows.map(row => {
            const sel = row.option.id === opts.selectedId;
            const name = `<b>${esc(row.option.name)}</b>${sel ? ' <em class="st-small">(selected)</em>' : ''}`;
            if (row.error) return `<tr><td>${name}</td><td colspan="5">cannot plan: ${esc(row.error)}</td></tr>`;
            const sub = `<div class="st-small">${esc(rulesText(row.ctx))}${row.ctx.forecast ? '' : ' · no forecast for this place'}</div>`;
            const r = pick(row.results);
            if (!r) return `<tr><td>${name}${sub}</td><td colspan="5">No solver has a result.</td></tr>`;
            const by = saved.solverId ? '' : `<div class="st-small">${esc(r.name)}</div>`;
            if (r.status !== 'ok') {
                const why = r.status === 'missing' ? `needs: ${r.missing.join(', ')}` : r.error;
                return `<tr class="st-off"><td>${name}${sub}</td><td colspan="5">${esc(r.name)}: ${esc(why)}</td></tr>`;
            }
            const race = r.raw.race, plan = r.raw.plan;
            if (!race || !plan) return `<tr><td>${name}${sub}</td><td colspan="5">${esc(r.info || 'No plan.')}${by}</td></tr>`;
            const pts = plan.points, last = pts[pts.length - 1];
            const avg = last && last.t > 0 && isFinite(last.t) ? S.msToKmh(plan.endM / last.t).toFixed(1) + ' km/h' : '–';
            return `<tr><td>${name}${sub}</td>` +
                `<td>${esc(resultText(race, plan, row.ctx))}${r.info ? `<div class="st-small">${esc(r.info)}</div>` : ''}${by}</td>` +
                `<td>${kmTxt(plan.endM)}</td>` +
                `<td>${r.targetSpeedMs !== null ? S.msToKmh(r.targetSpeedMs).toFixed(1) + ' km/h' : '–'}</td>` +
                `<td>${avg}</td>` +
                `<td>${last ? (last.s * 100).toFixed(1) + ' %' : '–'}</td></tr>`;
        }).join('');
        renderStatus(ms);
    }

    function renderStatus(ms) {
        const el = $('rc-status');
        if (!el) return;
        const m = S.manualMeasurements();
        const parts = [`From the start line at ${esc(saved.startClock)} with SoC ${(m.soc * 100).toFixed(0)} %, ` +
            `${S.msToKmh(m.velocityMs).toFixed(1)} km/h, decay ${S.fmt.pctH(m.socPerHour)}, ` +
            `solar ${m.solarPowerW.toFixed(0)} W` + (m.motorPowerW ? `, motor ${m.motorPowerW.toFixed(0)} W` : '') +
            ' (the manual calculation’s values).'];
        if (!rows) parts.push('Press Compare.');
        else if (stale) parts.push('<b>Values or options changed: press Compare again.</b>');
        else if (ms !== undefined) parts.push(`Planned in ${ms.toFixed(0)} ms.`);
        el.innerHTML = parts.join(' ');
    }

    // Hooks from viewer.html and strategyUI.js
    S.buildRouteCompare = build;
    let listSig = null;
    S.onRouteOptionsChanged = () => {
        const list = S.getRouteOptions().list;
        const sig = list.map(o => o.id + o.name + JSON.stringify(o.route).length).join('|');
        if (rows && sig !== listSig) stale = true;      // not for a change of selection only
        listSig = sig;
        if (S.refreshZoneSettings) S.refreshZoneSettings();   // zone speeds of every option
        render();
    };
    S.compareOutdated = () => { if (rows) { stale = true; renderStatus(); } };
    S.showRouteCompare = () => {
        const el = $('route-compare');
        if (!el) return;
        run();
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };

    document.addEventListener('DOMContentLoaded', () => {
        // Any setting changed (manual values, boat model, zone powers, rules): the table is out of date
        const settings = $('strategy-sim');
        const mark = e => { if (rows && !e.target.closest('#route-compare')) { stale = true; renderStatus(); } };
        if (settings) { settings.addEventListener('input', mark); settings.addEventListener('change', mark); }
        const prev = S.onSolversChanged;
        S.onSolversChanged = () => { if (prev) prev(); fillSolvers(); };
    });
})(window.Strategy);
