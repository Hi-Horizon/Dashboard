// ─── RACE INPUT: MANUAL DATA FROM THE BOAT ───────────────────────────────────
// When telemetry fails, someone types the boat's numbers in by hand here.
// Every entry goes into a log (kept in localStorage, so a page reload
// during the race loses nothing). The solvers run on:
//   - the newest value of each measurement (a field that was not typed in = not in
//     this entry; it shows the previous value in grey, which stays in use)
//   - SoC decay per hour: the value typed in, or worked out from the last two SoC
//     entries; the SoC per km follows from it with the speed at that time
//   - at every calculation (optional): the position moved on at the reported speed
//     (slower in speed zones) and the SoC lowered with the SoC per km
//
// Uses the hooks from strategyUI.js: S.liveProvider, S.onLive, S.onMapPosition.

window.Strategy = window.Strategy || {};

(function (S) {
    const KEY = 'strategy.raceInput';
    const STALE_MIN = 10;              // warn when the last entry is older than this
    const MIN_DECAY_S = 120;           // auto decay needs at least this much time …
    const MIN_DECAY_M = 300;           // … and distance between entries
    // S4 first: it measures both powers and does not need the (slow, coarse) SoC decay
    const PREFERRED = ['power-scale', 'power-model', 'motor-soc', 'soc-per-km'];

    const FIELDS = [
        { key: 'soc',         label: 'SoC',       unit: '%',    step: 1,   in: x => x / 100, out: x => (x * 100).toFixed(1) },
        { key: 'velocityMs',  label: 'Speed',     unit: 'km/h', step: 0.5, in: x => x / 3.6, out: x => (x * 3.6).toFixed(1) },
        { key: 'motorPowerW', label: 'Motor',     unit: 'W',    step: 10,  in: x => x,       out: x => x.toFixed(0) },
        { key: 'solarPowerW', label: 'Solar',     unit: 'W',    step: 10,  in: x => x,       out: x => x.toFixed(0) },
        { key: 'socPerHour',  label: 'SoC decay', unit: '%/h',  step: 1,   in: x => x / 100, out: x => (x * 100).toFixed(1) },
    ];
    const FIELD = Object.fromEntries(FIELDS.map(f => [f.key, f]));

    const saved = Object.assign(
        { log: [], mapPos: null, source: 'manual', estimate: true, adviceSolver: null, open: true },
        (() => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch { return {}; } })());
    if (saved.source === 'phone') saved.source = 'manual';     // the old name
    // Entries from when the decay was given per km (convert with the speed of then) or per second
    (() => {
        let v = null;
        saved.log.slice().sort((a, b) => a.atMs - b.atMs).forEach(e => {
            v = e.values.velocityMs ?? v;
            const x = e.values;
            if (!('socPerHour' in x)) {
                if ('socPerS' in x) x.socPerHour = x.socPerS * 3600;
                else if ('socPerKm' in x && v !== null) x.socPerHour = x.socPerKm * v * 3.6;
            }
            delete x.socPerS;
            delete x.socPerKm;
        });
    })();
    const save = () => localStorage.setItem(KEY, JSON.stringify(saved));

    const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const hhmm = ms => new Date(ms).toTimeString().slice(0, 5);
    const ago = ms => {
        const min = Math.round((Date.now() - ms) / 60000);
        return min < 1 ? 'just now' : min < 90 ? `${min} min ago` : `${(min / 60).toFixed(1)} h ago`;
    };
    const $ = id => document.getElementById(id);

    let lastResults = [], lastState = null;

    // ════════════════════════════════════════════════════════════════════════
    //  What the solvers get
    // ════════════════════════════════════════════════════════════════════════
    const sortedLog = () => saved.log.slice().sort((a, b) => a.atMs - b.atMs);

    // Newest value of every measurement: { key: { value, atMs, distM } }
    function latestValues() {
        const out = {};
        sortedLog().forEach(e => Object.entries(e.values).forEach(([k, v]) => { out[k] = { value: v, atMs: e.atMs, distM: e.distM }; }));
        return out;
    }

    // SoC decay from the last two entries with a SoC, at least MIN_DECAY_S and MIN_DECAY_M apart.
    // vMs: the average speed between them, to turn it into SoC per km
    function autoDecay() {
        const withSoc = sortedLog().filter(e => 'soc' in e.values);
        if (withSoc.length < 2) return null;
        const b = withSoc[withSoc.length - 1];
        for (let i = withSoc.length - 2; i >= 0; i--) {
            const a = withSoc[i], dt = (b.atMs - a.atMs) / 1000;
            if (dt >= MIN_DECAY_S && b.distM - a.distM >= MIN_DECAY_M) return { value: (a.values.soc - b.values.soc) / dt * 3600, dt, vMs: (b.distM - a.distM) / dt, atMs: b.atMs, midMs: (a.atMs + b.atMs) / 2 };
        }
        return null;
    }

    // Decay in use: typed in, unless the auto value is based on newer entries.
    // atMs: the time it stands for (auto: halfway between its two entries)
    // vMs: the speed at that time (typed in: the newest speed known then)
    function decayInUse(latest) {
        const rep = latest.socPerHour, auto = autoDecay();
        const newestV = latest.velocityMs ? latest.velocityMs.value : null;
        const speedAt = ms => {
            const e = sortedLog().filter(x => 'velocityMs' in x.values && x.atMs <= ms).pop();
            return e ? e.values.velocityMs : newestV;
        };
        if (rep && (!auto || rep.atMs >= auto.atMs)) return { value: rep.value, source: 'manual', atMs: rep.atMs, vMs: speedAt(rep.atMs) };
        if (auto) return { value: auto.value, source: `from SoC entries over ${Math.round(auto.dt / 60)} min`, atMs: auto.midMs, vMs: auto.vMs > 0.3 ? auto.vMs : speedAt(auto.atMs) };
        return null;
    }

    // The newest known position { distM, atMs }: the boat placed on the map (or a lap /
    // checkpoint set by hand) since the last entry, else the last entry
    const positionRef = last => saved.mapPos && saved.mapPos.atMs >= last.enteredMs ? saved.mapPos : last;

    // Position at time atMs (default: the last calculation), moved on from the last known one at the
    // reported speed (zones slower)
    function estimatePosition(ctx, ref, v, atMs = S.getCalcMs()) {
        let m = ref.distM;
        if (!saved.estimate || !v) return { m, movedM: 0 };
        let t = Math.max(0, (atMs - ref.atMs) / 1000);
        const end = ctx.raceType === 'timetrial' ? ctx.totalDistanceM : Infinity;
        while (t > 0 && m < end) {
            const dt = Math.min(5, t), lim = ctx.speedLimitAt(m);
            m += Math.min(v, lim ?? Infinity) * dt;
            t -= dt;
        }
        m = Math.min(m, end);
        return { m, movedM: m - ref.distM };
    }

    // The full picture used by the solvers and shown in the panel
    function current() {
        const ctx = S.getContext();
        if (!ctx || !saved.log.length) return null;
        const log = sortedLog(), last = log[log.length - 1];
        const latest = latestValues();
        const decay = decayInUse(latest);
        const v = latest.velocityMs ? latest.velocityMs.value : null;
        const pos = estimatePosition(ctx, positionRef(last), v);
        const meas = {}, agesS = {};
        const age = ms => Math.max(0, (S.getCalcMs() - ms) / 1000);
        Object.entries(latest).forEach(([k, x]) => { meas[k] = x.value; agesS[k] = age(x.atMs); });
        if (decay) {
            meas.socPerHour = decay.value;
            agesS.socPerHour = age(decay.atMs);
            if (decay.vMs) meas.decayVelocityMs = decay.vMs;
        }
        let socEst = null;
        if (latest.soc && saved.estimate && decay) {
            const perKm = decay.vMs ? S.socPerKm(decay.value, decay.vMs) : null;
            socEst = Math.min(1, Math.max(0, latest.soc.value - (perKm !== null
                ? perKm * Math.max(0, pos.m - latest.soc.distM) / 1000             // per km: also about right in slow zones
                : decay.value * age(latest.soc.atMs) / 3600)));
            meas.soc = socEst;
        }
        return { ctx, last, latest, decay, pos, socEst, measurements: meas, agesS };
    }

    S.liveProvider = () => {
        if (saved.source !== 'manual') return null;
        const c = current();
        return c ? { distanceCoveredM: c.pos.m, measurements: c.measurements, agesS: c.agesS } : null;
    };

    // ════════════════════════════════════════════════════════════════════════
    //  Panel
    // ════════════════════════════════════════════════════════════════════════
    function build() {
        const el = $('race-input');
        if (!el) return;
        el.innerHTML = `
            <div class="ri-head">
                <h3>🏁 Race panel</h3>
                <select id="ri-source" title="Where the solvers get their data from">
                    <option value="manual">Manual</option>
                    <option value="telemetry">Telemetry</option>
                </select>
            </div>
            <div class="ri-clock" id="ri-clock-row">
                <span>Race clock <b id="ri-clock">not started</b> · left <b data-time-left></b></span>
                <label>start <input type="time" id="ri-start" step="1"></label>
                <button type="button" id="ri-start-now" class="cp-btn">Start now</button>
                <button type="button" id="ri-clock-reset" class="cp-btn">Reset</button>
            </div>
            <div id="ri-noroute" class="st-small">Load a route first.</div>
            <form id="ri-form" autocomplete="off" novalidate>
                <div class="ri-section" id="ri-values-head">Values <span class="st-small">(grey = already used; type over what is new)</span></div>
                <div class="ri-grid">
                    ${FIELDS.map(f => `
                        <label class="ri-field">
                            <span>${f.label} <em>${f.unit}</em></span>
                            <input type="number" inputmode="decimal" step="${f.step}" data-ri="${f.key}">
                            <small id="ri-last-${f.key}"></small>
                        </label>`).join('')}
                    <label class="ri-field">
                        <span>Measured <em>min ago</em></span>
                        <input type="number" id="ri-ago" min="0" step="1" value="0">
                        <small>age of these values</small>
                    </label>
                </div>
                <button type="submit" class="ri-submit">Use these values ⏎</button>
                <div id="ri-flash" class="ri-warn"></div>
            </form>
            <div id="ri-advice" class="ri-advice"></div>
            <div class="ri-sun">Sun for the rest of the race
                <span class="ri-seg"><button type="button" data-sun="forecast" title="The solar power follows the irradiance forecast">Forecast</button><button
                    type="button" data-sun="constant" title="The solar power stays as it is now">Constant</button></span>
                <span id="ri-sun-note" class="st-small"></span>
            </div>
            <details open class="ri-details"><summary>Plan to read out
                <button type="button" id="ri-plan-copy" class="cp-btn" title="Copy the plan as text">Copy</button></summary>
                <div id="ri-plan" class="ri-plan"></div>
            </details>
            <details open class="ri-details" id="ri-laps-box"><summary>Laps</summary>
                <div id="ri-laps" class="ri-laps"></div>
                <div id="ri-laps-note" class="st-small"></div>
            </details>
            <details open class="ri-details" id="ri-timing-box"><summary>Timing markers</summary>
                <div id="ri-timing" class="ri-laps"></div>
                <div id="ri-timing-note" class="st-small"></div>
            </details>
            <div id="ri-pos-box">
                <div class="ri-section">Position <span id="ri-pos-state" class="st-small"></span></div>
                <div id="ri-pos" class="ri-posline"></div>
                <div class="st-small">Click on the map to place the boat. Lap and checkpoints: see Route Info.</div>
            </div>
            <div class="ri-mapmode">Map click:
                <label><input type="radio" name="ri-mapmode" value="boat"> place the boat</label>
                <label><input type="radio" name="ri-mapmode" value="eta"> ⏱ arrival time</label>
                <span class="st-small">(right-click: always the arrival time)</span>
            </div>
            <label class="st-check"><input type="checkbox" id="ri-estimate"> At every calculation: first move the boat on from the last known place at the reported speed, and lower the SoC with the decay per km</label>
            <details open class="ri-details"><summary>Charts</summary>
                <canvas id="ri-chart-soc" class="ri-chart"></canvas>
                <canvas id="ri-chart-speed" class="ri-chart"></canvas>
                <canvas id="ri-chart-solar" class="ri-chart"></canvas>
                <div id="ri-solar-note" class="st-small"></div>
                <div class="st-small">Dots: manual · thin line: telemetry · dashed: the plan from now (advice solver).</div>
            </details>
            <details open class="ri-details"><summary>All solvers</summary><table id="ri-solvers" class="st-table"></table></details>
            <details class="ri-details"><summary id="ri-log-title">Manual entries</summary>
                <table id="ri-log" class="st-table ri-log"></table>
                <div class="ri-actions">
                    <button type="button" id="ri-export" class="cp-btn">Export CSV</button>
                    <button type="button" id="ri-new" class="cp-btn">New race (clear log &amp; clock)</button>
                </div>
            </details>`;

        document.querySelectorAll('[name="ri-mapmode"]').forEach(r => {
            r.checked = r.value === (saved.mapMode || 'boat');
            r.onchange = () => { saved.mapMode = r.value; save(); };
        });
        $('ri-plan-copy').onclick = e => {
            e.preventDefault();
            const txt = planText();
            if (navigator.clipboard) navigator.clipboard.writeText(txt).then(() => flash('Plan copied.'), () => flash('Copy failed.'));
        };
        $('ri-source').value = saved.source;
        $('ri-source').onchange = e => { saved.source = e.target.value; save(); S.refreshLive(); };
        $('ri-estimate').checked = saved.estimate;
        $('ri-estimate').onchange = e => { saved.estimate = e.target.checked; save(); S.refreshLive(); };
        $('ri-start-now').onclick = () => S.setRaceStartMs(Date.now());
        $('ri-clock-reset').onclick = () => S.resetRaceClock();
        $('ri-start').onchange = e => {
            const [h, m, s] = e.target.value.split(':').map(Number);
            if (isNaN(h)) return;
            const d = new Date(); d.setHours(h, m || 0, s || 0, 0);
            S.setRaceStartMs(d.getTime());
        };
        // A field counts as new once it is typed in; until then it shows the last used value in grey
        document.querySelectorAll('[data-ri]').forEach(inp => {
            inp.oninput = () => { setEdited(inp, inp.value !== ''); };
            inp.onfocus = () => inp.select();
            inp.onblur = () => renderLastValues(current());     // left empty: the last value comes back
        });
        $('ri-form').onsubmit = e => { e.preventDefault(); submit(); };
        el.querySelectorAll('[data-sun]').forEach(b => b.onclick = () => S.setSolarMode(b.dataset.sun));
        $('ri-export').onclick = exportCsv;
        $('ri-new').onclick = () => {
            if (!confirm(`Start a new race? This clears the manual entries${S.usesRaceClock() ? ' and the race clock' : ''}.`)) return;
            saved.log = []; saved.history = []; saved.mapPos = null; save();
            S.resetRaceClock();
            if (S.onNewRace) S.onNewRace();
        };
        setOpen(saved.open);
        render();
    }

    function setOpen(open) {
        saved.open = open; save();
        const el = $('race-input');
        if (el) el.style.display = open ? '' : 'none';
        const btn = $('race-input-toggle');
        if (btn) btn.classList.toggle('active', open);
    }
    S.toggleRaceInput = () => setOpen(!saved.open);

    // Where the boat is, as used by the solvers (and shown on the map)
    function renderPosState() {
        const ctx = S.getContext(), c = current();
        const m = c ? c.pos.m : lastState ? lastState.distanceCoveredM : 0;
        if (!ctx) return;
        let { lap, inLapM } = S.lapOf(ctx, m);
        if (ctx.raceType === 'timetrial' && lap > ctx.totalLaps) { lap = ctx.totalLaps; inLapM = ctx.lapDistanceM; }
        $('ri-pos').innerHTML = `Lap <b>${lap}</b>${ctx.raceType === 'timetrial' ? ` of ${ctx.totalLaps}` : ''} · ` +
            `<b>${(inLapM / 1000).toFixed(2)} km</b> into the lap · ${(m / 1000).toFixed(2)} km in total` +
            (ctx.speedLimitAt(m) !== null ? ` · <b>limit ${S.fmt.kmh(ctx.speedLimitAt(m))}</b>` : '');
        $('ri-pos-state').innerHTML = c && c.pos.movedM > 1
            ? `estimated: ${(c.pos.movedM / 1000).toFixed(2)} km on since the last known position` : 'from the map';
    }

    function setEdited(inp, edited) {
        if (edited) inp.dataset.edited = '1'; else delete inp.dataset.edited;
        inp.classList.toggle('ri-used', !edited);
    }

    // Only the values the chosen solver uses. "Automatic" shows them all: more values can
    // make another solver the best one. A second output ("id/…") uses its solver's values.
    function renderFields() {
        const id = saved.adviceSolver ? saved.adviceSolver.split('/')[0] : null;
        const def = S.getSolvers().find(s => s.id === id), uses = k => !def || def.requires.includes(k);
        document.querySelectorAll('[data-ri]').forEach(inp => {
            const show = uses(inp.dataset.ri);
            inp.closest('.ri-field').style.display = show ? '' : 'none';
            if (!show && inp.dataset.edited) setEdited(inp, false);      // never save a value that is not visible
        });
        const any = FIELDS.some(f => uses(f.key));
        $('ri-ago').closest('.ri-field').style.display = any ? '' : 'none';
        $('ri-values-head').style.display = any ? '' : 'none';
    }

    // ── Submit an entry ──
    function submit() {
        const ctx = S.getContext();
        if (!ctx) return;
        const values = {};
        document.querySelectorAll('[data-ri]').forEach(inp => {
            const x = parseFloat(inp.value);
            if (inp.dataset.edited && !isNaN(x)) values[inp.dataset.ri] = FIELD[inp.dataset.ri].in(x);
        });
        const agoMin = Math.max(0, parseFloat($('ri-ago').value) || 0);
        const c = current();
        if (!Object.keys(values).length) {
            if (!c) { flash('Type a value first.'); return; }
            S.refreshLive();
            flash('No new values: calculated again with the last ones.');
            return;
        }
        const atMs = Date.now() - agoMin * 60000;
        // Where the boat was when it measured (the values can be a few minutes old).
        // Placed on the map since the last entry: that is where it measured.
        let distM = lastState ? lastState.distanceCoveredM : 0;
        const v = c && c.latest.velocityMs ? c.latest.velocityMs.value : null;
        const placed = saved.mapPos && (!c || positionRef(c.last) === saved.mapPos) ? saved.mapPos : null;
        if (placed) distM = estimatePosition(ctx, placed, v, atMs).m;
        else if (c) distM = estimatePosition(ctx, atMs >= c.last.atMs ? c.last : sortedLog().filter(e => e.atMs <= atMs).pop() || c.last, v, atMs).m;
        const entry = { id: Date.now(), atMs, enteredMs: Date.now(), distM, values };
        saved.log.push(entry);
        saved.mapPos = null;                     // now part of the entry
        save();
        document.querySelectorAll('[data-ri]').forEach(inp => setEdited(inp, false));      // the numbers stay, in grey
        $('ri-ago').value = 0;
        if (saved.source !== 'manual') flash('Saved, but the solvers use telemetry: switch the source to "Manual".');
        S.refreshLive();                         // runs the solvers → onLive → render
        const r = adviceResult();                // remember what we told the boat
        if (r && r.status === 'ok') {
            entry.advice = { solverId: r.id, speedMs: r.targetSpeedMs, motorW: motorOf(r),
                             inZone: !!(lastState && lastState.speedLimitNowMs !== null) };
            save();
            renderLog();
        }
        document.querySelector('[data-ri="soc"]').focus();
    }

    function flash(text) {
        const el = $('ri-flash');
        el.textContent = text;
        clearTimeout(flash.timer);
        flash.timer = setTimeout(() => { el.textContent = ''; }, 4000);
    }

    // ── Advice ──
    const motorOf = r => r.targetPowerW === null ? null : Math.max(0, r.targetPowerW);

    function adviceResult() {
        const ok = lastResults.filter(r => r.status === 'ok');
        return lastResults.find(r => r.id === saved.adviceSolver)
            || PREFERRED.map(id => ok.find(r => r.id === id)).find(Boolean)
            || ok[0] || null;
    }

    function renderAdvice() {
        const el = $('ri-advice');
        const r = adviceResult();
        const c = current();
        let body;
        if (!r) body = '<div class="ri-big">–</div><div class="st-small">No solver has a result yet.</div>';
        else if (r.status !== 'ok') body = `<div class="ri-big">–</div><div class="ri-warn">${esc(r.status === 'missing' ? 'Needs: ' + r.missing.join(', ') : r.error)}</div>`;
        else {
            const motor = motorOf(r);
            const fin = r.predictedFinishS !== null && lastState
                ? S.formatFinish(lastState.clockTimeS, r.predictedFinishS - lastState.elapsedS) : null;
            body = `
                <div class="ri-big">
                    <span>${r.targetSpeedMs !== null ? (r.targetSpeedMs * 3.6).toFixed(1) : '–'} <em>km/h</em></span>
                    <span>${motor !== null ? motor.toFixed(0) : '–'} <em>W motor</em></span>
                </div>
                ${r.info ? `<div class="ri-info">${esc(r.info)}</div>` : ''}
                <div class="st-small">
                    ${r.predictedEndSoc !== null ? `End SoC like now: <b>${(r.predictedEndSoc * 100).toFixed(1)} %</b>` : ''}
                    ${fin ? ` · finish like now: <b>${esc(fin)}</b>` : ''}
                    ${r.speedFromModel || r.powerFromModel ? ' · <em>partly from the boat model</em>' : ''}
                </div>`;
        }
        let stale = '';
        if (c && saved.source === 'manual') {
            const min = (Date.now() - c.last.atMs) / 60000;
            if (min > STALE_MIN) stale = `<div class="ri-warn">Last entry ${ago(c.last.atMs)}: ask the boat for new numbers.</div>`;
        }
        // The dropdown is only rebuilt when its options change (it would close otherwise)
        let sel = $('ri-advice-solver');
        if (!sel) {
            el.innerHTML = '<div class="ri-advice-head">Calculated: <select id="ri-advice-solver"></select></div><div id="ri-advice-miss" class="st-small"></div><div id="ri-advice-body"></div>';
            sel = $('ri-advice-solver');
            sel.onchange = e => { saved.adviceSolver = e.target.value || null; save(); render(); };
        }
        const auto = !lastResults.some(x => x.id === saved.adviceSolver);
        const options = `<option value="">Automatic${auto && r ? `: ${esc(r.name)}` : ' (best with the known values)'}</option>` + lastResults.map(x => `<option value="${x.id}">${esc(x.name)}${x.status === 'ok' ? '' : ' (no result)'}</option>`).join('');
        if (sel.dataset.options !== options) { sel.innerHTML = options; sel.dataset.options = options; }
        if (document.activeElement !== sel || sel.selectedIndex < 0) sel.value = auto ? '' : saved.adviceSolver;
        renderFields();
        $('ri-advice-miss').textContent = r ? r.canMiss : '';
        const cc = S.chargeCheck(lastState);
        const rule = !cc ? '' : `<div class="st-small">Rule of thumb then: ${cc.leftPct.toFixed(1)} % of the ${cc.byTime ? 'time' : 'distance'} left` +
            `${cc.socPct === null ? '' : `, battery ${cc.socPct.toFixed(1)} %`} · ${cc.verdict}</div>`;
        const calc = `<div class="st-small">At ${new Date(S.getCalcMs()).toTimeString().slice(0, 8)}</div>`;
        $('ri-advice-body').innerHTML = body + calc + rule + stale;
    }

    function renderSolvers() {
        $('ri-solvers').innerHTML = '<tr><th>Solver</th><th>Speed</th><th>Motor</th></tr>' + lastResults.map(r => {
            const dot = r.parentId ? '↳ ' : `<span class="st-dot" style="background:${S.solverColor(r.id)}"></span>`;
            const name = r.parentId ? r.label : r.name;
            if (r.status !== 'ok') return `<tr class="st-off"><td>${dot}${esc(name)}</td><td colspan="2">${esc(r.status === 'missing' ? 'needs ' + r.missing.join(', ') : 'error')}</td></tr>`;
            const m = motorOf(r);
            return `<tr><td>${dot}${esc(name)}${r.info ? `<div class="st-info">${esc(r.info)}</div>` : ''}</td>
                <td>${r.targetSpeedMs !== null ? (r.targetSpeedMs * 3.6).toFixed(1) + ' km/h' : '–'}</td>
                <td>${m !== null ? m.toFixed(0) + ' W' : '–'}</td></tr>`;
        }).join('');
    }

    function renderLastValues(c) {
        FIELDS.forEach(f => {
            const el = $(`ri-last-${f.key}`), inp = document.querySelector(`[data-ri="${f.key}"]`);
            const x = c && c.latest[f.key];
            let txt = x ? `last ${f.out(x.value)} · ${ago(x.atMs)}` : 'not known';
            if (f.key === 'soc' && c && c.socEst !== null && x) txt += ` · now ≈ ${f.out(c.socEst)}`;
            if (f.key === 'solarPowerW' && x && c.ctx.forecast) {
                const eff = S.panelEfficiency(c.ctx.boat, x.value, c.ctx.forecast.at(x.atMs));
                if (eff !== null) txt += ` · panels ${(eff * 100).toFixed(1)} %`;
            }
            if (f.key === 'socPerHour' && c && c.decay) {
                const perKm = c.decay.vMs ? S.socPerKm(c.decay.value, c.decay.vMs) : null;
                txt = `using ${f.out(c.decay.value)} (${c.decay.source})` + (perKm !== null ? ` = ${S.fmt.pctKm(perKm)} at ${S.fmt.kmh(c.decay.vMs)}` : ' · needs a speed for %/km');
            }
            el.textContent = txt;
            if (!inp.dataset.edited && (document.activeElement !== inp || inp.value !== '')) {
                const v = x ? String(+(x.value / f.in(1)).toFixed(3)) : '';
                if (inp.value !== v) inp.value = v;
                setEdited(inp, false);
            }
        });
    }

    let logSig = null;
    function renderLog() {
        const sig = JSON.stringify(saved.log);
        if (sig === logSig) return;
        logSig = sig;
        const log = sortedLog().reverse();
        $('ri-log-title').textContent = `Manual entries (${log.length})`;
        const cell = (e, k) => k in e.values ? FIELD[k].out(e.values[k]) : '';
        $('ri-log').innerHTML = '<tr><th>Time</th><th>km</th><th>SoC</th><th>km/h</th><th>Motor</th><th>Solar</th><th>%/h</th><th>Advice</th><th></th></tr>' +
            log.map(e => `<tr>
                <td>${hhmm(e.atMs)}</td><td>${(e.distM / 1000).toFixed(2)}</td>
                <td>${cell(e, 'soc')}</td><td>${cell(e, 'velocityMs')}</td><td>${cell(e, 'motorPowerW')}</td>
                <td>${cell(e, 'solarPowerW')}</td><td>${cell(e, 'socPerHour')}</td>
                <td>${e.advice ? `${e.advice.speedMs !== null ? (e.advice.speedMs * 3.6).toFixed(1) : '–'} km/h, ${e.advice.motorW !== null ? e.advice.motorW.toFixed(0) : '–'} W${e.advice.inZone ? ' (zone)' : ''}` : ''}</td>
                <td><button type="button" class="ri-del" data-del="${e.id}" title="Delete this entry">✕</button></td></tr>`).join('');
        document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => {
            const e = saved.log.find(x => String(x.id) === b.dataset.del);
            if (!e || !confirm(`Delete the entry of ${hhmm(e.atMs)}?`)) return;
            saved.log = saved.log.filter(x => x !== e);
            save();
            S.refreshLive();
        });
    }

    function renderClock() {
        $('ri-clock-row').style.display = S.usesRaceClock() ? '' : 'none';
        const start = S.getRaceStartMs();
        $('ri-clock').textContent = start === null ? 'not started' : S.formatDuration(Math.max(0, (Date.now() - start) / 1000));
        const inp = $('ri-start');
        if (document.activeElement !== inp) inp.value = start === null ? '' : new Date(start).toTimeString().slice(0, 8);
    }

    function render() {
        if (!$('race-input')) return;
        const ctx = S.getContext();
        $('ri-noroute').style.display = ctx ? 'none' : '';
        $('ri-form').style.display = $('ri-pos-box').style.display = ctx ? '' : 'none';
        renderClock();
        if (!ctx) return;
        const c = current();
        renderPosState();
        renderLastValues(c);
        renderAdvice();
        renderSun(ctx);
        renderPlan();
        renderLaps(ctx);
        renderTiming(ctx);
        recordHistory();
        renderCharts();
        renderSolvers();
        renderLog();
    }

    function exportCsv() {
        const lines = ['time,entered,distance_m,soc,speed_kmh,motor_w,solar_w,soc_decay_pct_h,advice_solver,advice_speed_kmh,advice_motor_w'];
        sortedLog().forEach(e => {
            const v = k => k in e.values ? FIELD[k].out(e.values[k]) : '';
            lines.push([new Date(e.atMs).toISOString(), new Date(e.enteredMs).toISOString(), e.distM.toFixed(0),
                v('soc'), v('velocityMs'), v('motorPowerW'), v('solarPowerW'), v('socPerHour'),
                e.advice ? e.advice.solverId : '', e.advice && e.advice.speedMs !== null ? (e.advice.speedMs * 3.6).toFixed(1) : '',
                e.advice && e.advice.motorW !== null ? e.advice.motorW.toFixed(0) : ''].join(','));
        });
        const url = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
        const a = document.createElement('a');
        a.href = url; a.download = `race_calls_${new Date().toISOString().slice(0, 10)}.csv`; a.click();
        URL.revokeObjectURL(url);
    }

    // ════════════════════════════════════════════════════════════════════════
    //  Plan to read out
    // ════════════════════════════════════════════════════════════════════════
    const advicePlan = () => { const r = adviceResult(); return r && r.status === 'ok' && r.raw && r.raw.plan ? r : null; };
    const clockAt = (plan, t) => isFinite(t) ? S.formatFinish(plan.clock0, t).replace(/ \(.*/, '') : '–';
    function where(m, plan) {
        const ctx = S.getContext();
        if (Math.abs(m - plan.startM) < 1) return 'now';
        if (ctx.raceType === 'timetrial' && Math.abs(m - ctx.totalDistanceM) < 1) return 'the finish';
        const lp = S.lapOf(ctx, m);
        return lp.inLapM < 1 ? `the start of lap ${lp.lap}` : `lap ${lp.lap} km ${(lp.inLapM / 1000).toFixed(2)}`;
    }

    // Phases with (nearly) one normal speed, shown as the average; zones are sailed at
    // their limit (or slower)
    function planPhases(plan) {
        const phases = [];
        let cur = null;
        plan.segments.forEach(sg => {
            if (sg.kind === 'normal') {
                if (!cur || cur.v === null || Math.abs(sg.v - cur.v) > S.PLAN_PHASE_KMH / 3.6) phases.push(cur = { fromM: sg.fromM, toM: sg.toM, v: sg.v, freeM: 0, freeS: 0, slowZones: [] });
                else cur.toM = sg.toM;
                cur.freeM += sg.toM - sg.fromM;
                cur.freeS += (sg.toM - sg.fromM) / sg.v;
            } else {
                if (!cur) phases.push(cur = { fromM: sg.fromM, toM: sg.toM, v: null, slowZones: [] });
                cur.toM = sg.toM;
                if (sg.v < sg.vMax - 0.01) cur.slowZones.push(sg);
            }
        });
        const T = S.trajectory;
        return phases.map(ph => {
            const a = T.atDistance(plan.points, ph.fromM), b = T.atDistance(plan.points, ph.toM);
            const pin = plan.pins.find(p => Math.abs(p.atM - ph.toM) < 1);
            return { ...ph, v: ph.v === null ? null : ph.freeM / ph.freeS, tFrom: a ? a.t : null, tTo: b ? b.t : null, socEnd: b ? b.s : null, pin };
        });
    }

    function planGoal(r) {
        const race = r.raw.race, plan = r.raw.plan;
        if (!race) return '';
        const fin = race.finishS !== null ? clockAt(plan, race.finishS - plan.elapsed0) : '–';
        if (race.kind === 'tt') return `Finish ${fin}`;
        if (race.kind === 'A') return `${race.laps} laps · last lap starts ${clockAt(plan, plan.lastLapStartT)} · finish ${fin}`;
        if (race.kind === 'B1') return `${race.laps} laps · last one done ${fin}`;
        if (race.kind === 'B2') return `${race.laps} laps + ${(race.extraM / 1000).toFixed(2)} km when the time is up`;
        return '';
    }

    function planLines(r) {
        const plan = r.raw.plan, lines = [];
        const zoneLimit = new Set();
        planPhases(plan).forEach(ph => {
            const speed = ph.v === null ? 'zone at its limit' : `${(ph.v * 3.6).toFixed(1)} km/h`;
            const slow = ph.slowZones.length ? ` (zones at ${[...new Set(ph.slowZones.map(z => (z.v * 3.6).toFixed(1)))].join(', ')} km/h)` : '';
            const end = ph.socEnd !== null ? `${(ph.socEnd * 100).toFixed(0)} %` : '–';
            const pin = ph.pin ? (ph.pin.soc === 0 ? ' — battery empty there' : ' — battery full there') : '';
            lines.push({ speed: speed + slow, text: `${where(ph.fromM, plan)} (${clockAt(plan, ph.tFrom)}) → ${where(ph.toM, plan)} (${clockAt(plan, ph.tTo)}), SoC ${end}${pin}` });
        });
        plan.segments.forEach(sg => { if (sg.kind === 'zone' && sg.v >= sg.vMax - 0.01) zoneLimit.add((sg.vMax * 3.6).toFixed(0)); });
        return { lines, goal: planGoal(r), zones: zoneLimit.size ? `Speed zones: at their limit (${[...zoneLimit].join(', ')} km/h)` : '' };
    }

    function renderPlan() {
        const el = $('ri-plan'), r = advicePlan();
        if (!r) { el.innerHTML = '<div class="st-small">No plan: the advice solver has no result.</div>'; return; }
        const { lines, goal, zones } = planLines(r);
        el.innerHTML = `<div class="ri-goal">${esc(goal)}</div>` +
            lines.map(l => `<div class="ri-phase"><b>${esc(l.speed)}</b><span>${esc(l.text)}</span></div>`).join('') +
            (zones ? `<div class="st-small">${esc(zones)}</div>` : '') +
            `<div class="st-small">From ${esc(r.name)}${r.raw.plan.label && r.raw.plan.label !== 'Plan' ? ', ' + esc(r.raw.plan.label) : ''}.</div>`;
    }

    // ── Lap overview (endurance): lap times and when the boat crosses the start/finish ──
    // When the boat crossed race distance m (ms), worked out from the known positions
    // before and after it; null when there is none before it
    function crossedAt(m) {
        const start = S.usesRaceClock() ? S.getRaceStartMs() : null;
        const pts = [...saved.log.map(e => ({ t: e.atMs, m: e.distM })), ...(saved.history || []).map(h => ({ t: h.atMs, m: h.m })),
            ...(lastState ? [{ t: S.getCalcMs(), m: lastState.distanceCoveredM }] : [])].sort((a, b) => a.t - b.t)
            .filter(p => start === null || p.t >= start);                 // entries from before the start do not count
        if (start !== null) pts.unshift({ t: start, m: 0 });
        for (let i = pts.length - 1; i > 0; i--) {
            const a = pts[i - 1], b = pts[i];
            if (a.m <= m && b.m >= m && b.m > a.m) return a.t + (b.t - a.t) * (m - a.m) / (b.m - a.m);
        }
        return pts.length && Math.abs(pts[0].m - m) < 1 ? pts[0].t : null;
    }

    // ── Timing markers: when and with what SoC the boat passes each of them, every lap ──
    function renderTiming(ctx) {
        const marks = ctx.timingMarkers || [];
        $('ri-timing-box').style.display = marks.length ? '' : 'none';
        if (!marks.length || !lastState) return;
        const L = ctx.lapDistanceM, calc = S.getCalcMs(), start = S.usesRaceClock() ? S.getRaceStartMs() : null;
        const r = advicePlan(), plan = r && r.raw.plan, cov = lastState.distanceCoveredM, rows = [];
        const endM = plan ? plan.endM : cov;
        let next = true, anyDone = false;
        for (let lap = 1; (lap - 1) * L <= endM + 1; lap++) marks.forEach(mk => {
            const m = (lap - 1) * L + mk.lapM;
            if (m < 1 || m > endM + 1) return;                           // the start itself; after the end of the plan
            const done = m <= cov + 0.5;
            const q = done ? null : S.trajectory.atDistance(plan.points, Math.min(m, endM));
            const ms = done ? crossedAt(m) : q ? (Math.floor(calc / 1000) + Math.round(q.t)) * 1000 : Infinity;
            const ok = ms !== null && isFinite(ms), about = done ? '≈ ' : '';
            const cls = done ? 'ri-lap-done' : next ? 'ri-lap-now' : '';
            if (done) anyDone = true; else next = false;
            rows.push(`<tr class="${cls}"><td>${lap}</td><td>${esc(mk.name)}</td>
                <td><b>${ok ? about + new Date(ms).toTimeString().slice(0, 8) : ms === null ? '–' : 'not reached'}</b></td>
                ${start !== null ? `<td>${ok ? S.formatDuration((ms - start) / 1000) : '–'}</td>` : ''}
                <td>${q && ok ? (q.s * 100).toFixed(0) + ' %' : ''}</td></tr>`);
        });
        const box = $('ri-timing');
        box.innerHTML = rows.length ? `<table class="st-table"><tr><th>Lap</th><th>Point</th><th>Passes at</th>${start !== null ? '<th>Race time</th>' : ''}<th>SoC</th></tr>${rows.join('')}</table>` : '';
        $('ri-timing-note').textContent = (plan ? `With the plan of ${r.name}.` : 'No plan: the advice solver has no result.') +
            (anyDone ? ' ≈ and grey: already passed, worked out from the known positions.' : '');
        const now = box.querySelector('.ri-lap-now');
        if (now && anyDone) box.scrollTop = now.offsetTop - 60;
    }

    function renderLaps(ctx) {
        const show = S.usesRaceClock();
        $('ri-laps-box').style.display = show ? '' : 'none';
        if (!show || !lastState) return;
        const L = ctx.lapDistanceM, calc = S.getCalcMs(), start = S.getRaceStartMs(), r = advicePlan(), plan = r && r.raw.plan;
        const cov = lastState.distanceCoveredM, done = Math.floor((cov + 0.5) / L), rows = [];
        let prev = start ?? (done > 0 ? crossedAt(0) : null);
        if (cov < 1 && start === null) prev = calc;                       // not started yet: as if it starts now
        const row = (n, ms, soc, cls, about) => {
            const lapS = ms !== null && prev !== null ? (ms - prev) / 1000 : null;
            const ok = ms !== null && isFinite(ms);
            rows.push(`<tr class="${cls}"><td>${n}</td><td>${ok && lapS !== null ? about + S.formatDuration(lapS) : '–'}</td>
                <td><b>${ok ? about + new Date(ms).toTimeString().slice(0, 8) : ms === null ? '–' : 'not reached'}</b></td>
                <td>${ok && start !== null ? S.formatDuration((ms - start) / 1000) : '–'}</td><td>${soc === null ? '' : (soc * 100).toFixed(0) + ' %'}</td></tr>`);
            prev = ms;
        };
        for (let k = 1; k <= done; k++) row(k, crossedAt(k * L), null, 'ri-lap-done', '≈ ');
        let note = plan ? '' : 'No plan: the advice solver has no result.';
        if (plan) {
            let k = done + 1;
            for (; k * L <= plan.endM + 1; k++) {
                const q = S.trajectory.atDistance(plan.points, Math.min(k * L, plan.endM));
                row(k, q ? (Math.floor(calc / 1000) + Math.round(q.t)) * 1000 : Infinity, q && isFinite(q.t) ? q.s : null, k === done + 1 ? 'ri-lap-now' : '', '');
            }
            const rest = plan.endM - (k - 1) * L;
            if (rest > 1) note = `Lap ${k} is not finished: ${(rest / 1000).toFixed(2)} km into it at the end of the plan. `;
            note += `With the plan of ${r.name}.`;
        }
        if (done) note += ' ≈ and grey: laps done, worked out from the known positions.';
        const box = $('ri-laps');
        box.innerHTML = rows.length ? `<table class="st-table"><tr><th>Lap</th><th>Lap time</th><th>Crosses line at</th><th>Race time</th><th>SoC</th></tr>${rows.join('')}</table>` : '';
        $('ri-laps-note').textContent = note;
        const now = box.querySelector('.ri-lap-now');                     // long lists: the current lap in view
        if (now && done > 2) box.scrollTop = now.offsetTop - 60;
    }

    function planText() {
        const r = advicePlan();
        if (!r) return '';
        const { lines, goal, zones } = planLines(r);
        return [goal, ...lines.map(l => `${l.speed}: ${l.text}`), zones].filter(Boolean).join('\n');
    }

    // ════════════════════════════════════════════════════════════════════════
    //  Arrival time at a point of the route
    // ════════════════════════════════════════════════════════════════════════
    function projectOnRoute(ctx, ll) {
        const ky = 111320, kx = Math.cos(ll.lat * Math.PI / 180) * ky;
        let best = null;
        ctx.segments.forEach(sg => {
            const ax = sg.a.lng * kx, ay = sg.a.lat * ky, dx = sg.b.lng * kx - ax, dy = sg.b.lat * ky - ay;
            const px = ll.lng * kx, py = ll.lat * ky, l2 = dx * dx + dy * dy;
            const t = l2 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
            const d = Math.hypot(ax + t * dx - px, ay + t * dy - py);
            if (!best || d < best.d) best = { d, x: sg.fromM + t * sg.lengthM,
                lat: sg.a.lat + t * (sg.b.lat - sg.a.lat), lng: sg.a.lng + t * (sg.b.lng - sg.a.lng) };
        });
        return best;
    }

    S.showArrival = function (ll) {
        const ctx = S.getContext(), map = window.map;
        if (!ctx || !map) return;
        const p = projectOnRoute(ctx, ll);
        const popup = L.popup({ maxWidth: 320 });
        if (!p || p.d > 300) {
            popup.setLatLng(ll).setContent(`Click on the route${p ? ` (this is ${p.d.toFixed(0)} m away)` : ''}.`).openOn(map);
            return;
        }
        const r = advicePlan();
        let html = `<b>${(p.x / 1000).toFixed(2)} km into the lap</b>`;
        if (!r) html += '<br>No plan: the advice solver has no result.';
        else {
            const plan = r.raw.plan, L = ctx.lapDistanceM, cov = plan.startM, rows = [];
            for (let k = Math.floor(cov / L); ; k++) {
                const m = k * L + p.x;
                if (m < cov - 1) continue;
                if (m > plan.endM + 1 || k > 10000) break;
                const q = S.trajectory.atDistance(plan.points, m);
                if (q) rows.push({ lap: k + 1, t: q.t, s: q.s });
            }
            if (!rows.length) html += '<br>Not passed again before the end of the plan.';
            else {
                const show = rows.length > 8 ? [...rows.slice(0, 6), null, rows[rows.length - 1]] : rows;
                html += '<table class="ri-eta">' + show.map(x => x === null ? `<tr><td colspan="3">… ${rows.length - 7} more</td></tr>`
                    : `<tr><td>lap ${x.lap}</td><td><b>${isFinite(x.t) ? esc(S.formatFinish(plan.clock0, x.t)) : 'not reached'}</b></td><td>SoC ${(x.s * 100).toFixed(0)} %</td></tr>`).join('') + '</table>';
            }
            html += `<div class="st-small">With the plan of ${esc(r.name)}.</div>`;
        }
        popup.setLatLng([p.lat, p.lng]).setContent(html).openOn(map);
    };
    S.onMapClick = ll => {
        if (saved.mapMode !== 'eta') return false;
        S.showArrival(ll);
        return true;
    };

    // ════════════════════════════════════════════════════════════════════════
    //  Charts: whatever is measured (manual or telemetry) and the plan
    // ════════════════════════════════════════════════════════════════════════
    let lastHistoryMs = 0;
    function recordHistory() {
        // Telemetry: one sample every 10 s (manual values are in the log)
        if (saved.source === 'manual' || !lastState || Date.now() - lastHistoryMs < 10000) return;
        const m = lastState.measurements;
        if (!('soc' in m) && !('velocityMs' in m)) return;
        lastHistoryMs = Date.now();
        saved.history = saved.history || [];
        saved.history.push({ atMs: Date.now(), m: lastState.distanceCoveredM, soc: m.soc ?? null, v: m.velocityMs ?? null, sun: m.solarPowerW ?? null });
        if (saved.history.length > 5000) saved.history.splice(0, saved.history.length - 5000);
        save();
    }

    function renderCharts() {
        const cSoc = $('ri-chart-soc'), cV = $('ri-chart-speed'), ctx = S.getContext();
        if (!cSoc || !ctx || cSoc.clientWidth === 0) return;
        const r = advicePlan(), plan = r && r.raw.plan;
        const calls = sortedLog(), hist = saved.history || [];
        const endM = plan ? plan.endM : ctx.raceType === 'timetrial' ? ctx.totalDistanceM : Math.max(ctx.lapDistanceM, ...calls.map(c => c.distM));
        const km = x => x / 1000;
        const xFormat = x => `${+x.toFixed(1)}`;
        const marks = [];
        if (lastState) marks.push({ x: km(lastState.distanceCoveredM), color: '#2d6cdf', label: 'now' });
        if (plan && plan.lastLapStartT !== null && plan.lastLapStartT > 0) {
            const q = S.trajectory.atTime(plan.points, plan.lastLapStartT);
            if (q) marks.push({ x: km(q.m), color: '#d35400', label: 'last lap' });
        }
        S.drawChart(cSoc, {
            title: 'SoC (%) over the race (km)', xMin: 0, xMax: km(endM), yMin: 0, yMaxMin: 100, xFormat, marks,
            series: [
                { label: 'manual', color: '#2d6cdf', dots: true, points: calls.filter(c => 'soc' in c.values).map(c => [km(c.distM), c.values.soc * 100]) },
                { label: 'telemetry', color: '#27ae60', points: hist.filter(h => h.soc !== null).map(h => [km(h.m), h.soc * 100]) },
                { label: 'plan', color: '#888', dash: [6, 4], width: 2, points: plan ? plan.points.filter(q => isFinite(q.t)).map(q => [km(q.m), q.s * 100]) : [] },
            ],
        });
        const planV = [];
        if (plan) plan.segments.forEach(sg => { planV.push([km(sg.fromM), sg.v * 3.6], [km(sg.toM), sg.v * 3.6]); });
        S.drawChart(cV, {
            title: 'Speed (km/h) over the race (km)', xMin: 0, xMax: km(endM), yMin: 0, xFormat, marks,
            series: [
                { label: 'manual', color: '#2d6cdf', dots: true, points: calls.filter(c => 'velocityMs' in c.values).map(c => [km(c.distM), c.values.velocityMs * 3.6]) },
                { label: 'telemetry', color: '#27ae60', points: hist.filter(h => h.v !== null).map(h => [km(h.m), h.v * 3.6]) },
                { label: 'plan', color: '#888', dash: [6, 4], width: 2, points: planV },
            ],
        });
        renderSolarChart(ctx, r, plan);
    }

    // Forecast / constant sun switch
    function renderSun(ctx) {
        const mode = S.getSolarMode();
        document.querySelectorAll('[data-sun]').forEach(b => b.classList.toggle('active', b.dataset.sun === mode));
        $('ri-sun-note').textContent = mode === 'forecast' && !ctx.forecast ? 'No forecast loaded: constant is used.' : '';
    }

    // Expected solar power over the day, as used by the advice solver
    function renderSolarChart(ctx, r, plan) {
        const f = ctx.forecast, clock0 = lastState ? lastState.clockTimeS : null, b = ctx.boat;
        if (clock0 === null) return;
        const perG = (b.panelAreaM2 || 0) * (b.panelEfficiency || 0);
        // No solver result yet: what the panels should give according to the boat model
        const sun = r && r.raw.solar || (f ? { constantW: perG * f.atClock(clock0), forecastW: t => perG * f.atClock(clock0 + t), note: 'from the panel area and efficiency' }
            : { constantW: null, forecastW: null, note: '' });
        const end = plan ? Math.max(0, ...plan.points.filter(q => isFinite(q.t)).map(q => q.t)) : null;
        const finish = end !== null ? clock0 + end : null;
        const today = new Date().toDateString();
        const sod = ms => { const d = new Date(ms); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds(); };
        const pts = (list, w) => list.filter(e => new Date(e.atMs).toDateString() === today && w(e) !== null && w(e) !== undefined).map(e => [sod(e.atMs), w(e)]);
        const manual = pts(sortedLog(), e => e.values.solarPowerW), tele = pts(saved.history || [], e => e.sun);
        const lit = [];
        if (f) for (let s = 0; s <= 86400; s += 300) if (f.atClock(s) > 1) lit.push(s);
        const xs = [clock0, finish ?? clock0 + 3600, ...(lit.length ? [lit[0], lit[lit.length - 1]] : []), ...manual.map(p => p[0]), ...tele.map(p => p[0])];
        const xMin = Math.min(...xs), xMax = Math.max(...xs);
        const curve = [];
        if (sun.forecastW) for (let s = xMin; s <= xMax; s += 300) curve.push([s, sun.forecastW(s - clock0)]);
        const useConst = S.getSolarMode() === 'constant' || !sun.forecastW;
        const style = used => used ? { color: '#e67e22', width: 2.5 } : { color: '#999', dash: [6, 4], width: 1.5 };
        const marks = [{ x: clock0, color: '#2d6cdf', label: 'now' }];
        if (finish !== null) marks.push({ x: finish, color: '#27ae60', label: 'finish' });
        S.drawChart($('ri-chart-solar'), {
            title: 'Expected solar power (W) over the day', xMin, xMax, yMin: 0, marks,
            xFormat: x => `${Math.floor(x / 3600) % 24}:${String(Math.floor(x % 3600 / 60)).padStart(2, '0')}`,
            series: [
                { label: 'forecast' + (useConst ? '' : ' (used)'), ...style(!useConst), points: curve },
                { label: 'constant' + (useConst ? ' (used)' : ''), ...style(useConst), points: sun.constantW === null ? [] : [[clock0, sun.constantW], [finish ?? xMax, sun.constantW]] },
                { label: 'manual', color: '#2d6cdf', dots: true, points: manual },
                { label: 'telemetry', color: '#27ae60', points: tele },
            ],
        });
        $('ri-solar-note').textContent = sun.constantW === null ? 'No forecast and no solar power yet.'
            : `${r ? r.name + ': s' : 'S'}olar power now ${sun.constantW.toFixed(0)} W${sun.note ? ' ' + sun.note : ''}` +
              (sun.forecastW ? '.' : ', no usable forecast curve.');
    }

    // ── Hooks ──
    S.onLive((state, results) => { lastState = state; lastResults = S.withAlternatives(results); render(); });
    S.onMapPosition(m => {
        if (saved.source !== 'manual') return;
        saved.mapPos = { distM: m, atMs: Date.now() };
        save();
    });
    const prevRouteLoaded = S.onRouteLoaded;
    S.onRouteLoaded = function (routeData) {
        prevRouteLoaded(routeData);
        render();
    };

    document.addEventListener('DOMContentLoaded', () => {
        build();
        // Only the race clock and "… min ago" keep running; nothing is calculated here
        setInterval(() => {
            if (!S.getContext()) return;
            renderClock();
            renderLastValues(current());
            renderAdvice();
        }, 1000);
    });
})(window.Strategy);
