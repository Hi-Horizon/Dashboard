// ─── ENERGY PLANNER (shared by all solvers) ───────────────────────────────────
// Plans the rest of the race from:
//   - a drain model:  battery drain (W) at water speed v, before solar
//                     (motor + auxiliary; for Solver 1 the net drain, sun included)
//   - a solar profile: solar power over time from now (constant, or the power
//                      measured now scaled with the irradiance forecast)
// and keeps the SoC between 0 % and 100 % along the route.
//
// Each solver only decides where its model and its solar power now come from;
// S.makeEnergySolver() does the rest and shows, for every model, the advice
// with a constant sun and with the forecast sun.
//
// Method (one stretch of distance)
//   With a fixed amount of energy, the fastest way over a stretch is ONE speed V on
//   every free km; a speed zone is sailed at min(V, its limit). Bisection finds the
//   V that ends the stretch with exactly the target SoC. The solar depends on WHEN
//   you are where, so every candidate speed is followed through time.
//   Where the SoC would leave 0..100 % the race is split at the worst point
//   (arrive exactly empty / full) and both parts are planned again. To see that on
//   open water too, long stretches are cut into parts of 1 km when the sun changes.
//
// Race types
//   Time trial      plan to the finish line.
//   Endurance, the lap in progress may be finished after the time ("A"):
//                   the most laps N whose last lap STARTS before the time is up and
//                   can still be finished. Plan those N laps as fast as possible; if
//                   that reaches the start of lap N too late, sail exactly fast enough
//                   to start it just in time and use what is left for the last lap.
//   Endurance, no finishing after the time, tie-breaker = finish time of the last lap ("B1"):
//                   the most laps N that fit in the time; sail them as fast as possible.
//   Endurance, no finishing after the time, tie-breaker = distance in the last lap ("B2"):
//                   the longest distance that fits in the time (laps follow from it).

window.Strategy = window.Strategy || {};

(function (S) {
    const EPS = 1e-9;
    const V_MIN = S.kmhToMs(0.5);       // slowest speed ever considered
    // Search limit for every solver. Not a property of the boat: advice of exactly
    // 100 km/h means "there is more energy than this race can use".
    S.SPEED_LIMIT_KMH = 100;
    const V_MAX = S.kmhToMs(S.SPEED_LIMIT_KMH);
    const SETTLE_M = 150;               // after a zone, ignore measurements this far (still accelerating)
    const SMOOTH = 0.3;                 // how fast learned values follow new measurements (0..1)
    const G_MIN = 30;                   // W/m²: below this the forecast ratio is not updated
    const CUT_M = 1000, CUT_MAX = 200;  // changing sun: check the SoC every km, at most ~200 parts per plan
    const SOC_TOL = 0.002;              // changing sun: leave SoC violations up to this alone (0.2 %)
    const TABLE_STEP_S = 60, TABLE_SPAN_S = 48 * 3600;

    const pct = f => `${(f * 100).toFixed(1)} %`;
    const pctKm = f => `${(f * 100).toFixed(2)} %/km`;
    const pctH = f => `${(f * 100).toFixed(1)} %/h`;
    const km = m => (m / 1000).toFixed(2);
    const kmh = v => `${S.msToKmh(v).toFixed(1)} km/h`;
    const signed = x => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(0)}`;
    // Plan read-out: smaller speed changes than this are one phase
    const PHASE_KMH = 1;
    S.PLAN_PHASE_KMH = PHASE_KMH;
    S.fmt = { pct, pctKm, pctH, km, kmh, signed };

    // Smallest v in [lo, hi] with f(v) >= y, for an increasing f (bisection)
    function solveUp(f, y, lo, hi, n = 50) {
        for (let i = 0; i < n; i++) {
            const mid = (lo + hi) / 2;
            if (f(mid) >= y) hi = mid; else lo = mid;
        }
        return (lo + hi) / 2;
    }
    S.solveUp = solveUp;

    // v in [lo, hi] with the lowest f(v): scan in steps of `step`, then
    // golden-section search around the best point.
    function minimise(f, lo, hi, step) {
        let best = lo, fBest = f(lo);
        for (let v = lo + step; v <= hi; v += step) { const y = f(v); if (y < fBest) { fBest = y; best = v; } }
        let a = Math.max(lo, best - step), b = Math.min(hi, best + step);
        const R = (Math.sqrt(5) - 1) / 2;
        let c = b - R * (b - a), d = a + R * (b - a), fc = f(c), fd = f(d);
        for (let i = 0; i < 14; i++) {
            if (fc < fd) { b = d; d = c; fd = fc; c = b - R * (b - a); fc = f(c); }
            else { a = c; c = d; fc = fd; d = a + R * (b - a); fd = f(d); }
        }
        const v = (a + b) / 2;
        return f(v) < fBest ? v : best;
    }

    // Largest n in [lo, hi] with pred(n) true, for a pred that is true up to some n
    function largestTrue(lo, hi, pred) {
        while (lo < hi) {
            const mid = Math.ceil((lo + hi) / 2);
            if (pred(mid)) lo = mid; else hi = mid - 1;
        }
        return lo;
    }

    // Race distance → { lap, inLapM } (lap counted from 1)
    S.lapOf = (ctx, m) => {
        const L = ctx.lapDistanceM, lap = Math.floor(m / L + 1e-9);
        return { lap: lap + 1, inLapM: m - lap * L };
    };

    // ── Pieces of route between two race distances, in order ──
    // { kind: 'normal'|'zone', fromM, toM, km, vMax, motorW }
    // motorW: motor power (W) at the zone limit when set on the website, else null.
    // splits: extra race distances where a normal piece is cut (e.g. a lap line).
    // cutM: also cut every piece at multiples of this race distance (Infinity = not).
    // Fixed race distances, so the parts do not shift while the boat moves.
    function buildPieces(ctx, fromM, toM, zoneMotorW, splits = [], cutM = Infinity) {
        const whole = buildWholePieces(ctx, fromM, toM, zoneMotorW, splits);
        if (!isFinite(cutM)) return whole;
        const pieces = [];
        whole.forEach(p => {
            let a = p.fromM;
            for (let x = (Math.floor(a / cutM) + 1) * cutM; x < p.toM - 0.01; x += cutM) {
                if (x < a + 0.01) continue;
                pieces.push({ ...p, fromM: a, toM: x, km: (x - a) / 1000 });
                a = x;
            }
            pieces.push({ ...p, fromM: a, km: (p.toM - a) / 1000 });
        });
        return pieces;
    }
    // Neighbouring parts sailed at the same speed as one piece: the same energy and
    // time (the sun is summed over time), but much faster to calculate.
    function joinPieces(pieces, i, j) {
        const out = [];
        for (let k = i; k < j; k++) {
            const p = pieces[k], q = out[out.length - 1];
            if (q && q.vMax === p.vMax && q.motorW === p.motorW) q.km += p.km;
            else out.push({ km: p.km, vMax: p.vMax, motorW: p.motorW });
        }
        return out;
    }
    function buildWholePieces(ctx, fromM, toM, zoneMotorW, splits) {
        const pieces = [];
        const addNormal = (a, b) => {
            const cuts = splits.filter(x => x > a + 0.01 && x < b - 0.01).sort((x, y) => x - y);
            [a, ...cuts].forEach((x, i) => {
                const y = i < cuts.length ? cuts[i] : b;
                pieces.push({ kind: 'normal', fromM: x, toM: y, km: (y - x) / 1000, vMax: Infinity, motorW: null });
            });
        };
        let pos = fromM;
        ctx.zonesBetween(fromM, toM).forEach(z => {
            if (z.fromM > pos + 0.01) addNormal(pos, z.fromM);
            pieces.push({ kind: 'zone', fromM: z.fromM, toM: z.toM, km: z.lengthM / 1000, vMax: z.vMaxMs,
                          motorW: zoneMotorW ? zoneMotorW(z) : null });
            pos = Math.max(pos, z.toM);
        });
        if (toM > pos + 0.01) addNormal(pos, toM);
        return pieces;
    }

    // Motor power in a zone, sailed below its limit when the plan is slower
    const zoneMotorAt = (W, v, vLimit) => W * Math.pow(Math.min(1, v / vLimit), 3);

    // ── Solar profiles: at(t) W, energy(t0, t1) J, with t in seconds from now ──
    function constantSolar(W) {
        return { now: W, constant: true, at: () => W, energy: (t0, t1) => W * (t1 - t0) };
    }
    // Irradiance and its running total from midnight today, on a 60 s grid.
    // Built once per forecast (and day) and shared by every solver and update.
    function irradianceTable(forecast) {
        const day = new Date().toDateString();
        if (forecast._table && forecast._table.day === day) return forecast._table;
        const n = Math.ceil((86400 + TABLE_SPAN_S) / TABLE_STEP_S);
        const g = new Float64Array(n + 1), cum = new Float64Array(n + 1);
        for (let i = 0; i <= n; i++) g[i] = forecast.atClock(i * TABLE_STEP_S);
        for (let i = 1; i <= n; i++) cum[i] = cum[i - 1] + (g[i - 1] + g[i]) / 2 * TABLE_STEP_S;
        return (forecast._table = { day, n, g, cum });
    }
    // ratio (W per W/m²) × forecast irradiance, from time of day clock0 on
    function forecastSolar(ratio, forecast, clock0) {
        const { n, g, cum } = irradianceTable(forecast);
        const lookup = (arr, t) => {
            const x = Math.max(0, clock0 + t) / TABLE_STEP_S, i = Math.floor(x);
            if (i >= n) return arr === cum ? cum[n] : 0;          // beyond the table: no more sun
            return arr[i] + (arr[i + 1] - arr[i]) * (x - i);
        };
        return { now: ratio * lookup(g, 0), at: t => ratio * lookup(g, t),
                 energy: (t0, t1) => ratio * (lookup(cum, t1) - lookup(cum, t0)) };
    }

    // Interpolate a trajectory [{ m, t, s }] at a distance or a time
    function atDistance(traj, m) {
        if (!traj.length || m < traj[0].m - 1e-6) return null;
        for (let i = 1; i < traj.length; i++) {
            const a = traj[i - 1], b = traj[i];
            if (m <= b.m + 1e-6) {
                const f = b.m > a.m ? (m - a.m) / (b.m - a.m) : 1;
                return { m, t: isFinite(b.t) ? a.t + f * (b.t - a.t) : (f < 1e-9 ? a.t : Infinity), s: a.s + f * (b.s - a.s) };
            }
        }
        return null;
    }
    function atTime(traj, t) {
        if (!traj.length) return null;
        if (t <= traj[0].t) return traj[0];
        for (let i = 1; i < traj.length; i++) {
            const a = traj[i - 1], b = traj[i];
            if (t <= b.t) {
                const f = isFinite(b.t) && b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
                return { m: a.m + f * (b.m - a.m), t, s: a.s + f * (b.s - a.s) };
            }
        }
        const last = traj[traj.length - 1];
        return { ...last, t, beyond: true };
    }
    S.trajectory = { atDistance, atTime };

    // ════════════════════════════════════════════════════════════════════════
    //  Planner for one drain model and one solar profile
    // ════════════════════════════════════════════════════════════════════════
    // drain(v): battery drain (W) at speed v before the sun · solar: profile ·
    // cap: Wh · zoneMotorW(zone) → motor power (W) at the limit, or null = use drain(v)
    // auxW, zoneSolar: auxiliary power and sun in those zones (zoneSolar = solar, except
    // for Solver 1, where the sun is hidden in drain)
    function makePlanner({ ctx, drain, solar, cap, zoneMotorW, auxW = 0, zoneSolar = solar }) {
        const capJ = cap * 3600;
        const top = V_MAX;
        // With a constant sun the SoC changes evenly within a piece, so checking its
        // ends is enough. With a changing sun it can dip or peak halfway.
        const tol = solar.constant ? 0 : SOC_TOL;
        const piecesOf = (fromM, toM, splits) => {
            let cutM = CUT_M;
            while ((toM - fromM) / cutM > CUT_MAX) cutM *= 2;
            return buildPieces(ctx, fromM, toM, zoneMotorW, splits, solar.constant ? Infinity : cutM);
        };
        const elec = v => Math.max(0, drain(v));
        const pieceW = (p, v) => p.motorW === null ? null : zoneMotorAt(p.motorW, v, p.vMax) + auxW;
        const step = (p, v, t) => {
            const dt = p.km * 1000 / v, w = pieceW(p, v);
            return { dt, ds: w !== null ? (w * dt - zoneSolar.energy(t, t + dt)) / capJ : (elec(v) * dt - solar.energy(t, t + dt)) / capJ };
        };
        const costNow = v => (elec(v) - solar.now) / v * 1000 / capJ;   // SoC per km with the sun of now
        const vEff = minimise(costNow, V_MIN, Math.min(top, S.kmhToMs(60)), S.kmhToMs(1));
        // Speed on the sun alone at time t (0 if the sun cannot even cover the auxiliary power)
        const vSunAt = t => { const s = solar.at(t); return elec(V_MIN) >= s ? 0 : solveUp(elec, s, V_MIN, top, 40); };

        // Follow the SoC at the given speeds from time t0, kept within 0..1. After the
        // battery runs empty the boat sails on the sun alone. short = SoC missing for
        // the first problem, up to the next charging piece or the end. traj = [{m, t, s}].
        function walk(pieces, speeds, s0, t0, i = 0, j = pieces.length) {
            let s = s0, t = t0, lost = 0, emptyAtM = null, debt = null, short = null, tPlan = t0;
            const traj = [{ m: i < j ? pieces[i].fromM : 0, t, s }];
            for (let k = i; k < j; k++) {
                const p = pieces[k], v = speeds[k];
                if (debt !== null && short === null) {               // unclamped, as if the speeds were kept
                    const st = step(p, v, tPlan);
                    if (st.ds < 0) short = { soc: -debt, atM: p.fromM, where: 'charge' };
                    else { debt -= st.ds; tPlan += st.dt; }
                }
                if (!isFinite(t)) { traj.push({ m: p.toM, t, s: Math.max(0, s) }); continue; }
                const r = step(p, v, t);
                if (r.ds > 0 && s - r.ds < -1.5 * tol - 1e-7) {      // runs empty in this piece
                    const f = Math.max(0, s) / r.ds;
                    if (emptyAtM === null) { emptyAtM = p.fromM + f * p.km * 1000; debt = s - r.ds; tPlan = t + r.dt; }
                    t += f * r.dt;
                    traj.push({ m: p.fromM + f * p.km * 1000, t, s: 0 });
                    const vs = Math.min(v, vSunAt(t));
                    t += vs > 0 ? (1 - f) * p.km * 1000 / vs : Infinity;
                    s = 0;
                } else {
                    s = tol ? s - r.ds : Math.max(0, s - r.ds);      // (within tol below 0: goes on, shown as 0)
                    if (s > 1) { lost += s - 1; s = 1; }
                    t += r.dt;
                }
                traj.push({ m: p.toM, t, s: Math.max(0, s) });
            }
            s = Math.max(0, s);
            if (debt !== null && short === null) short = { soc: -debt, atM: null, where: 'end' };
            return { endSoc: s, lost, timeS: t - t0, endT: t, emptyAtM, short, traj };
        }

        // Plan pieces i..j-1 from SoC s0 at time t0 to SoC `target`
        function planInterval(pieces, i, j, s0, t0, target, plan) {
            const joined = joinPieces(pieces, i, j);
            const drop = V => {
                let s = 0, t = t0;
                for (const p of joined) { const st = step(p, Math.min(p.vMax, V), t); s += st.ds; t += st.dt; }
                return s;
            };
            const budget = s0 - target;
            // Speed with the lowest drop over this stretch. With a changing sun this
            // is not the "most efficient speed" of now: sailing very slowly also
            // means sailing into the night. Never plan slower than this.
            let vLo = vEff;
            if (!solar.constant) {
                const vF = minimise(drop, V_MIN, Math.min(top, S.kmhToMs(60)), S.kmhToMs(2));
                if (drop(vF) < drop(vEff)) vLo = vF;
            }
            let V;
            if (drop(vLo) > budget) { V = vLo; if (target === 0) { plan.short = true; plan.shortV = vLo; } }
            else if (drop(top) < budget) {                       // can't use it all
                V = top;
                let free = false;
                for (let k = i; k < j; k++) if (pieces[k].kind === 'normal') free = true;
                if (target === 0 && free) plan.spare = true;         // (only zones left: nothing to choose)
            }
            else V = solveUp(drop, budget, vLo, top, 40);
            for (let k = i; k < j; k++) plan.speeds[k] = Math.min(pieces[k].vMax, V);

            let s = s0, t = t0, worst = Math.max(EPS, tol), kPin = -1, pin = null;
            for (let k = i; k < j - 1; k++) {
                const st = step(pieces[k], plan.speeds[k], t);
                s -= st.ds; t += st.dt;
                const viol = s < 0 ? -s : s > 1 ? s - 1 : 0;
                if (viol > worst) { worst = viol; kPin = k + 1; pin = s < 0 ? 0 : 1; }
            }
            if (kPin < 0) return walk(pieces, plan.speeds, s0, t0, i, j);
            const left = planInterval(pieces, i, kPin, s0, t0, pin, plan);
            plan.pins.push({ atM: pieces[kPin].fromM, soc: pin, reached: Math.abs(left.endSoc - pin) < 0.002 });
            return planInterval(pieces, kPin, j, left.endSoc, left.endT, target, plan);
        }

        // Fastest way from fromM to toM, starting with SoC s0 at time t0, ending empty
        function planDistance(fromM, toM, s0, t0, splits) {
            const pieces = piecesOf(fromM, toM, splits);
            const plan = { speeds: [], pins: [], short: false, spare: false };
            if (pieces.length) planInterval(pieces, 0, pieces.length, s0, t0, 0, plan);
            const w = pieces.length ? walk(pieces, plan.speeds, s0, t0)
                : { endSoc: s0, lost: 0, timeS: 0, endT: t0, emptyAtM: null, short: null, traj: [{ m: fromM, t: t0, s: s0 }] };
            return { pieces, speeds: plan.speeds, pins: plan.pins, short: plan.short, shortV: plan.shortV, spare: plan.spare, walk: w, endM: toM };
        }

        // Fastest plan from fromM to toM that arrives no later than tEnd while
        // keeping as much energy as possible: a target SoC at toM is searched so
        // that the arrival is just in time. Handles a battery that would run full
        // or empty on the way (the planner's pins). null if it cannot be in time.
        function planArrive(fromM, toM, s0, t0, tEnd) {
            const pieces = piecesOf(fromM, toM);
            const run = target => {
                const plan = { speeds: [], pins: [], short: false, spare: false };
                if (pieces.length) planInterval(pieces, 0, pieces.length, s0, t0, target, plan);
                return { pieces, speeds: plan.speeds, pins: plan.pins, walk: walk(pieces, plan.speeds, s0, t0) };
            };
            const inTime = r => r.walk.endT <= tEnd + 0.5;
            let best = run(0);
            if (!inTime(best)) return null;
            const full = run(1);
            if (inTime(full)) return full;
            let lo = 0, hi = 1;                                   // higher target SoC: slower, later
            for (let i = 0; i < 25 && hi - lo > 1e-4; i++) {
                const mid = (lo + hi) / 2, r = run(mid);
                if (inTime(r)) { lo = mid; best = r; } else hi = mid;
            }
            return best;
        }

        // Keep the speed v (zones at their limit) from fromM to toM
        function constantSpeed(fromM, toM, v, s0) {
            const pieces = piecesOf(fromM, toM);
            return { pieces, walk: walk(pieces, pieces.map(p => Math.min(p.vMax, v)), s0, 0) };
        }

        return { elec, costNow, vEff, vSunAt, top, walk, planDistance, planArrive, constantSpeed, buildPieces: piecesOf };
    }

    // ════════════════════════════════════════════════════════════════════════
    //  Whole race: what to aim for, and the plan to get there
    // ════════════════════════════════════════════════════════════════════════
    // Returns { kind, plan, laps, extraM, lastLapStartT, note }
    //   kind 'tt' | 'A' | 'B1' | 'B2' | 'over'
    //   plan  a planDistance()-like result (pieces, speeds, walk with traj, …)
    function planRace(P, ctx, state, soc) {
        const cov = state.distanceCoveredM;
        if (ctx.raceType === 'timetrial')
            return { kind: 'tt', plan: P.planDistance(cov, ctx.totalDistanceM, soc, 0) };

        const L = ctx.lapDistanceM, T = state.timeRemainingS;
        const lapEnd = m => (Math.floor(m / L + 1e-9) + 1) * L;
        const ruleA = !!ctx.finishAfterTimeEnds;
        if (T <= 0) {
            if (!ruleA) return { kind: 'over', plan: null, note: 'Time is up' };
            const plan = P.planDistance(cov, lapEnd(cov), soc, 0);
            return { kind: 'A', plan, laps: Math.round(plan.endM / L), note: 'time is up: finish this lap' };
        }
        const dHi = cov + P.top * T;
        const cache = new Map();
        const planTo = (D, splits) => {
            const key = D.toFixed(1) + (splits ? '|' + splits.join(',') : '');
            if (!cache.has(key)) cache.set(key, P.planDistance(cov, D, soc, 0, splits));
            return cache.get(key);
        };
        const fits = p => !p.short && p.walk.timeS <= T + 0.5;
        // Lap counting (A, B1): keep a margin, the boat never follows the plan to the second
        const Tlap = Math.max(0, T - (ctx.lapMarginS ?? 60));
        const fitsLap = p => !p.short && p.walk.timeS <= Tlap + 0.5;

        // Longest distance that fits in the time (B2, and the fallback of B1).
        // The time needed grows almost linearly with the distance, so a secant step
        // (kept inside the bracket) finds it in a few plans; bisection when a plan
        // does not reach the end at all.
        const maxDistance = () => {
            if (fits(planTo(dHi))) return planTo(dHi);
            const f = D => { const p = planTo(D); return p.short || !isFinite(p.walk.timeS) ? Infinity : p.walk.timeS - T; };
            let lo = cov, hi = dHi, flo = -T, fhi = f(hi);
            for (let i = 0; i < 30 && hi - lo > 5; i++) {
                let D = isFinite(fhi) ? lo + (hi - lo) * (-flo) / (fhi - flo) : (lo + hi) / 2;
                D = Math.min(hi - 2, Math.max(lo + 2, D));
                const fd = f(D);
                if (fd <= 0.5) { lo = D; flo = Math.min(fd, 0); if (fd > -0.5) break; }
                else { hi = D; fhi = fd; }
            }
            return planTo(lo);
        };

        if (!ruleA && ctx.tieBreaker === 'lastLapDistance') {
            const plan = maxDistance();
            const lp = S.lapOf(ctx, plan.endM);
            return { kind: 'B2', plan, laps: lp.lap - 1, extraM: lp.inLapM };
        }
        if (!ruleA) {
            const nDone = Math.floor(cov / L + 1e-9), nHi = Math.floor(dHi / L);
            const ok = n => fitsLap(planTo(n * L));
            if (nHi <= nDone || !ok(nDone + 1)) {
                const plan = maxDistance();
                return { kind: 'B1', plan, laps: nDone, note: 'no further full lap fits in the time: sail as far as possible' };
            }
            const N = largestTrue(nDone + 1, nHi, ok);
            return { kind: 'B1', plan: planTo(N * L), laps: N };
        }

        // Rule A: the last lap has to START before the time is up
        const nCur = Math.floor(cov / L + 1e-9) + 1, nHi = Math.floor(dHi / L) + 1;
        const found = new Map();
        const feasible = N => {
            if (found.has(N)) return found.get(N) !== null;
            const M = (N - 1) * L, E = N * L;
            let res = null;
            if (M <= cov + 1e-6) {
                const p = planTo(E);
                if (!p.short) res = { plan: p, lastLapStartT: 0 };
            } else {
                const p = planTo(E, [M]);
                const atM = p.short ? null : atDistance(p.walk.traj, M);
                if (atM && atM.t <= Tlap) res = { plan: p, lastLapStartT: atM.t };
                else if (!p.short) {
                    // Reach the start of lap N just in time, then use what is left
                    // for the last lap. The sun until then is the same whatever
                    // the speeds, so one steady speed costs the least energy ...
                    const part1 = P.buildPieces(cov, M);
                    const timeOf = V => part1.reduce((s, q) => s + q.km * 1000 / Math.min(q.vMax, V), 0);
                    let p1 = null, V1 = null;
                    if (timeOf(P.top) <= Tlap) {
                        V1 = solveUp(V => -timeOf(V), -Tlap, V_MIN, P.top, 50);
                        const sp1 = part1.map(q => Math.min(q.vMax, V1));
                        p1 = { pieces: part1, speeds: sp1, pins: [], walk: P.walk(part1, sp1, soc, 0) };
                        // ... unless the battery would run full (sun wasted: go faster
                        // earlier) or empty (slow down in the dark, faster in the sun)
                        if (p1.walk.lost > SOC_TOL || p1.walk.emptyAtM !== null) { p1 = P.planArrive(cov, M, soc, 0, Tlap); V1 = null; }
                    }
                    if (p1 && p1.walk.emptyAtM === null) {
                        const p2 = P.planDistance(M, E, p1.walk.endSoc, p1.walk.endT);
                        if (!p2.short) {
                            const pieces = p1.pieces.concat(p2.pieces), speeds = p1.speeds.concat(p2.speeds);
                            res = { lastLapStartT: p1.walk.endT, constrained: { V1 },
                                    plan: { pieces, speeds, pins: p1.pins.concat(p2.pins), short: false, spare: p2.spare, walk: P.walk(pieces, speeds, soc, 0), endM: E } };
                        }
                    }
                }
            }
            found.set(N, res);
            return res !== null;
        };
        if (!feasible(nCur)) {
            return { kind: 'A', plan: planTo(nCur * L), laps: nCur, lastLapStartT: 0, note: 'not enough energy to finish this lap' };
        }
        const N = largestTrue(nCur, Math.max(nCur, nHi), feasible);
        const r = found.get(N);
        return { kind: 'A', plan: r.plan, laps: N, lastLapStartT: r.lastLapStartT, constrained: r.constrained };
    }

    // "Like now": keep the current speed. For endurance: until the time is up
    // (rule A: and finish the lap in progress then).
    function likeNow(P, ctx, state, soc, vNow) {
        const cov = state.distanceCoveredM;
        if (ctx.raceType === 'timetrial') {
            const r = P.constantSpeed(cov, ctx.totalDistanceM, vNow, soc);
            return { ...r.walk, endM: ctx.totalDistanceM };
        }
        const L = ctx.lapDistanceM, T = Math.max(0, state.timeRemainingS);
        const horizon = cov + vNow * T * 1.2 + 2 * L;
        const r = P.constantSpeed(cov, horizon, vNow, soc);
        const atT = atTime(r.walk.traj, T);
        let endM = atT.m, end = atT;
        if (ctx.finishAfterTimeEnds) {
            endM = (Math.floor(atT.m / L + 1e-9) + 1) * L;
            end = atDistance(r.walk.traj, endM) || atT;
        }
        const lp = S.lapOf(ctx, endM);
        return { ...r.walk, endSoc: end.s, timeS: end.t, endM, laps: ctx.finishAfterTimeEnds ? Math.round(endM / L) : lp.lap - 1, extraM: ctx.finishAfterTimeEnds ? 0 : lp.inLapM };
    }

    // ── Shared memory helpers ──
    // Velocity and reference powers are only taken outside zones and not right after one.
    function zoneState(state, memory) {
        // Values typed in by hand are used as they are: there is one run per entry, not a stream
        memory.follow = state.exactValues ? 1 : SMOOTH;
        const inZone = state.speedLimitNowMs !== null;
        if (inZone) memory.lastZoneM = state.distanceCoveredM;
        const settling = memory.lastZoneM !== undefined && memory.everMeasured
            && state.distanceCoveredM - memory.lastZoneM < SETTLE_M;
        return { inZone, steady: !inZone && !settling };
    }
    // Solar power ÷ sun on the panels (0..1), as a sanity check only: nothing is
    // calculated with it. null without a panel area or with too little sun.
    S.panelEfficiency = (boat, solarW, g) =>
        boat.panelAreaM2 > 0 && g >= G_MIN && isFinite(solarW) ? solarW / (boat.panelAreaM2 * g) : null;

    // Exponentially smoothed value in memory[key]; only updated when `update`
    function smooth(memory, key, value, update) {
        if (value === null || value === undefined || !isFinite(value)) return memory[key] ?? null;
        if (update || memory[key] === undefined) memory[key] = memory[key] === undefined ? value : memory[key] + (memory.follow ?? SMOOTH) * (value - memory[key]);
        return memory[key];
    }
    // Newest value in memory[key], not averaged; kept when there is no new one
    function latest(memory, key, value, update) {
        if (value !== null && value !== undefined && isFinite(value) && (update || memory[key] === undefined)) memory[key] = value;
        return memory[key] ?? null;
    }
    S.plannerMemory = { zoneState, smooth, latest };

    // Motor model of Solvers 2 to 4: no fitted level, only scaled from the motor power
    // and speed of now (measured, or worked out from the battery drain):
    //   motor(v) = P_ref × shape(v) / shape(v_ref)
    // shape = vⁿ, or the own formula. An own formula that is far off at this speed
    // (more than SHAPE_OFF times) says little about its shape either: then vⁿ.
    // P_ref and v_ref are smoothed (not for manual values) and only updated outside zones and not right after one.
    const SHAPE_OFF = 5;
    S.scaledModel = function (ctx, memory, z, motorW, vMs, note = '') {
        const b = ctx.boat, ok = vMs > 0.3 && motorW > 0;
        const vRef = smooth(memory, 'vRef', ok ? vMs : null, z.steady);
        const pRef = smooth(memory, 'pRef', ok ? motorW : null, z.steady);
        if (vRef === null || pRef === null) return null;
        const own = b.curveType === 'own' && !S.powerCurveError(b), curve = S.motorCurve(b), atRef = curve(vRef);
        const useOwn = own && atRef > 0 && pRef / atRef < SHAPE_OFF && atRef / pRef < SHAPE_OFF;
        const shape = useOwn ? v => curve(v) / atRef : v => Math.pow(v / vRef, b.dragExponent);
        z.details['Reference'] = `${pRef.toFixed(0)} W at ${kmh(vRef)}${note ? ` (${note})` : ''}; motor ∝ ` +
            (useOwn ? 'own formula' : `v^${b.dragExponent}` + (own ? ` (own formula far off: ${atRef.toFixed(0)} W here)` : ''));
        return { label: 'Scaled', motor: v => pRef * shape(v) };
    };

    // Solar power W measured at time of day fromS, moved to toS with the forecast
    // (unchanged without a forecast or with too little sun)
    S.solarAtTime = function (ctx, W, fromS, toS) {
        const f = ctx.forecast;
        if (!f || fromS === null || toS === null) return W;
        const g0 = f.atClock(fromS), g1 = f.atClock(toS);
        return g0 >= G_MIN && g1 >= G_MIN ? W * g1 / g0 : W;
    };

    // Battery drain now in W (sun included; negative = charging)
    S.drainFromDecay = (ctx, socPerHour) => socPerHour * ctx.boat.batteryCapacityWh;

    // ════════════════════════════════════════════════════════════════════════
    //  Solver factory
    // ════════════════════════════════════════════════════════════════════════
    // def = {
    //   id, name, requires, canMiss,
    //   setup(ctx, state, memory, z) → {
    //       models: [{ label, motor(v) }]   motor power (W); the last one gives the advice
    //       solarW, solarNote               solar power now (W); solarW null = the model
    //                                       already includes the sun (no forecast then)
    //       solarAtS                        optional: time of day solarW stands for
    //                                       (default: when solarPowerW was measured)
    //       aux                             W added to motor(v) (default: boat auxiliary)
    //       zoneMotorW(zone)                optional motor power (W) in a zone without a value
    //                                       set on the website (default: the model above)
    //       zoneSunW                        optional, with solarW null: measured solar power
    //                                       (W) for the zones (default: forecast × panels)
    //       early                           optional: return this output right away
    //       pvRatio                         optional: solar W per W/m² (default: worked out
    //                                       from solarW and the forecast at that time)
    //       motorFor(v)                     optional, with noPower: motor power (W) to show
    //                                       with the advised speed
    //   }   (z = { inZone, steady, vNow, details }; setup may add details)
    //   alternatives: [{ key, label, setup }]   optional second outputs, planned the same
    //                                       way with their own memory; they never change
    //                                       the main output
    // }
    S.makeEnergySolver = function (def) {
        S.registerSolver({
            id: def.id, name: def.name, requires: def.requires, canMiss: def.canMiss,
            solve(ctx, state, memory) {
                const alternatives = (def.alternatives || []).map(a => {
                    const mem = memory['alt:' + a.key] = memory['alt:' + a.key] || {};
                    try { return { key: a.key, label: a.label, out: solveWith(a.setup, ctx, state, mem) }; }
                    catch (err) { return { key: a.key, label: a.label, error: String(err && err.message || err) }; }
                });
                try {
                    const out = solveWith(def.setup, ctx, state, memory);
                    return alternatives.length ? { ...out, alternatives } : out;
                } catch (err) {
                    if (err && typeof err === 'object') err.alternatives = alternatives;   // still shown
                    throw err;
                }
            },
        });

        function solveWith(setup, ctx, state, memory) {
                const m = state.measurements, b = ctx.boat;
                const cap = b.batteryCapacityWh;
                const soc = Math.min(1, Math.max(0, m.soc));
                const details = {};
                const z = { ...zoneState(state, memory), details };

                // Velocity "like now": remembered outside zones
                const vMeas = 'velocityMs' in m && m.velocityMs > 0.3 ? m.velocityMs : null;
                if (vMeas !== null && z.steady) { memory.speed = vMeas; memory.everMeasured = true; }
                const vNow = memory.speed ?? vMeas;
                z.vNow = vNow;

                const su = setup(ctx, state, memory, z);
                const auxW = b.auxPowerW || 0;
                // Motor power set for the speed zones on the website: used by every solver
                const zoneSet = zn => typeof zn.powerW === 'number' && isFinite(zn.powerW) ? Math.max(0, zn.powerW) : null;
                const zoneNow = state.speedLimitNowMs === null ? null
                    : ctx.zonesBetween(state.distanceCoveredM, state.distanceCoveredM + 0.1)[0];
                const inZoneW = zoneNow ? zoneSet(zoneNow) : null;
                if (su.early) {
                    const e = { details, ...su.early };
                    if (su.motorFor) { e.targetPowerW = Math.max(0, su.motorFor(e.targetSpeedMs)); e.driveBy = 'speed'; }
                    if (inZoneW !== null) { e.targetPowerW = zoneMotorAt(inZoneW, e.targetSpeedMs, state.speedLimitNowMs); e.driveBy = 'speed'; }
                    return e;
                }
                const aux = su.aux ?? (b.auxPowerW || 0);
                if (su.solarW !== null) details['Solar now'] = `${su.solarW.toFixed(0)} W ${su.solarNote || ''}`.trim();

                // Solar profiles: constant, and scaled with the forecast when possible
                const profiles = [{ label: 'constant sun', solar: constantSolar(Math.max(0, su.solarW || 0)) }];
                const f = ctx.forecast;
                if (su.solarW === null) { /* sun already in the model */ }
                else if (f && state.clockTimeS !== null) {
                    const gNow = f.atClock(state.clockTimeS);
                    // Compared with the sun at the time of the measurement: a value typed in
                    // an hour ago says nothing about the panels in the sun of now.
                    const atS = su.solarAtS ?? state.clockTimeS - (state.agesS.solarPowerW || 0);
                    const ageMin = Math.round((state.clockTimeS - atS) / 60);
                    const gThen = f.atClock(atS);
                    // Not averaged: the solar power given to the solvers is already an average
                    const ratio = su.pvRatio ?? latest(memory, 'pvRatio', gThen >= G_MIN ? Math.max(0, su.solarW) / gThen : null, true);
                    const then = ageMin >= 1 ? `${gThen.toFixed(0)} W/m² when measured (${ageMin} min ago)` : '';
                    if (ratio !== null) {
                        profiles.push({ label: 'forecast sun', solar: forecastSolar(ratio, f, state.clockTimeS) });
                        details['Forecast'] = `now ${gNow.toFixed(0)} W/m²${then ? ', ' + then : ''} → PV = ${(ratio * 1000).toFixed(0)} W per 1000 W/m²` +
                            (gThen < G_MIN && su.pvRatio === undefined ? ' (sun low: last ratio kept)' : '');
                        const eff = S.panelEfficiency(b, su.solarW, gThen);
                        if (eff !== null) details['Panel efficiency'] = `${pct(eff)} (${su.solarW.toFixed(0)} W from ${b.panelAreaM2} m² at ${gThen.toFixed(0)} W/m²)`;
                    } else details['Forecast'] = `sun too low (${then || gThen.toFixed(0) + ' W/m² now'}) to scale the forecast`;
                } else details['Forecast'] = f ? 'needs the time of day' : 'not loaded';
                // For the solar graph: both profiles (W, t in seconds from now)
                const solarView = { constantW: profiles[0].solar.now, forecastW: profiles[1] ? profiles[1].solar.at : null, note: su.solarNote || '' };
                // The last run gives the advice: the forecast, or the constant sun when chosen
                if (ctx.constantSun) profiles.reverse();

                const zoneMotorW = zn => zoneSet(zn) ?? (su.zoneMotorW ? su.zoneMotorW(zn) : null);
                // The sun in the zones: the solver's own prediction, or for a model with the
                // sun hidden in it (Solver 1) panel area × efficiency × forecast
                let zoneSolar = null, sunNote = '';
                if (su.solarW === null) {
                    const clock = f ? state.clockTimeS : null;
                    let ratio = null;
                    if (clock !== null && su.zoneSunW !== undefined) {
                        const g = f.atClock(clock - (state.agesS.solarPowerW || 0));
                        ratio = latest(memory, 'zonePvRatio', g >= G_MIN ? Math.max(0, su.zoneSunW) / g : null, true);
                    } else if (clock !== null) ratio = (b.panelAreaM2 || 0) * (b.panelEfficiency || 0);
                    const predicted = ratio !== null ? forecastSolar(ratio, f, clock) : null;
                    const steadySun = constantSolar(Math.max(0, su.zoneSunW ?? (predicted ? predicted.now : 0)));
                    zoneSolar = predicted && !ctx.constantSun ? predicted : steadySun;
                    Object.assign(solarView, { constantW: steadySun.now, forecastW: predicted ? predicted.at : null,
                        note: su.zoneSunW === undefined ? 'from the panel area and efficiency' : 'measured' });
                    sunNote = ratio === null ? (su.zoneSunW === undefined ? 'no forecast: without sun' : 'measured sun')
                        : su.zoneSunW !== undefined ? (ctx.constantSun ? 'measured sun, constant' : 'sun from the forecast')
                        : `sun ${b.panelAreaM2} m² × ${pct(b.panelEfficiency || 0)} × forecast, now ${zoneSolar.now.toFixed(0)} W${ctx.constantSun ? ', kept constant' : ''}`;
                }
                if (ctx.lapZones.length) {
                    const byType = {};
                    ctx.lapZones.forEach(zn => { byType[kmh(zn.vMaxMs)] = zoneSet(zn); });
                    details['Speed zones'] = Object.entries(byType)
                        .map(([v, w]) => `${v}: ${w === null ? 'own estimate' : `${w.toFixed(0)} W motor`}`).join(', ') + (sunNote ? ` (${sunNote})` : '');
                }

                const runs = [];
                su.models.forEach(mm => profiles.forEach(pf => {
                    const P = makePlanner({ ctx, drain: v => Math.max(0, mm.motor(v)) + aux, solar: pf.solar, cap,
                                            zoneMotorW, auxW, zoneSolar: zoneSolar || pf.solar });
                    const race = planRace(P, ctx, state, soc);
                    const now = vNow !== null && race.plan ? likeNow(P, ctx, state, soc, vNow) : null;
                    runs.push({ label: su.models.length > 1 || profiles.length > 1 ? `${mm.label}, ${pf.label}` : 'Plan', mm, P, race, now, vNow });
                }));
                const main = runs[runs.length - 1];
                if (!main.race.plan) return { details, info: main.race.note, predictedEndSoc: soc };
                if (!main.race.plan.pieces.length) return { details, info: 'Finished', predictedEndSoc: soc };

                runs.forEach(run => describeRun(run, ctx, state, details, su.noPower ? 'net drain' : 'motor'));

                const { race, P, mm, now } = main;
                const plan = race.plan;
                if (runs.length > 1) details['Advice from'] = main.label;
                const vAdvice = plan.speeds[0];                       // pieces[0] is where the boat is now
                const motorAdvice = Math.max(0, mm.motor(vAdvice));
                const out = {
                    details,
                    targetSpeedMs: vAdvice,
                    targetPowerW: motorAdvice,         // motor only, without the auxiliary power
                    driveBy: 'speed',                  // a speed target cannot stall the boat
                    plan: planOutput(main, state),
                    solar: solarView,
                    race: { kind: race.kind, laps: race.laps ?? null, extraM: race.extraM ?? null, endM: plan.endM,
                            finishS: isFinite(plan.walk.timeS) ? state.elapsedS + plan.walk.timeS : null },
                };
                if (now) {
                    out.predictedEndSoc = now.endSoc;
                    if (isFinite(now.timeS) && race.kind !== 'B1' && race.kind !== 'B2') out.predictedFinishS = state.elapsedS + now.timeS;
                    if (emptyMatters(now)) {
                        const s = now.short;
                        details['Short like now'] = `empty at km ${km(now.emptyAtM)}; ${pct(s.soc)} (${(s.soc * cap).toFixed(0)} Wh) missing at the ` +
                            (s.where === 'charge' ? `point where the battery charges again (km ${km(s.atM)})` : ctx.raceType === 'timetrial' ? 'finish' : 'end');
                    }
                }
                if (su.solarW !== null || aux)
                    details['Motor now (advice)'] = `${motorAdvice.toFixed(0)} W at ${kmh(vAdvice)}`;
                if (su.noPower) delete out.targetPowerW;       // the model is not a motor power (Solver 1)
                if (su.noPower && su.motorFor) {
                    const w = Math.max(0, su.motorFor(vAdvice));
                    out.targetPowerW = w;
                    details['Motor now (advice)'] = `${w.toFixed(0)} W at ${kmh(vAdvice)}`;
                }
                if (inZoneW !== null) {                        // in a zone: the motor power set for it
                    out.targetPowerW = zoneMotorAt(inZoneW, vAdvice, state.speedLimitNowMs);
                    details['Motor now (advice)'] = `${out.targetPowerW.toFixed(0)} W at ${kmh(vAdvice)} (set for this zone)`;
                }
                out.info = adviceInfo(main, ctx, vNow);
                return out;
        }
    };

    // The plan in a form the UI can draw and read out
    function planOutput(run, state) {
        const p = run.race.plan;
        return {
            clock0: state.clockTimeS, elapsed0: state.elapsedS, startM: state.distanceCoveredM, endM: p.endM,
            points: p.walk.traj.map(q => ({ m: q.m, t: q.t, s: q.s })),
            segments: p.pieces.map((q, k) => ({ fromM: q.fromM, toM: q.toM, kind: q.kind, vMax: q.vMax, v: p.speeds[k] })),
            pins: p.pins.filter(x => x.reached).map(x => ({ atM: x.atM, soc: x.soc })),
            lastLapStartT: run.race.lastLapStartT ?? null,
            label: run.label,
        };
    }

    // One details line per run (model × sun)
    function describeRun(run, ctx, state, details, powerWord) {
        const { race, mm, now } = run, plan = race.plan;
        const first = plan.pieces.findIndex(q => q.kind === 'normal');
        const vN = first === -1 ? null : plan.speeds[first];
        const parts = [vN === null ? 'only speed zones left' : `${powerWord} ${Math.max(0, mm.motor(vN)).toFixed(0)} W at ${kmh(vN)}`];
        const w = plan.walk, fin = isFinite(w.timeS) ? S.formatFinish(state.clockTimeS, w.timeS) : null;
        const left = w.endSoc > 0.005 ? ` with ${pct(w.endSoc)} left` : '';
        const lapsTxt = (n, extra) => `${n} lap${n === 1 ? '' : 's'}` + (extra > 1 ? ` + ${km(extra)} km` : '');
        if (race.kind === 'tt') parts.push(fin ? `finish ${fin}${left}` : 'finish not reached (battery empty, sun too weak)');
        else if (race.kind === 'A') parts.push(`${lapsTxt(race.laps, 0)}: last lap starts ` +
            S.formatFinish(state.clockTimeS, race.lastLapStartT).replace(/ \(.*/, '') + (fin ? `, finished ${fin.replace(/ \(.*/, '')}` : '') + left);
        else if (race.kind === 'B1') parts.push(race.note ? `${lapsTxt(race.laps, 0)}, then as far as possible` :
            `${lapsTxt(race.laps, 0)}, last one done ${fin ? fin.replace(/ \(.*/, '') : '–'} (${S.formatHms(state.timeRemainingS - w.timeS)} before the end)${left}`);
        else if (race.kind === 'B2') parts.push(`${lapsTxt(race.laps, race.extraM)} at the end of the time${left}`);
        if (race.constrained) parts.push(race.constrained.V1 ? `${kmh(race.constrained.V1)} to start the last lap in time, then slower`
            : `paced (with the sun) to start the last lap in time, then slower`);
        if (plan.spare) parts.push(`energy to spare even at ${S.SPEED_LIMIT_KMH} km/h (the search limit)`);
        if (now) {
            if (race.kind === 'tt') {
                const rangeKm = rangeLikeNow(run, ctx);
                parts.push(rangeKm < 0 ? `like now ${(-rangeKm).toFixed(2)} km short`
                    : isFinite(rangeKm) ? `like now ${rangeKm.toFixed(2)} km too far` : 'like now: battery not draining');
            } else parts.push(`like now ${lapsTxt(now.laps, now.extraM)}` + (emptyMatters(now) ? `, empty at km ${km(now.emptyAtM)}` : ''));
        }
        details[run.label] = parts.join(' · ');
        // Neighbouring points with the same SoC (sailing on the sun alone) as one stretch
        const stretches = [];
        plan.pins.filter(p => p.reached).sort((x, y) => x.atM - y.atM).forEach(p => {
            const q = stretches[stretches.length - 1];
            if (q && q.soc === p.soc && p.atM - q.toM < 5000) q.toM = p.atM;
            else stretches.push({ soc: p.soc, fromM: p.atM, toM: p.atM });
        });
        const pins = stretches.map(q => `${q.soc === 0 ? 'empty' : 'full'} at km ${km(q.fromM)}${q.toM > q.fromM ? ' to ' + km(q.toM) : ''}`);
        const changes = [];
        let prev = vN;
        plan.pieces.forEach((p, k) => {
            if (p.kind !== 'normal' || k <= first) return;
            if (Math.abs(plan.speeds[k] - prev) <= PHASE_KMH / 3.6) return;
            changes.push(`${kmh(plan.speeds[k])} from km ${km(p.fromM)}`);
            prev = plan.speeds[k];
        });
        if (changes.length || pins.length) details[`${run.label}: plan`] = [...changes, ...pins].join(', ');
    }

    // Running empty only counts when it really costs something (not rounding at the line)
    const emptyMatters = w => w.emptyAtM !== null && w.emptyAtM < w.endM && w.short && w.short.soc > 0.002;

    // Time trial: km too far (+) / too short (−) at the current speed
    function rangeLikeNow(run, ctx) {
        const n = run.now;
        if (n.emptyAtM !== null) return -((n.short.where === 'charge' ? n.short.atM : ctx.totalDistanceM) - n.emptyAtM) / 1000;
        const c = run.P.costNow(run.vNow);
        return c > 0 ? n.endSoc / c : Infinity;
    }

    function adviceInfo(run, ctx, vNow) {
        const { race, now } = run, plan = race.plan;
        const first = plan.pieces.findIndex(q => q.kind === 'normal');
        const vN = first === -1 ? null : plan.speeds[first];
        if (plan.short && vN !== null && Math.abs(vN - plan.shortV) < 1e-6)
            return race.kind === 'tt' ? `Not enough energy to the finish even at the most efficient speed (${kmh(plan.shortV)})`
                : race.note ? `${race.note[0].toUpperCase()}${race.note.slice(1)}` : 'Not enough energy for the planned laps';
        if (!now) return 'No velocity: no "like now" prediction';
        if (race.kind !== 'tt') {
            const planCount = race.kind === 'B2' ? race.laps + race.extraM / ctx.lapDistanceM : race.laps;
            const nowCount = race.kind === 'B2' ? now.laps + now.extraM / ctx.lapDistanceM : now.laps;
            const goal = race.kind === 'B2' ? `${race.laps} laps + ${km(race.extraM)} km` : `${race.laps} laps`;
            if (emptyMatters(now)) return `Like now: battery empty at km ${km(now.emptyAtM)} → go slower (plan: ${goal})`;
            if (nowCount < planCount - 1e-6) return `Like now: ${now.laps} laps, plan ${goal} → go ${vN !== null && vN < vNow ? 'slower' : 'faster'}`;
            const ratio = vN === null ? 1 : vN / vNow;
            return ratio > 1.02 ? `Plan ${goal}: energy left like now → go faster`
                : ratio < 0.98 ? `Plan ${goal}: too fast for the battery → go slower` : `On target: ${goal}`;
        }
        const rangeKm = rangeLikeNow(run, ctx);
        if (rangeKm < 0) return `Like now: ${(-rangeKm).toFixed(2)} km short → go slower`;
        const ratio = vN === null ? 1 : vN / vNow;
        return ratio > 1.02 ? `Like now: ${isFinite(rangeKm) ? rangeKm.toFixed(2) + ' km too far' : 'battery not draining'} → go faster`
            : ratio < 0.98 ? 'Like now: too fast for the battery → go slower'
            : 'On target: finishing about empty';
    }
})(window.Strategy);
