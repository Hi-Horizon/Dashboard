// ─── STRATEGY UI ──────────────────────────────────────────────────────────────
// Two parts:
//   1. Live calculation (drawn by raceInput.js): race clock, telemetry, and the output of every
//      solver, recomputed on each boat position / telemetry update.
//   2. Settings (below the map): boat model, race rules, speed zones, solar forecast.
//
// Hooks the viewer calls:
//   Strategy.onRouteLoaded(routeData)
//   Strategy.onBoatProgress({ totalRemainingM, remainingThisLapM, lap })
// Public API for telemetry:
//   Strategy.updateTelemetry({ soc, solarPowerW, velocityMs, motorPowerW, batteryEnergyWh, ... })
//   Strategy.setRaceStartMs(ms) / Strategy.resetRaceClock()

window.Strategy = window.Strategy || {};

(function (S) {
    const COLORS = ['#2980b9', '#c0392b', '#27ae60', '#8e44ad', '#d35400', '#16a085', '#7f8c8d', '#f39c12', '#2c3e50', '#e84393'];
    const solverColor = S.solverColor = id => COLORS[Math.max(0, S.getSolvers().findIndex(s => s.id === id)) % COLORS.length];

    // ── Settings (kept in localStorage) ─────────────────────────────────────
    function loadSettings(key, defaults) {
        try {
            const saved = JSON.parse(localStorage.getItem(key) || 'null');
            return deepMerge(defaults, saved || {});
        } catch { return defaults; }
    }
    function saveSettings(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
    }
    function deepMerge(base, over) {
        const out = Array.isArray(base) ? base.slice() : { ...base };
        Object.keys(over || {}).forEach(k => {
            if (base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]))
                out[k] = deepMerge(base[k], over[k]);
            else if (k in (base || {})) out[k] = over[k];
        });
        return out;
    }
    const getPath = (o, p) => p.split('.').reduce((a, k) => a && a[k], o);
    const setPath = (o, p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; };

    const boat = loadSettings('strategy.boat', S.defaultBoatModel());
    // Settings saved before the panel area existed hold the old default battery
    // (2000 Wh): take the new default once. A 2000 typed in later is kept.
    try {
        const old = JSON.parse(localStorage.getItem('strategy.boat') || 'null');
        if (old && !('panelAreaM2' in old)) {
            if (old.batteryCapacityWh === 2000) boat.batteryCapacityWh = S.defaultBoatModel().batteryCapacityWh;
            saveSettings('strategy.boat', boat);
        }
    } catch { /* ignore */ }
    // Motor power per zone speed: one value per speed ('6kmh', …), used for every
    // zone with that speed, on every route. (not via loadSettings: that only keeps
    // keys present in the defaults)
    // calc[type]: the value was calculated with the boat model; missing = the user's own.
    const zonePowers = (() => {
        try {
            const z = JSON.parse(localStorage.getItem('strategy.zonePowers') || 'null');
            const out = { unit: 'motor', byType: { ...(z && z.byType) }, calc: { ...(z && z.calc) } };
            if (z && z.unit !== 'motor') {
                // Saved when this was the net battery drain (sun subtracted): calculate again,
                // and drop own values below 0
                Object.keys(out.calc).forEach(t => { out.byType[t] = Math.round(S.motorPower(boat, S.parseSpeedLimit(t))); out.calc[t] = true; });
                Object.keys(out.byType).forEach(t => { if (!(out.byType[t] >= 0)) delete out.byType[t]; });
                saveSettings('strategy.zonePowers', out);
            }
            return out;
        } catch { return { unit: 'motor', byType: {}, calc: {} }; }
    })();

    function applyZonePowers() {
        if (!ctx) return;
        ctx.lapZones.forEach(z => {
            const v = zonePowers.byType[z.type];
            z.powerW = typeof v === 'number' && isFinite(v) ? v : null;
        });
    }

    // Irradiance forecast for the route's start point (see solarForecast.js).
    // The last one fetched is kept, so it also works offline on the water.
    let forecastData = (() => {
        try { return JSON.parse(localStorage.getItem('strategy.forecast') || 'null'); } catch { return null; }
    })();
    let forecastStatus = '';
    let routeStart = null;   // { lat, lng } of the first waypoint
    const FORECAST_MAX_AGE_MS = 3600 * 1000;
    const nearStart = d => d && routeStart &&
        Math.abs(d.lat - routeStart.lat) < 0.1 && Math.abs(d.lng - routeStart.lng) < 0.15;   // ~10 km

    // Sun for the rest of the race: 'forecast', or 'constant' = the solar power of now kept
    let solarMode = localStorage.getItem('strategy.solarMode') === 'constant' ? 'constant' : 'forecast';
    S.getSolarMode = () => solarMode;
    S.setSolarMode = function (mode) {
        solarMode = mode === 'constant' ? 'constant' : 'forecast';
        localStorage.setItem('strategy.solarMode', solarMode);
        if (ctx) ctx.constantSun = solarMode === 'constant';
        renderLive();
    };

    function applyForecast() {
        if (!ctx) return;
        ctx.constantSun = solarMode === 'constant';
        ctx.forecast = nearStart(forecastData) ? S.makeForecast(forecastData) : null;
    }

    async function refreshForecast() {
        if (!routeStart) return;
        forecastStatus = 'Fetching the forecast…';
        renderForecast();
        try {
            forecastData = await S.fetchSolarForecast(S.forecastPlaces(routeDataLoaded && routeDataLoaded.waypoints, routeDataLoaded && routeDataLoaded.isLoop));
            saveSettings('strategy.forecast', forecastData);
            forecastStatus = '';
        } catch (err) {
            forecastStatus = `Could not fetch the forecast: ${err.message}` +
                (nearStart(forecastData) ? ' (using the last one)' : '');
        }
        applyForecast();
        renderForecast();
        renderLive();
    }

    function renderForecast() {
        const el = document.getElementById('forecast-settings');
        if (!el) return;
        const f = ctx && ctx.forecast;
        let html = '<legend>Solar forecast <em>(irradiance, Open-Meteo)</em></legend>';
        if (!routeStart) html += '<div class="st-small">Load a route to fetch the forecast for its location.</div>';
        else if (!f) html += '<div class="st-small">No forecast for this location yet.</div>';
        else {
            const now = new Date(), clockS = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
            let peak = { g: 0, s: 0 };
            for (let s = 0; s < 86400; s += 300) { const g = f.atClock(s); if (g > peak.g) peak = { g, s }; }
            const age = Math.round((Date.now() - f.fetchedAt) / 60000);
            const where = f.places && f.places.length > 1 ? `the mean of ${f.places.length} points along the route`
                : `${f.lat.toFixed(3)}, ${f.lng.toFixed(3)}`;
            html += `<div class="st-small">${f.source} forecast (global horizontal irradiance) for ${where}, smoothed over 1 hour,
                fetched ${age < 1 ? 'just now' : age < 120 ? `${age} min ago` : `${Math.round(age / 60)} h ago`}</div>
                <div>Now: <b>${f.atClock(clockS).toFixed(0)} W/m²</b> · today's peak
                <b>${peak.g.toFixed(0)} W/m²</b> at ${S.formatDuration(peak.s).slice(0, -3)}</div>`;
        }
        if (forecastStatus) html += `<div class="st-small">${esc(forecastStatus)}</div>`;
        html += `<button id="forecast-refresh" ${routeStart ? '' : 'disabled'}>Refresh forecast</button>
            <div class="st-small">Solvers scale the measured solar power with this forecast:
                PV(t) = PV measured × G(t) / G(when measured).</div>`;
        el.innerHTML = html;
        document.getElementById('forecast-refresh').onclick = refreshForecast;
    }

    let ctx = null;

    // ── Live state ───────────────────────────────────────────────────────────
    const live = {
        raceStartMs: (() => { const v = parseFloat(localStorage.getItem('strategy.raceStartMs')); return isNaN(v) ? null : v; })(),
        calcMs: Date.now(),      // time of the last calculation
        distanceCoveredM: 0,
        telemetry: {},
        telemetryAtMs: {},                 // when each telemetry value came in
        memories: {},
        timer: null,
    };

    // ════════════════════════════════════════════════════════════════════════
    //  Hooks from the viewer
    // ════════════════════════════════════════════════════════════════════════
    // Other panels (race input) can listen to the live view and supply its data:
    //   S.onLive(fn)          fn(state, results) after every live update
    //   S.liveProvider = fn   fn() → { distanceCoveredM, measurements, agesS } or null
    //                         (null = use telemetry from S.updateTelemetry / the map)
    //   S.onMapPosition(fn)   fn(distanceCoveredM) when the boat is placed on the map
    const liveListeners = [], mapListeners = [];
    S.onLive = fn => liveListeners.push(fn);
    S.onMapPosition = fn => mapListeners.push(fn);
    // Everything shown belongs to the last calculation: a new position, value or setting.
    // Between calculations only the race clock runs.
    S.refreshLive = () => renderLive();
    S.getCalcMs = () => live.calcMs;
    let routeDataLoaded = null;
    S.getRouteData = () => routeDataLoaded;

    S.onRouteLoaded = function (routeData) {
        routeDataLoaded = routeData;
        ctx = S.buildRaceContext(routeData, boat);
        ctx.tieBreaker = routeData.tieBreaker === 'lastLapDistance' ? 'lastLapDistance' : 'lastLapTime';
        const margin = parseFloat(localStorage.getItem('strategy.lapMarginS'));
        ctx.lapMarginS = isFinite(margin) && margin >= 0 ? margin : 60;     // 0 is a valid margin
        ctx.boat = boat;                 // same object, so boat-form edits apply directly
        applyZonePowers();
        renderZoneSettings();
        renderRules();
        const wp0 = (routeData.waypoints || [])[0];
        routeStart = wp0 ? { lat: wp0.lat, lng: wp0.lng } : null;
        applyForecast();
        renderForecast();
        if (routeStart && (!ctx.forecast || Date.now() - forecastData.fetchedAt > FORECAST_MAX_AGE_MS)) refreshForecast();
        live.distanceCoveredM = 0;
        live.memories = {};
        renderLive();
        document.getElementById('sim-route-info').textContent = describeContext();
    };

    // A race context for any route, set up like the loaded one (boat model, zone
    // powers, last-lap margin, the saved forecast when it is for that place).
    // Used to compare route options without loading them.
    S.contextForRoute = function (routeData) {
        const c = S.buildRaceContext(routeData, boat);
        c.tieBreaker = routeData.tieBreaker === 'lastLapDistance' ? 'lastLapDistance' : 'lastLapTime';
        const margin = parseFloat(localStorage.getItem('strategy.lapMarginS'));
        c.lapMarginS = isFinite(margin) && margin >= 0 ? margin : 60;
        c.boat = boat;
        c.constantSun = solarMode === 'constant';
        c.lapZones.forEach(z => {
            const v = zonePowers.byType[z.type];
            z.powerW = typeof v === 'number' && isFinite(v) ? v : null;
        });
        const wp0 = (routeData.waypoints || [])[0], f = forecastData;
        c.forecast = f && wp0 && Math.abs(f.lat - wp0.lat) < 0.1 && Math.abs(f.lng - wp0.lng) < 0.15
            ? S.makeForecast(f) : null;
        return c;
    };

    S.onBoatProgress = function ({ totalRemainingM, remainingThisLapM, lap }) {
        if (!ctx) return;
        live.distanceCoveredM = ctx.raceType === 'timetrial'
            ? ctx.totalDistanceM - totalRemainingM
            : (lap - 1) * ctx.lapDistanceM + (ctx.lapDistanceM - remainingThisLapM);
        mapListeners.forEach(fn => fn(live.distanceCoveredM));
        renderLive();
    };

    S.updateTelemetry = function (values) {
        Object.assign(live.telemetry, values);
        Object.keys(values).forEach(k => { live.telemetryAtMs[k] = Date.now(); });
        renderLive();
    };

    // Race start (epoch ms). Saved, so a page reload during the race keeps the clock.
    S.setRaceStartMs = function (ms) {
        live.raceStartMs = ms;
        if (ms === null) localStorage.removeItem('strategy.raceStartMs');
        else localStorage.setItem('strategy.raceStartMs', String(ms));
        clearInterval(live.timer);
        if (ms !== null) live.timer = setInterval(renderClockText, 1000);
        renderLive();
    };
    S.getRaceStartMs = () => live.raceStartMs;
    // Only endurance races need the race clock (time left); a time trial hides it
    S.usesRaceClock = () => !!ctx && ctx.raceType === 'endurance';
    S.resetRaceClock = function () {
        live.memories = {};
        S.setRaceStartMs(null);
    };

    // Endurance: the time left right now (not that of the last calculation), '' for a time trial
    S.timeLeftText = function () {
        if (!S.usesRaceClock() || !(ctx.durationS > 0)) return '';
        const gone = live.raceStartMs === null ? 0 : Math.max(0, (Date.now() - live.raceStartMs) / 1000);
        const left = Math.max(0, ctx.durationS - gone);
        return `${S.formatDuration(left)} (${(100 * left / ctx.durationS).toFixed(1)} %)`;
    };

    function renderClockText() {
        document.querySelectorAll('[data-time-left]').forEach(e => { e.textContent = S.timeLeftText(); });
    }

    // RaceState of the last calculation (also handy in the console while writing a solver).
    S.getLiveState = function () {
        if (!ctx) return null;
        const now = new Date(live.calcMs);
        const p = S.liveProvider ? S.liveProvider() : null;
        return S.makeRaceState(ctx, {
            elapsedS: live.raceStartMs === null ? 0 : Math.max(0, (live.calcMs - live.raceStartMs) / 1000),
            exactValues: !!p,
            distanceCoveredM: p ? p.distanceCoveredM : live.distanceCoveredM,
            clockTimeS: now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds(),
            measurements: p ? p.measurements : live.telemetry,
            agesS: p ? p.agesS : Object.fromEntries(Object.entries(live.telemetryAtMs).map(([k, ms]) => [k, Math.max(0, (now - ms) / 1000)])),
        });
    };
    S.getContext = () => ctx;

    function describeContext() {
        if (!ctx) return 'Load a route first.';
        const zones = ctx.lapZones.map(z => `${(z.toM - z.fromM).toFixed(0)} m @ ${S.msToKmh(z.vMaxMs).toFixed(1)} km/h`);
        return (ctx.raceType === 'timetrial'
            ? `Time trial: ${ctx.totalLaps} × ${S.fmt.km(ctx.lapDistanceM)} km = ${S.fmt.km(ctx.totalDistanceM)} km`
            : `Endurance: ${S.formatDuration(ctx.durationS)}, lap ${S.fmt.km(ctx.lapDistanceM)} km`) +
            ` · Speed zones per lap: ${zones.length ? zones.join(', ') : 'none'}`;
    }

    // ════════════════════════════════════════════════════════════════════════
    //  Live calculation (shown in the race panel)
    // ════════════════════════════════════════════════════════════════════════
    // Rule of thumb, independent of the solvers: with 90 % of the race still to go the
    // battery should be at about 90 %. Endurance: share of the time; time trial: share
    // of the distance.
    S.chargeCheck = function (state) {
        if (!ctx || !state) return null;
        const byTime = ctx.raceType === 'endurance';
        const total = byTime ? ctx.durationS : ctx.totalDistanceM;
        const left = byTime ? state.timeRemainingS : state.distanceRemainingM;
        if (!(total > 0) || left === null) return null;
        const leftPct = Math.min(100, Math.max(0, 100 * left / total));
        const soc = state.measurements.soc;
        const socPct = typeof soc === 'number' ? soc * 100 : null;
        const diff = socPct === null ? null : socPct - leftPct;
        return { byTime, leftPct, socPct, diff,
            verdict: diff === null ? 'no battery level yet' : Math.abs(diff) < 2 ? 'on track'
                : `${Math.abs(diff).toFixed(1)} % ${diff > 0 ? "to spare" : "too low"}` };
    };

    function renderChargeCheck(state) {
        const el = document.getElementById('charge-check');
        if (!el) return;
        const c = S.chargeCheck(state);
        if (!c) { el.innerHTML = ''; return; }
        el.innerHTML = (c.byTime ? `<b>Time remaining: <span data-time-left>${S.timeLeftText()}</span></b><br>` : '') +
            (c.socPct === null ? 'Battery: no value yet' : `Battery: <b>${c.socPct.toFixed(1)} %</b> · ${c.verdict}` + (c.byTime ? ` <small>(at ${new Date(live.calcMs).toTimeString().slice(0, 8)})</small>` : ''));
        el.title = `Rule of thumb: battery % about equal to the ${c.byTime ? 'time' : 'distance'} % remaining`;
    }

    function renderLive() {
        live.calcMs = Date.now();
        if (!ctx) { renderChargeCheck(null); return; }
        const state = S.getLiveState();
        renderChargeCheck(state);
        renderClockText();
        const results = S.runAllSolvers(ctx, state, live.memories);
        liveListeners.forEach(fn => fn(state, results));     // the race panel draws them
    }

    const esc = S.escHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    // ════════════════════════════════════════════════════════════════════════
    //  Settings panel
    // ════════════════════════════════════════════════════════════════════════
    const BOAT_FIELDS = [
        ['batteryCapacityWh', 'Battery capacity', 'Wh', 10],
        ['auxPowerW', 'Auxiliary power', 'W', 1],
        ['maxMotorPowerW', 'Max motor power', 'W', 10],
        ['panelAreaM2', 'Solar panel area', 'm²', 0.1],
        ['panelEfficiency', 'Panel efficiency (only for S1’s solar estimate)', '0–1', 0.01],
    ];
    const DRAG_FIELDS = [
        ['dragK', 'Drag constant k', 'W/(m/s)ⁿ', 0.1],
        ['dragExponent', 'Drag exponent n', '', 0.1],
        ['drivetrainEfficiency', 'Drivetrain efficiency η', '0–1', 0.01],
    ];
    function fieldHtml([path, label, unit, kind], obj, group) {
        const val = getPath(obj, path);
        let input;
        if (Array.isArray(kind)) {
            input = `<select data-group="${group}" data-path="${path}">${kind.map(o =>
                `<option ${o === val ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
        } else if (kind === 'text') {
            input = `<input type="text" data-group="${group}" data-path="${path}" value="${esc(val)}">`;
        } else {
            input = `<input type="number" step="${kind}" data-group="${group}" data-path="${path}" value="${val}">`;
        }
        return `<label class="st-field"><span>${label}${unit ? ` <em>${unit}</em>` : ''}</span>${input}</label>`;
    }

    // Speed–power relation: k·vⁿ/η or an own formula (powerCurve.js)
    function curveHtml() {
        const opt = (v, now, label) => `<option value="${v}" ${v === now ? 'selected' : ''}>${label}</option>`;
        return `<div class="st-curve">
            <label class="st-field"><span><b>Speed–power relation</b></span>
                <select data-group="boat" data-path="curveType">
                    ${opt('drag', boat.curveType, 'k·vⁿ/η')}${opt('own', boat.curveType, 'own formula')}</select></label>
            <div id="curve-drag">${DRAG_FIELDS.map(f => fieldHtml(f, boat, 'boat')).join('')}</div>
            <div id="curve-own">
                <label class="st-field"><span>P(v)&nbsp;=</span>
                    <input type="text" class="st-formula" data-group="boat" data-path="curveFormula" spellcheck="false"
                        placeholder="0.12*v^3 + 2*v" value="${esc(boat.curveFormula)}"><em>W</em></label>
                <label class="st-field"><span>v in</span>
                    <select data-group="boat" data-path="curveUnit">
                        ${opt('km/h', boat.curveUnit, 'km/h')}${opt('m/s', boat.curveUnit, 'm/s')}</select></label>
                <div class="st-small">Electrical motor power, without the auxiliary power below. Use + − * / ^ ( ), sqrt, exp, ln.</div>
            </div>
            <div id="curve-state" class="st-small"></div>
        </div>`;
    }

    function renderCurve() {
        const own = boat.curveType === 'own', err = S.powerCurveError(boat);
        document.getElementById('curve-drag').style.display = own ? 'none' : '';
        document.getElementById('curve-own').style.display = own ? '' : 'none';
        document.getElementById('curve-state').innerHTML =
            (err ? `<div class="ri-warn">Formula not used: ${esc(err)}. The solvers use k·vⁿ/η until it is right.</div>` : '') +
            'Motor: ' + [5, 10, 15, 20, 25, 30].map(k => `${k} km/h <b>${S.motorPower(boat, S.kmhToMs(k)).toFixed(0)} W</b>`).join(' · ');
    }

    function buildSimPanel() {
        const el = document.getElementById('strategy-sim');
        el.innerHTML = `
            <h2>Strategy settings</h2>
            <div id="sim-route-info" class="st-small">Load a route first.</div>
            <div class="sim-columns">
                <fieldset>
                    <legend>Boat model <em>(what the solvers assume)</em></legend>
                    ${curveHtml()}
                    ${BOAT_FIELDS.map(f => fieldHtml(f, boat, 'boat')).join('')}
                    <div id="boat-derived" class="st-small"></div>
                </fieldset>
                <fieldset id="rule-settings"></fieldset>
                <fieldset id="zone-settings"></fieldset>
                <fieldset id="forecast-settings"></fieldset>
            </div>`;

        el.querySelectorAll('[data-path]').forEach(inp => inp.addEventListener('change', () => {
            const v = inp.type === 'number' ? parseFloat(inp.value) : inp.value;
            if (inp.type === 'number' && isNaN(v)) return;
            setPath(boat, inp.dataset.path, v);
            // Start an own formula from the relation in use, so nothing jumps
            if (inp.dataset.path === 'curveType' && v === 'own' && !boat.curveFormula.trim()) {
                boat.curveFormula = S.dragAsFormula(boat, boat.curveUnit);
                el.querySelector('[data-path="curveFormula"]').value = boat.curveFormula;
            }
            Object.values(live.memories).forEach(m => { delete m.a; });   // the fit belongs to the old relation
            recalcZones();
            saveSettings('strategy.boat', boat);
            renderBoatDerived();
            renderZoneSettings();   // calculated values follow the boat model
            renderLive();
        }));
        renderBoatDerived();
        renderZoneSettings();
        renderForecast();
    }

    // Endurance rules: from the route file, can be changed here (not saved)
    function renderRules() {
        const el = document.getElementById('rule-settings');
        if (!el) return;
        if (!ctx || ctx.raceType !== 'endurance') {
            el.innerHTML = `<legend>Race rules</legend><div class="st-small">${ctx ? 'Time trial: sail the course as fast as possible.' : 'Load a route first.'}</div>`;
            return;
        }
        el.innerHTML = `<legend>Race rules <em>(endurance, ${S.formatDuration(ctx.durationS)})</em></legend>
            <label class="st-field">Lap in progress may be finished after the time
                <select id="rule-finish-after"><option value="yes">yes</option><option value="no">no</option></select></label>
            <label class="st-field" id="rule-tie-row">Tie-breaker
                <select id="rule-tie"><option value="lastLapTime">finish time of the last lap</option>
                <option value="lastLapDistance">distance into the unfinished lap</option></select></label>
            <label class="st-field">Margin for the last lap <em>s</em>
                <input type="number" id="rule-margin" min="0" step="10"></label>
            <div class="st-small">Rules come from the route file; a change here is not saved in it. The margin: the
                last lap is planned to start (or the last full lap to end) this long before the time is up.</div>`;
        const mg = document.getElementById('rule-margin');
        mg.value = ctx.lapMarginS;
        mg.onchange = () => {
            const v = parseFloat(mg.value);
            if (!(v >= 0)) return;
            ctx.lapMarginS = v; localStorage.setItem('strategy.lapMarginS', String(v));
            live.memories = {}; renderLive();
        };
        const fa = document.getElementById('rule-finish-after'), tie = document.getElementById('rule-tie');
        fa.value = ctx.finishAfterTimeEnds ? 'yes' : 'no';
        tie.value = ctx.tieBreaker;
        document.getElementById('rule-tie-row').style.display = ctx.finishAfterTimeEnds ? 'none' : '';
        fa.onchange = () => { ctx.finishAfterTimeEnds = fa.value === 'yes'; live.memories = {}; renderRules(); renderLive(); };
        tie.onchange = () => { ctx.tieBreaker = tie.value; live.memories = {}; renderLive(); };
    }

    // One input per zone speed: motor power while sailing at that limit.
    // Every zone with that speed (in every lap) uses it. Zone speeds that only
    // other route options have are listed too, for the route comparison.
    //
    // The values can be calculated with the boat model: speed–power relation at the
    // limit. A calculated value follows changes of the boat
    // model; one that is typed in is the user's own and is only replaced with its "=".
    S.refreshZoneSettings = () => renderZoneSettings();
    let zoneNote = '';
    function calcZone(type) {
        zonePowers.byType[type] = Math.round(S.motorPower(boat, S.parseSpeedLimit(type)));
        zonePowers.calc[type] = true;
    }
    function saveZones() {
        saveSettings('strategy.zonePowers', zonePowers);
        applyZonePowers();
    }
    function recalcZones() {
        Object.keys(zonePowers.calc).forEach(type => calcZone(type));
        zoneNote = '';
        saveZones();
    }
    function renderZoneSettings() {
        const el = document.getElementById('zone-settings');
        if (!el) return;
        let html = '<legend>Speed zones <em>(motor power at the zone speed)</em></legend>';
        const speeds = [];
        (ctx ? ctx.lapZones : []).forEach(z => {
            let g = speeds.find(g => g.type === z.type);
            if (!g) speeds.push(g = { type: z.type, vMaxMs: z.vMaxMs, count: 0, lengthM: 0 });
            g.count++;
            g.lengthM += z.toM - z.fromM;
        });
        const options = S.getRouteOptions ? S.getRouteOptions().list : [];
        options.forEach(o => (o.route.waypoints || []).forEach(w => {
            const v = S.parseSpeedLimit(w.segmentToNext);
            if (v !== null && !speeds.some(g => g.type === w.segmentToNext))
                speeds.push({ type: w.segmentToNext, vMaxMs: v, count: 0, lengthM: 0 });
        }));
        speeds.forEach(g => { const p = zonePowers.byType[g.type]; g.powerW = typeof p === 'number' && isFinite(p) ? p : null; });
        if (!ctx && !speeds.length) html += '<div class="st-small">Load a route to set the zones.</div>';
        else if (!speeds.length) html += '<div class="st-small">This route has no speed zones.</div>';
        else {
            speeds.sort((a, b) => a.vMaxMs - b.vMaxMs);
            html += speeds.map(g => {
                const calc = zonePowers.calc[g.type];
                const from = g.powerW === null ? '' : calc === undefined ? ' · own value' : ' · calculated';
                const where = g.count ? `${g.count} zone${g.count > 1 ? 's' : ''}, ${(g.lengthM / 1000).toFixed(2)} km/lap`
                    : 'only in other route options';
                return `<label class="st-field"><span>${S.msToKmh(g.vMaxMs).toFixed(1)} km/h
                            <em>${where}${from}</em></span>
                        <input type="number" step="5" min="0" placeholder="W" data-speed-type="${g.type}"
                            value="${g.powerW ?? ''}">
                        <button type="button" class="cp-btn" data-zone-calc="${g.type}" title="Calculate this one from the boat model">=</button></label>`;
            }).join('') + `
                <button type="button" class="cp-btn" id="zone-calc-all">Calculate from the boat model</button>
                <span id="zone-note" class="st-small">${zoneNote}</span>
                <div class="st-small">Motor power in W at that speed, used by all solvers for every zone with that speed. "=" fills in the
                    value from the boat model. The solvers predict the sun themselves (S1: panel area × efficiency × forecast).
                    Empty: S1 cannot calculate, S2 to S4 use their own estimate.</div>`;
        }
        el.innerHTML = html;
        el.querySelectorAll('[data-speed-type]').forEach(inp => inp.addEventListener('change', () => {
            const v = parseFloat(inp.value);
            if (!(v >= 0)) delete zonePowers.byType[inp.dataset.speedType];
            else zonePowers.byType[inp.dataset.speedType] = v;
            delete zonePowers.calc[inp.dataset.speedType];
            zoneNote = '';
            saveZones();
            renderZoneSettings();
            renderLive();
        }));
        if (!document.getElementById('zone-calc-all')) return;
        const calculate = types => {
            types.forEach(calcZone);
            saveZones();
            renderZoneSettings();
            renderLive();
        };
        el.querySelectorAll('[data-zone-calc]').forEach(btn => btn.onclick = e => {
            e.preventDefault();
            zoneNote = '';
            calculate([btn.dataset.zoneCalc]);
        });
        document.getElementById('zone-calc-all').onclick = () => {
            const own = speeds.filter(g => g.powerW !== null && zonePowers.calc[g.type] === undefined);
            zoneNote = own.length ? `Kept your own value for ${own.map(g => S.msToKmh(g.vMaxMs).toFixed(1)).join(', ')} km/h.` : 'Done.';
            calculate(speeds.filter(g => !own.includes(g)).map(g => g.type));
        };
    }
    function renderBoatDerived() {
        const el = document.getElementById('boat-derived');
        if (!el) return;
        renderCurve();
        const v1000 = S.msToKmh(S.speedForMotor(boat, 1000));
        const p20 = S.motorPower(boat, S.kmhToMs(20));
        const vMax = S.msToKmh(S.speedForMotor(boat, boat.maxMotorPowerW));
        el.textContent = `1000 W motor → ${v1000.toFixed(1)} km/h · 20 km/h needs ${p20.toFixed(0)} W · top speed ${vMax.toFixed(1)} km/h`;
    }

    // ── Charts ───────────────────────────────────────────────────────────────
    // Minimal line chart: x = race time (seconds, shown as h:mm), null y breaks the line.
    // yMin: a number, or 'auto' to fit the data (for values that are not near 0).
    // series: [{ label, color, points: [[x, y]], dash, width, dots }] · dots: draw points, no line
    // xFormat: label of an x value (default: race time h:mm) · xMin: left end of the x axis
    function drawChart(canvas, { title, series, xMax, xMin = 0, yMin = 0, yMaxMin = null, yFormat = v => +v.toFixed(1),
                                 xFormat = x => `${Math.floor(x / 3600)}:${String(Math.floor(x % 3600 / 60)).padStart(2, '0')}`, marks = [] }) {
        const dpr = window.devicePixelRatio || 1;
        const W = canvas.clientWidth, H = canvas.clientHeight;
        canvas.width = W * dpr; canvas.height = H * dpr;
        const g = canvas.getContext('2d');
        g.setTransform(dpr, 0, 0, dpr, 0, 0);
        g.clearRect(0, 0, W, H);
        g.font = '11px sans-serif';

        // Legend (wraps) above the plot
        let lx = 50, ly = 30;
        g.fillStyle = '#222'; g.font = 'bold 12px sans-serif'; g.fillText(title, 8, 14); g.font = '11px sans-serif';
        series.forEach(s => {
            const w = g.measureText(s.label).width + 30;
            if (lx + w > W - 8) { lx = 50; ly += 14; }
            g.strokeStyle = s.color; g.fillStyle = s.color; g.lineWidth = 2; g.setLineDash(s.dash || []);
            if (s.dots) { g.beginPath(); g.arc(lx + 9, ly - 4, 3.5, 0, 2 * Math.PI); g.fill(); }
            else { g.beginPath(); g.moveTo(lx, ly - 4); g.lineTo(lx + 18, ly - 4); g.stroke(); }
            g.setLineDash([]); g.fillStyle = '#333'; g.fillText(s.label, lx + 22, ly);
            lx += w;
        });

        const pad = { l: 50, r: 12, t: ly + 10, b: 22 };
        const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
        const auto = yMin === 'auto';
        let yMax = yMaxMin ?? -Infinity, lo = Infinity;
        series.forEach(s => s.points.forEach(([, y]) => {
            if (y === null || !isFinite(y)) return;
            if (y > yMax) yMax = y;
            if (y < lo) lo = y;
        }));
        if (auto) {
            if (!isFinite(lo)) { lo = 0; yMax = 1; }
            const pad = (yMax - lo) * 0.08 || Math.abs(yMax) * 0.05 || 1;
            yMin = lo - pad; yMax += pad;
        } else {
            if (!isFinite(yMax) || yMax <= yMin) yMax = yMin + 1;
            if (yMax > 0) yMax = niceCeil(yMax);
        }
        xMax = Math.max(xMin + 1e-6, xMax);
        const X = x => pad.l + ((x - xMin) / (xMax - xMin)) * pw;
        const Y = y => pad.t + ph - ((y - yMin) / (yMax - yMin)) * ph;

        // Grid + axes
        g.strokeStyle = '#e5e5e5'; g.lineWidth = 1; g.fillStyle = '#666';
        for (let i = 0; i <= 5; i++) {
            const y = yMin + (yMax - yMin) * i / 5;
            g.beginPath(); g.moveTo(pad.l, Y(y)); g.lineTo(pad.l + pw, Y(y)); g.stroke();
            g.textAlign = 'right'; g.fillText(yFormat(y), pad.l - 4, Y(y) + 4);
        }
        const xStep = niceStep((xMax - xMin) / 8);
        for (let x = Math.ceil(xMin / xStep) * xStep; x <= xMax + 1e-9; x += xStep) {
            g.beginPath(); g.moveTo(X(x), pad.t); g.lineTo(X(x), pad.t + ph); g.stroke();
            g.textAlign = 'center';
            g.fillText(xFormat(x), X(x), pad.t + ph + 14);
        }
        // Vertical marks: [{ x, color, label }]
        marks.forEach(mk => {
            if (mk.x < xMin || mk.x > xMax) return;
            g.strokeStyle = mk.color || '#999'; g.setLineDash([3, 3]);
            g.beginPath(); g.moveTo(X(mk.x), pad.t); g.lineTo(X(mk.x), pad.t + ph); g.stroke();
            g.setLineDash([]); g.fillStyle = mk.color || '#999'; g.textAlign = 'left';
            if (!mk.label) return;
            const lw = g.measureText(mk.label).width;       // left of the line when it would not fit
            g.fillText(mk.label, X(mk.x) + 3 + lw > W ? X(mk.x) - 3 - lw : X(mk.x) + 3, pad.t + 10);
        });
        g.textAlign = 'left';

        // Lines (or dots)
        series.forEach(s => {
            if (s.dots) {
                g.fillStyle = s.color;
                s.points.forEach(([x, y]) => {
                    if (y === null || !isFinite(y) || x < xMin || x > xMax) return;
                    g.beginPath(); g.arc(X(x), Y(y), 3.5, 0, 2 * Math.PI); g.fill();
                });
                return;
            }
            g.strokeStyle = s.color; g.lineWidth = s.width || 1.5; g.setLineDash(s.dash || []);
            g.beginPath();
            let pen = false;
            s.points.forEach(([x, y]) => {
                if (y === null || !isFinite(y)) { pen = false; return; }
                if (pen) g.lineTo(X(x), Y(y)); else { g.moveTo(X(x), Y(y)); pen = true; }
            });
            g.stroke();
        });
        g.setLineDash([]);
    }

    S.drawChart = drawChart;

    function niceCeil(v) {
        const p = Math.pow(10, Math.floor(Math.log10(v)));
        return [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(m => m * p).find(c => c >= v);
    }
    function niceStep(raw) {
        if (raw < 60) {                      // a distance axis (km): 1, 2, 5, 10, 20 …
            const p = Math.pow(10, Math.floor(Math.log10(raw)));
            return [1, 2, 5, 10].map(k => k * p).find(s => s >= raw * 0.999);
        }
        const steps = [60, 120, 300, 600, 900, 1200, 1800, 3600, 7200, 10800];
        return steps.find(s => s >= raw) || 10800;
    }

    // ── Init ─────────────────────────────────────────────────────────────────
    document.addEventListener('DOMContentLoaded', () => {
        buildSimPanel();
        if (live.raceStartMs !== null) S.setRaceStartMs(live.raceStartMs);   // restart the clock after a reload
        renderLive();
        // Solvers registered later (e.g. from the console) show up too
        S.onSolversChanged = () => renderLive();
    });
})(window.Strategy);
