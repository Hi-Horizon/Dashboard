// ─── RACE CONTEXT ─────────────────────────────────────────────────────────────
// Turns a route JSON (from the route editor) into everything a solver needs to
// know about the race, and builds the per-update RaceState snapshot that every
// solver receives.
//
// Units everywhere: metres, seconds, m/s, watts, watt-hours. SoC is 0..1.
//
// Distances are measured ALONG THE RACE from the start line: 0 at the start,
// lapDistanceM after one lap, totalDistanceM at the finish (time trial).

window.Strategy = window.Strategy || {};

(function (S) {
    const EARTH_R = 6371000; // same radius Leaflet uses, so distances match the viewer

    // ── Boat model ───────────────────────────────────────────────────────────
    // What the solvers ASSUME about the boat. The simulator can use a different
    // "true" boat (see simulator.js) to test how robust a solver is.
    //
    //   P_elec = auxPowerW + dragK · v^dragExponent / drivetrainEfficiency
    //   or, with curveType 'own': auxPowerW + your own formula (see powerCurve.js)
    //
    S.defaultBoatModel = () => ({
        batteryCapacityWh: 1400,
        dragK: 5,                 // W per (m/s)^n of shaft power
        dragExponent: 3,
        drivetrainEfficiency: 0.8,
        curveType: 'drag',        // 'drag' = k·vⁿ/η, 'own' = curveFormula
        curveFormula: '',         // own motor power in W, e.g. '0.12*v^3 + 2*v'
        curveUnit: 'km/h',        // unit of v in curveFormula: 'km/h' or 'm/s'
        auxPowerW: 20,            // electronics etc., drawn even when stopped
        maxMotorPowerW: 3000,
        panelAreaM2: 5.5,         // for the panel efficiency check and the solar estimate of S1
        panelEfficiency: 0.17,    // 0..1, panels + electronics; only for the solar estimate of S1
    });

    // SoC decay per km (fraction) from the decay per hour and the speed (m/s) it was
    // measured at; null when (nearly) standing still.
    S.socPerKm = (socPerHour, vMs) => vMs > 0.3 ? socPerHour / (vMs * 3.6) : null;
    S.kmhToMs = kmh => kmh / 3.6;
    S.msToKmh = ms => ms * 3.6;

    // 'normal' / null → no limit; '6kmh' / '12.5kmh' → m/s
    S.parseSpeedLimit = typeId => {
        if (!typeId || typeId === 'normal') return null;
        const m = /^(\d+(?:\.\d+)?)kmh$/.exec(typeId);
        return m ? parseFloat(m[1]) / 3.6 : null;
    };

    function haversine(a, b) {
        const φ1 = a.lat * Math.PI / 180, φ2 = b.lat * Math.PI / 180;
        const dφ = φ2 - φ1, dλ = (b.lng - a.lng) * Math.PI / 180;
        const h = Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
        return 2 * EARTH_R * Math.asin(Math.sqrt(h));
    }

    // ── Context ──────────────────────────────────────────────────────────────
    // Static description of the race. Built once when a route loads.
    S.buildRaceContext = function (routeData, boat) {
        const wps = routeData.waypoints || [];

        // Segments of one lap, with cumulative distance
        const segments = [];
        let d = 0;
        for (let i = 0; i < wps.length - 1; i++) {
            const len = wps[i].segmentDistanceM ?? haversine(wps[i], wps[i + 1]);
            segments.push({ index: i, fromM: d, toM: d + len, lengthM: len,
                            type: wps[i].segmentToNext || 'normal',
                            vMaxMs: S.parseSpeedLimit(wps[i].segmentToNext),
                            a: wps[i], b: wps[i + 1] });
            d += len;
        }
        if (routeData.isLoop && wps.length > 1) {
            const a = wps[wps.length - 1], b = wps[0];
            const len = haversine(a, b);
            segments.push({ index: wps.length - 1, fromM: d, toM: d + len, lengthM: len,
                            type: 'normal', vMaxMs: null, a, b, closing: true });
            d += len;
        }
        const lapDistanceM = d;

        // Speed-limited zones of one lap: consecutive segments with the same limit merged.
        // powerW is the motor power (W) while sailing the zone at its limit; it is
        // filled in from the website's zone settings (null = not set).
        const lapZones = [];
        segments.forEach(s => {
            if (s.vMaxMs === null) return;
            const last = lapZones[lapZones.length - 1];
            if (last && last.vMaxMs === s.vMaxMs && Math.abs(last.toM - s.fromM) < 1e-6) last.toM = s.toM;
            else lapZones.push({ zoneIndex: lapZones.length, fromM: s.fromM, toM: s.toM,
                                 vMaxMs: s.vMaxMs, type: s.type, powerW: null });
        });

        // Timing markers: points of the lap where the passing time and SoC are shown
        const timingMarkers = (routeData.timingMarkers || [])
            .filter(t => wps[t.waypointIndex])
            .map((t, i) => ({ name: t.name || `T${i + 1}`,
                              lapM: segments[t.waypointIndex] ? segments[t.waypointIndex].fromM : lapDistanceM }))
            .sort((a, b) => a.lapM - b.lapM);

        const raceType = routeData.raceType === 'endurance' ? 'endurance' : 'timetrial';
        const totalLaps = raceType === 'timetrial' ? (routeData.laps || 1) : null;
        const durationS = raceType === 'endurance'
            ? (routeData.durationHours || 0) * 3600 + (routeData.durationMinutes || 0) * 60
            : null;

        const ctx = {
            raceType,                       // 'timetrial' | 'endurance'
            totalLaps,                      // time trial only
            durationS,                      // endurance only
            finishAfterTimeEnds: !!routeData.finishAfterTimeEnds,
            lapDistanceM,
            totalDistanceM: raceType === 'timetrial' ? lapDistanceM * totalLaps : null,
            segments,                       // one lap
            lapZones,                       // one lap: [{ zoneIndex, fromM, toM, vMaxMs, type, powerW }]
            timingMarkers,                  // one lap: [{ name, lapM }]
            boat: { ...S.defaultBoatModel(), ...(boat || {}) },
        };

        // Speed limit (m/s) at a race distance, or null when unrestricted.
        ctx.speedLimitAt = distM => {
            if (lapDistanceM <= 0) return null;
            const x = ((distM % lapDistanceM) + lapDistanceM) % lapDistanceM;
            const z = lapZones.find(z => x >= z.fromM && x < z.toM);
            return z ? z.vMaxMs : null;
        };

        // All speed-limited zones overlapping [fromM, toM), in race distance
        // (laps unrolled), clipped to the interval.
        ctx.zonesBetween = (fromM, toM) => {
            const out = [];
            if (lapDistanceM <= 0 || toM <= fromM) return out;
            const firstLap = Math.floor(fromM / lapDistanceM);
            const lastLap = Math.floor(toM / lapDistanceM);
            for (let lap = firstLap; lap <= lastLap; lap++) {
                const off = lap * lapDistanceM;
                lapZones.forEach(z => {
                    const a = Math.max(fromM, z.fromM + off), b = Math.min(toM, z.toM + off);
                    if (b > a) out.push({ fromM: a, toM: b, lengthM: b - a, vMaxMs: z.vMaxMs, type: z.type,
                                          zoneIndex: z.zoneIndex, powerW: z.powerW, lap: lap + 1 });
                });
            }
            return out;
        };

        // Map position at a race distance (used to replay simulations on the map).
        ctx.positionAtDistance = distM => {
            if (!segments.length) return null;
            const x = Math.min(lapDistanceM, ((distM % lapDistanceM) + lapDistanceM) % lapDistanceM);
            const s = segments.find(s => x <= s.toM) || segments[segments.length - 1];
            const t = s.lengthM > 0 ? (x - s.fromM) / s.lengthM : 0;
            return { lat: s.a.lat + t * (s.b.lat - s.a.lat), lng: s.a.lng + t * (s.b.lng - s.a.lng) };
        };

        return ctx;
    };

    // ── State ────────────────────────────────────────────────────────────────
    // The snapshot every solver gets on each update. Built from where the boat
    // is and whatever measurements are available right now.
    //
    // live = {
    //   elapsedS,          seconds since the race started
    //   distanceCoveredM,  race distance covered so far
    //   clockTimeS,        optional: time of day in seconds since midnight
    //   measurements,      optional: { soc, batteryEnergyWh, solarPowerW,
    //                                  velocityMs, motorPowerW, ... }
    //                 socPerHour = net SoC decay (sun included) as a fraction per hour;
    //                 decayVelocityMs = optional, the speed at which socPerHour was
    //                 measured (left out = velocityMs)
    //   agesS,             optional: { solarPowerW: 600, ... } how long ago each value
    //                      was measured, in seconds (left out = just now)
    //   exactValues,       optional: true = typed in by hand, so do not smooth them
    // }
    //
    // Measurements that are missing, null or NaN are left out entirely, so a
    // solver can test availability with `'soc' in state.measurements`.
    S.makeRaceState = function (ctx, live) {
        const covered = Math.max(0, live.distanceCoveredM || 0);
        const elapsed = Math.max(0, live.elapsedS || 0);
        const tt = ctx.raceType === 'timetrial';

        const distanceRemainingM = tt ? Math.max(0, ctx.totalDistanceM - covered) : null;
        const timeRemainingS = tt ? null : Math.max(0, ctx.durationS - elapsed);

        // Zones ahead: to the finish (time trial) or the next two laps (endurance;
        // use ctx.zonesBetween for a different horizon).
        const horizonEnd = tt ? ctx.totalDistanceM : covered + 2 * ctx.lapDistanceM;

        const measurements = {};
        Object.entries(live.measurements || {}).forEach(([k, v]) => {
            if (v !== null && v !== undefined && !(typeof v === 'number' && !isFinite(v))) measurements[k] = v;
        });

        return {
            elapsedS: elapsed,
            clockTimeS: live.clockTimeS ?? null,
            distanceCoveredM: covered,
            distanceRemainingM,                 // time trial; null for endurance
            timeRemainingS,                     // endurance; null for time trial
            lap: ctx.lapDistanceM > 0 ? Math.floor(covered / ctx.lapDistanceM) + 1 : 1,
            speedLimitNowMs: ctx.speedLimitAt(covered),
            zonesAhead: ctx.zonesBetween(covered, horizonEnd),
            measurements,
            agesS: live.agesS || {},
            exactValues: !!live.exactValues,
        };
    };
})(window.Strategy);
