// ─── SOLAR IRRADIANCE FORECAST ────────────────────────────────────────────────
// Global horizontal irradiance (GHI, W/m²: direct + diffuse sun on a flat
// surface, Open-Meteo's shortwave_radiation) from Open-Meteo (free, no API key).
// GHI is what flat panels on a boat that keeps turning receive; a tilted-panel
// value would only help for panels that face one fixed direction.
//
// Clouds differ from place to place, so the forecast is fetched for up to 5
// points spread along the route (one request) and averaged. The UI fetches it
// when a route is loaded and keeps the last one in localStorage, so it still
// works without internet.
//
// The solvers use the forecast SMOOTHED over 1 hour (a moving average). A
// weather model cannot time a single cloud to the quarter hour, and a forecast
// dip at the moment the solar ratio is measured (measured W ÷ forecast W/m²)
// would scale the sun of the whole race wrongly. The average keeps the total
// energy of the day about the same.
//
// ctx.forecast (set by the UI) = {
//     at(epochMs)      → W/m² at that moment, smoothed (linear between points)
//     atClock(clockS)  → W/m² at that time of day TODAY, smoothed (seconds since
//                        midnight; values past 86400 run into tomorrow). This is
//                        what the solvers use: state.clockTimeS is a time of day.
//     rawAt(epochMs), rawAtClock(clockS) → the same without smoothing (used by
//                        the simulator as the "true" sun)
//     source, lat, lng (the route's first point), places: [{ lat, lng }],
//     fetchedAt, points: [{ t: epochMs, g: W/m² }] (raw, as fetched)
// }

window.Strategy = window.Strategy || {};

(function (S) {
    const API = 'https://api.open-meteo.com/v1/forecast';
    const SMOOTH_WINDOW_S = 3600;      // moving average over this window, centred

    // Up to n points spread evenly by distance along the route: from the first
    // point to the last one, or for a loop (whose end is back at the start) evenly
    // round the lap. Points closer than ~100 m count once.
    S.forecastPlaces = function (waypoints, isLoop = false, n = 5) {
        const wps = (waypoints || []).filter(w => isFinite(w.lat) && isFinite(w.lng));
        if (!wps.length) return [];
        const cum = [0];
        for (let i = 1; i < wps.length; i++)
            cum.push(cum[i - 1] + (wps[i - 1].segmentDistanceM ?? Math.hypot(
                (wps[i].lat - wps[i - 1].lat) * 111320,
                (wps[i].lng - wps[i - 1].lng) * 111320 * Math.cos(wps[i].lat * Math.PI / 180))));
        const total = cum[cum.length - 1], out = [];
        for (let k = 0; k < n; k++) {
            const target = n === 1 ? 0 : total * k / (isLoop ? n : n - 1);
            let i = 0;
            while (i < wps.length - 1 && cum[i] < target) i++;
            const p = { lat: +wps[i].lat.toFixed(3), lng: +wps[i].lng.toFixed(3) };
            if (!out.some(q => q.lat === p.lat && q.lng === p.lng)) out.push(p);
        }
        return out;
    };

    // Fetch the forecast for one or more places and average them. Open-Meteo
    // gives each value as the mean over the PRECEDING interval, so it is placed
    // at the middle of that interval.
    S.fetchSolarForecast = async function (places) {
        if (!places.length) throw new Error('no route points');
        const url = `${API}?latitude=${places.map(p => p.lat.toFixed(3)).join(',')}` +
            `&longitude=${places.map(p => p.lng.toFixed(3)).join(',')}` +
            '&minutely_15=shortwave_radiation&hourly=shortwave_radiation&timezone=auto&forecast_days=3';
        const res = await fetch(url);
        if (!res.ok) throw new Error(`forecast request failed (HTTP ${res.status})`);
        let json = await res.json();
        const all = Array.isArray(json) ? json : [json];      // several places: one answer each
        const offsetMs = (all[0].utc_offset_seconds || 0) * 1000;
        // Mean over the places of each time step (places without a value are left out)
        const series = (key, stepS) => {
            const block0 = all[0][key];
            if (!block0 || !block0.time) return [];
            return block0.time.map((t, i) => {
                const vals = all.map(r => r[key] && r[key].shortwave_radiation[i]).filter(g => g !== null && isFinite(g));
                return { t: Date.parse(t + 'Z') - offsetMs - stepS * 500,
                         g: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null };
            }).filter(p => p.g !== null);
        };
        let points = series('minutely_15', 900), source = '15-minute';
        if (points.length < 8) { points = series('hourly', 3600); source = 'hourly'; }
        if (!points.length) throw new Error('the forecast has no irradiance data');
        return { lat: places[0].lat, lng: places[0].lng, places, fetchedAt: Date.now(), source, points };
    };

    // Centred moving average over windowS: each point becomes the mean of the
    // points within ±windowS/2, the two at exactly the edge counting half (so
    // with 15-minute points it is a true 1-hour mean). Hourly data is already a
    // 1-hour mean and stays as it is. At the ends of the data the window is cut.
    S.smoothIrradiance = function (pts, windowS = SMOOTH_WINDOW_S) {
        const half = windowS * 500;    // ms
        return pts.map((p, i) => {
            let sum = 0, w = 0;
            for (let j = i; j >= 0 && p.t - pts[j].t <= half + 1; j--) {
                const wj = p.t - pts[j].t > half - 1 ? 0.5 : 1;
                if (j !== i) { sum += wj * pts[j].g; w += wj; }
            }
            for (let j = i; j < pts.length && pts[j].t - p.t <= half + 1; j++) {
                const wj = pts[j].t - p.t > half - 1 ? 0.5 : 1;
                sum += wj * pts[j].g; w += wj;
            }
            return { t: p.t, g: sum / w };
        });
    };

    // Lookup with linear interpolation between points
    function lookup(pts) {
        return ms => {
            if (!pts.length || ms <= pts[0].t) return pts.length ? pts[0].g : 0;
            if (ms >= pts[pts.length - 1].t) return 0;          // beyond the forecast: assume no sun
            let lo = 0, hi = pts.length - 1;
            while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].t <= ms) lo = mid; else hi = mid; }
            const a = pts[lo], b = pts[hi];
            return Math.max(0, a.g + (b.g - a.g) * (ms - a.t) / (b.t - a.t));
        };
    }

    // Wrap fetched (or cached) data with lookup functions.
    S.makeForecast = function (data) {
        const pts = data.points.slice().sort((a, b) => a.t - b.t);
        const at = lookup(S.smoothIrradiance(pts)), rawAt = lookup(pts);
        let dayStart = 0, dayEnd = 0;
        const today = () => {
            const now = Date.now();
            if (now >= dayEnd) {
                const d = new Date(now); d.setHours(0, 0, 0, 0);
                dayStart = d.getTime();
                d.setDate(d.getDate() + 1); dayEnd = d.getTime();
            }
            return dayStart;
        };
        return { ...data, points: pts, smoothedS: SMOOTH_WINDOW_S, at, atClock: clockS => at(today() + clockS * 1000),
                 rawAt, rawAtClock: clockS => rawAt(today() + clockS * 1000) };
    };
})(window.Strategy);
