// ─── RACE SIMULATOR ───────────────────────────────────────────────────────────
// Sails a virtual boat through the whole race in fixed time steps.
//
// - One solver (the "driver") controls the boat: its target power or speed is
//   what the boat does until the next solver update.
// - ALL registered solvers are run on every solver update and their outputs
//   are logged, so you can compare what each would have recommended.
// - The "true" boat can differ from the boat model the solvers assume
//   (ctx.boat), to test how robust a solver is to a wrong model.
// - Each measurement can be switched off, to test solvers with missing data.
//
// Physics (quasi-steady):
//   water speed follows the commanded speed with time constant speedTauS
//   P_elec = aux + k·v^n / η   (true boat)
//   ground speed = water speed + current
//   battery: dE = (P_solar − P_elec)·dt, clamped to [0, capacity].
//   Solar power that does not fit in a full battery is wasted.
//   With an empty battery the motor only gets the solar power.
//   In speed-limited zones the driver never exceeds the limit (ground speed).

window.Strategy = window.Strategy || {};

(function (S) {
    S.SENSORS = [
        { key: 'soc',             label: 'State of charge' },
        { key: 'batteryEnergyWh', label: 'Battery energy (Wh)' },
        { key: 'solarPowerW',     label: 'Solar power' },
        { key: 'velocityMs',      label: 'Velocity (GPS)' },
        { key: 'motorPowerW',     label: 'Motor power' },
        { key: 'socPerHour',      label: 'SoC decay per hour' },   // SoC fraction per hour, battery drain incl. solar
    ];

    S.defaultSimParams = () => ({
        driverId: null,          // solver that controls the boat
        dtS: 1,                  // physics step
        solverIntervalS: 5,      // how often solvers are run
        logIntervalS: 10,        // how often a sample is stored for charts
        maxSimTimeS: 24 * 3600,  // safety stop
        initialSoc: 1.0,
        initialSpeedKmh: 15,     // what the crew does until the driver gives its first advice
        startClock: '11:00',     // time of day the race starts
        speedTauS: 8,            // how quickly the boat reaches a new speed
        currentMs: 0,            // water current along the course (+ = helping)
        solar: {
            mode: 'bell',        // 'bell' (sun curve) | 'constant' | 'forecast' (real irradiance forecast)
            peakW: 800,          // bell: power at solar noon / constant: power / forecast: PV power at 1000 W/m²
            forecastFactor: 1,   // forecast mode: true sun = forecast × this (e.g. 0.8 = forecast 25 % too sunny)
            sunrise: '06:00',
            sunset: '21:00',
            cloudiness: 0,       // 0 = clear … 1 = heavy random clouds
            seed: 1,             // clouds are random but repeatable per seed
        },
        truth: {                 // true boat = solver boat model × these factors
            dragKFactor: 1,
            efficiencyFactor: 1,
            auxPowerW: null,     // null = same as the boat model
            capacityFactor: 1,
        },
        sensors: Object.fromEntries(S.SENSORS.map(s => [s.key, true])),
    });

    S.parseClock = str => {
        const [h, m = 0, s = 0] = String(str).split(':').map(Number);
        return (h || 0) * 3600 + m * 60 + s;
    };

    S.formatDuration = s => {
        if (s === null || s === undefined || !isFinite(s)) return '–';
        s = Math.round(s);
        const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
        return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    };

    // "1 h 12 min 46 s" (time still to go)
    S.formatHms = s => {
        if (s === null || s === undefined || !isFinite(s)) return '–';
        s = Math.max(0, Math.round(s));
        const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
        return (h ? `${h} h ` : '') + (h || m ? `${m} min ` : '') + `${sec} s`;
    };

    // Finish time as a clock time from now: "14:32:10 (in 1 h 12 min 46 s)".
    // clockTimeS = time of day now (s); inS = seconds from now to the finish.
    S.formatFinish = (clockTimeS, inS) => {
        if (inS === null || inS === undefined || !isFinite(inS)) return '–';
        if (clockTimeS === null || clockTimeS === undefined) return `in ${S.formatHms(inS)}`;
        const clock = S.formatDuration((clockTimeS + inS) % 86400).padStart(8, '0');
        return `${clock} (in ${S.formatHms(inS)})`;
    };

    // Small seeded random generator, so cloud patterns are repeatable.
    function mulberry32(seed) {
        return function () {
            seed |= 0; seed = seed + 0x6D2B79F5 | 0;
            let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 4294967296;
        };
    }

    // Returns solar(clockTimeS) → watts. forecast: ctx.forecast, for mode 'forecast'.
    S.makeSolarModel = function (solar, forecast) {
        const rise = S.parseClock(solar.sunrise), set = S.parseClock(solar.sunset);
        const rand = mulberry32(solar.seed || 1);
        const blockS = 300;          // clouds change every 5 minutes, smoothly
        const blocks = [];
        const cloudAt = i => {
            while (blocks.length <= i) {
                // Mostly clear with occasional deep dips when cloudiness is high
                const r = rand();
                blocks.push(1 - solar.cloudiness * (r < 0.5 ? r * 0.6 : 0.3 + r * 0.7));
            }
            return blocks[i];
        };
        return clock => {
            let p;
            if (solar.mode === 'constant') p = solar.peakW;
            else if (solar.mode === 'forecast') {
                if (!forecast) throw new Error('solar profile "forecast" needs a loaded forecast');
                // the forecast as fetched, with its cloud detail (the solvers see it smoothed)
                p = solar.peakW * (forecast.rawAtClock || forecast.atClock)(clock) / 1000 * (solar.forecastFactor ?? 1);
            } else {
                const x = (clock - rise) / (set - rise);
                p = x <= 0 || x >= 1 ? 0 : solar.peakW * Math.sin(Math.PI * x);
            }
            if (solar.cloudiness > 0) {
                const f = clock / blockS, i = Math.floor(Math.max(0, f)), w = f - i;
                p *= cloudAt(i) * (1 - w) + cloudAt(i + 1) * w;
            }
            return Math.max(0, p);
        };
    };

    // Runs one complete race. Returns { summary, samples, solverLog }.
    // Ranking of two simulation summaries (negative: a is better)
    S.compareSummaries = function (ctx, a, b) {
        if (ctx.raceType === 'timetrial') return a.timeS - b.timeS;
        if (a.score.laps !== b.score.laps) return b.score.laps - a.score.laps;
        return a.score.higherIsBetter ? b.score.tie - a.score.tie : a.score.tie - b.score.tie;
    };

    S.runSimulation = function (ctx, params) {
        const P = params;
        const model = ctx.boat;
        const truth = {
            ...model,
            dragK: model.dragK * P.truth.dragKFactor,
            drivetrainEfficiency: Math.min(1, model.drivetrainEfficiency * P.truth.efficiencyFactor),
            curveScale: P.truth.dragKFactor / P.truth.efficiencyFactor,      // the same for an own formula
            auxPowerW: P.truth.auxPowerW ?? model.auxPowerW,
            batteryCapacityWh: model.batteryCapacityWh * P.truth.capacityFactor,
        };
        const solarAt = S.makeSolarModel(P.solar, ctx.forecast);
        const startClock = S.parseClock(P.startClock);
        const dt = P.dtS;
        const capWh = truth.batteryCapacityWh;
        const vMaxMotor = S.speedForMotor(truth, truth.maxMotorPowerW);
        const tt = ctx.raceType === 'timetrial';

        let t = 0, covered = 0, vWater = 0, energyWh = capWh * P.initialSoc;
        let pMotor = truth.auxPowerW, pSolar = solarAt(startClock);
        // { by: 'power'|'speed', value } — the start speed until the driver advises
        let command = { by: 'speed', value: S.kmhToMs(P.initialSpeedKmh ?? 15) };
        let nextSolverT = 0, nextLogT = 0;
        let wastedWh = 0, harvestedWh = 0, usedWh = 0, emptyS = 0, driverNotOkCount = 0;
        let endReason = null, finishT = null;
        const memories = {};
        const samples = [], solverLog = [];

        const lapEnd = d => (Math.floor(d / ctx.lapDistanceM) + 1) * ctx.lapDistanceM;
        let endurancePastTime = false, enduranceTargetM = null;
        let lastMoveT = 0, lastMoveCovered = 0;
        const lapTimes = [];          // race time at which each lap was completed

        while (true) {
            const clock = startClock + t;
            pSolar = solarAt(clock);
            const limit = ctx.speedLimitAt(covered);

            // ── Solvers ──
            if (t >= nextSolverT) {
                nextSolverT += P.solverIntervalS;
                const vNow = Math.max(0, vWater + P.currentMs);
                const m = {
                    soc: energyWh / capWh,
                    batteryEnergyWh: energyWh,
                    solarPowerW: pSolar,
                    velocityMs: vNow,
                    motorPowerW: pMotor - truth.auxPowerW,   // motor only, like a motor display (pMotor includes aux)
                    // net battery drain per hour (sun included)
                    socPerHour: (pMotor - pSolar) / capWh,
                };
                const measurements = {};
                S.SENSORS.forEach(s => { if (P.sensors[s.key] && m[s.key] !== null) measurements[s.key] = m[s.key]; });
                const state = S.makeRaceState(ctx, { elapsedS: t, distanceCoveredM: covered, clockTimeS: clock, measurements });
                const results = S.runAllSolvers(ctx, state, memories);
                solverLog.push({ t, covered, results: results.map(r => ({
                    id: r.id, status: r.status, targetPowerW: r.targetPowerW, targetSpeedMs: r.targetSpeedMs,
                    predictedEndSoc: r.predictedEndSoc, predictedFinishS: r.predictedFinishS,
                    info: r.info, missing: r.missing, error: r.error })) });
                const drv = results.find(r => r.id === P.driverId);
                if (drv && drv.status === 'ok' && drv.driveBy) {
                    command = drv.driveBy === 'speed'
                        ? { by: 'speed', value: drv.targetSpeedMs }
                        : { by: 'power', value: drv.targetPowerW };
                } else driverNotOkCount++;   // keep the last command
            }

            // ── Boat ──
            let vCmd = !command ? 0
                : command.by === 'speed' ? command.value
                : S.speedForMotor(truth, Math.min(command.value, truth.maxMotorPowerW));
            vCmd = Math.min(Math.max(0, vCmd), vMaxMotor);
            if (limit !== null) vCmd = Math.min(vCmd, Math.max(0, limit - P.currentMs));
            vWater += (vCmd - vWater) * Math.min(1, dt / P.speedTauS);
            pMotor = S.powerForSpeed(truth, vWater);

            // Empty battery: the motor only gets what the sun gives
            const net = pSolar - pMotor;
            if (energyWh + net * dt / 3600 < 0) {
                pMotor = pSolar + energyWh * 3600 / dt;
                vWater = S.speedForPower(truth, pMotor);
                emptyS += dt;
            }
            energyWh += (pSolar - pMotor) * dt / 3600;
            harvestedWh += pSolar * dt / 3600;
            usedWh += pMotor * dt / 3600;
            if (energyWh > capWh) { wastedWh += energyWh - capWh; energyWh = capWh; }
            if (energyWh < 0) energyWh = 0;

            const vGround = Math.max(0, vWater + P.currentMs);
            const prevCovered = covered;
            covered += vGround * dt;
            t += dt;
            while (ctx.lapDistanceM > 0 && covered >= (lapTimes.length + 1) * ctx.lapDistanceM) {
                const lineM = (lapTimes.length + 1) * ctx.lapDistanceM;
                lapTimes.push(t - dt + dt * (lineM - prevCovered) / Math.max(1e-9, covered - prevCovered));
            }

            if (t >= nextLogT) {
                nextLogT += P.logIntervalS;
                samples.push({ t, covered, soc: energyWh / capWh, energyWh, vGround, vWater,
                               pMotor: Math.max(0, pMotor - truth.auxPowerW), pSolar, limitMs: limit, cmdPowerW: command && command.by === 'power' ? command.value : null });
            }

            // ── End conditions ──
            if (tt && covered >= ctx.totalDistanceM) {
                // interpolate the exact moment the line was crossed
                finishT = t - dt + dt * (ctx.totalDistanceM - prevCovered) / Math.max(1e-9, covered - prevCovered);
                covered = ctx.totalDistanceM;
                endReason = 'finished';
                break;
            }
            if (!tt && t >= ctx.durationS && !endurancePastTime) {
                endurancePastTime = true;
                if (!ctx.finishAfterTimeEnds) { endReason = 'time up'; finishT = t; break; }
                enduranceTargetM = lapEnd(covered);
            }
            if (endurancePastTime && covered >= enduranceTargetM) {
                endReason = 'time up, lap finished'; finishT = t; break;
            }
            if (t >= P.maxSimTimeS) { endReason = 'stopped: max sim time reached'; break; }
            if (covered - lastMoveCovered > 1) { lastMoveCovered = covered; lastMoveT = t; }
            else if (t - lastMoveT >= 1800) { endReason = 'stopped: boat not moving for 30 min'; break; }
        }

        samples.push({ t, covered, soc: energyWh / capWh, energyWh, vGround: Math.max(0, vWater + P.currentMs),
                       vWater, pMotor, pSolar, limitMs: ctx.speedLimitAt(covered), cmdPowerW: null });

        // Endurance score: laps that count, then the tie-breaker
        let score = null;
        if (!tt) {
            const L = ctx.lapDistanceM;
            if (ctx.finishAfterTimeEnds) {
                const laps = lapTimes.length;
                score = { laps, tieLabel: 'finish time', tie: laps ? lapTimes[laps - 1] : Infinity, higherIsBetter: false };
            } else {
                const laps = lapTimes.filter(x => x <= ctx.durationS + 1e-6).length;
                score = ctx.tieBreaker === 'lastLapDistance'
                    ? { laps, tieLabel: 'm into the last lap', tie: covered - laps * L, higherIsBetter: true }
                    : { laps, tieLabel: 'last lap done at', tie: laps ? lapTimes[laps - 1] : Infinity, higherIsBetter: false };
            }
        }
        return {
            summary: {
                score,
                lapTimes,
                driverId: P.driverId,
                endReason,
                finished: endReason !== null && !endReason.startsWith('stopped'),
                timeS: finishT ?? t,
                distanceM: covered,
                laps: ctx.lapDistanceM > 0 ? covered / ctx.lapDistanceM : 0,
                averageSpeedMs: covered / Math.max(1, finishT ?? t),
                finalSoc: energyWh / capWh,
                finalEnergyWh: energyWh,
                emptyBatteryS: emptyS,
                wastedSolarWh: wastedWh,
                harvestedSolarWh: harvestedWh,
                usedWh,
                driverNotOkCount,
            },
            samples,
            solverLog,
        };
    };
})(window.Strategy);
