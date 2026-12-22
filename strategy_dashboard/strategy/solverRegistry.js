// ─── SOLVER REGISTRY ──────────────────────────────────────────────────────────
// Every solver registers itself here; the live panel and the simulator run ALL
// registered solvers on each update and show their outputs side by side.
//
// A solver is a plain object:
//
//   Strategy.registerSolver({
//       id: 'my-solver',                 // unique, no spaces
//       name: 'My solver',               // shown in the UI
//       requires: ['soc', 'solarPowerW'],// measurements it cannot work without
//       canMiss: 'Works without motor power', // optional, shown under the solver picker
//       solve(ctx, state, memory) {
//           // ctx:    race context (raceContext.js): distances, zones, ctx.boat, helpers
//           // state:  this update's RaceState: elapsedS, distanceRemainingM,
//           //         timeRemainingS, zonesAhead, measurements, ...
//           // memory: an object private to this solver that persists between
//           //         calls (cleared on route load / race reset / each sim run).
//           //         Use it for filters, fitted parameters, history.
//           return {
//               targetPowerW: 900,       // advice: a motor power (without the
//                                        // auxiliary power), a speed, or both
//               targetSpeedMs: 5.2,
//               driveBy: 'speed',        // optional, when both are given: which one the
//                                        // driver (and the simulator) should follow
//                                        // (default: the power)
//               predictedEndSoc: 0.04,   // optional prediction: SoC (0..1) at the finish
//               predictedFinishS: 5400,  // optional prediction: race time (s) at the finish
//               details: { 'Allowed decay': '5.1 %/km' },  // optional extra values to show
//               info: 'free text shown in the UI',
//               alternatives: [{ key, label, out }],  // optional second outputs; out = an
//                                        // object like this one (or error: 'text')
//           };
//       A solver must return at least an advice or a prediction.
//       },
//   });
//
// If a required measurement is missing the solver is not called and shows as
// "needs: …". If solve() throws, the error is shown instead of crashing the rest.

window.Strategy = window.Strategy || {};

(function (S) {
    const solvers = [];

    S.registerSolver = function (def) {
        if (!def || !def.id || typeof def.solve !== 'function') {
            console.error('registerSolver: a solver needs an id and a solve() function', def);
            return;
        }
        const solver = { name: def.id, requires: [], ...def };
        const existing = solvers.findIndex(s => s.id === def.id);
        if (existing !== -1) solvers[existing] = solver; else solvers.push(solver);
        if (typeof S.onSolversChanged === 'function') S.onSolversChanged();
    };

    // Each distinct solver error is logged to the console once, not on every call.
    const loggedErrors = new Set();

    S.getSolvers = () => solvers.slice();

    // Runs one solver and normalises its answer. If only a power or only a
    // speed is returned, the other is filled in from ctx.boat so every solver
    // can be compared on both.
    S.runSolver = function (solver, ctx, state, memory) {
        const base = { id: solver.id, name: solver.name, canMiss: solver.canMiss || '' };
        const missing = solver.requires.filter(k => !(k in state.measurements));
        if (missing.length) return { ...base, status: 'missing', missing };

        let out;
        try {
            out = solver.solve(ctx, state, memory) || {};
        } catch (err) {
            const key = `${solver.id}: ${err && err.message}`;
            if (!loggedErrors.has(key)) { loggedErrors.add(key); console.error(`Solver ${solver.id} failed:`, err); }
            return { ...base, status: 'error', error: String(err && err.message || err), ...alternativesOf(base, ctx, err && err.alternatives) };
        }
        return { ...normalise(base, ctx, out), ...alternativesOf(base, ctx, out.alternatives) };
    };

    // Second outputs of a solver, each in the same form as a normal result, with
    // id 'solver/key' and the name of the solver + label. {} when there are none.
    function alternativesOf(base, ctx, list) {
        if (!list || !list.length) return {};
        return { alternatives: list.map(a => {
            const b = { id: `${base.id}/${a.key}`, name: `${base.name}: ${a.label}`, label: a.label, parentId: base.id, canMiss: base.canMiss };
            return a.error ? { ...b, status: 'error', error: a.error } : normalise(b, ctx, a.out);
        }) };
    }

    // All results in one list, every second output right after its solver
    S.withAlternatives = results => results.flatMap(r => [r, ...(r.alternatives || [])]);

    function normalise(base, ctx, out) {
        const num = v => typeof v === 'number' && isFinite(v);
        const hasP = num(out.targetPowerW);
        const hasV = num(out.targetSpeedMs);
        const hasPrediction = num(out.predictedEndSoc) || num(out.predictedFinishS);
        if (!hasP && !hasV && !hasPrediction)
            return { ...base, status: 'error', error: 'returned no advice (targetPowerW / targetSpeedMs) and no prediction' };

        return {
            ...base,
            status: 'ok',
            // What the boat should be driven by: the speed if the solver gave one
            // without a power, otherwise the power; null when it only predicts.
            // A solver that returns both may choose with out.driveBy: 'speed' | 'power'.
            driveBy: out.driveBy === 'speed' && hasV ? 'speed'
                   : out.driveBy === 'power' && hasP ? 'power'
                   : hasP ? 'power' : hasV ? 'speed' : null,
            targetPowerW: hasP ? out.targetPowerW : hasV ? S.motorPower(ctx.boat, out.targetSpeedMs) : null,
            targetSpeedMs: hasV ? out.targetSpeedMs : hasP ? S.speedForMotor(ctx.boat, out.targetPowerW) : null,
            // true when that value was filled in from the boat model, not by the solver
            powerFromModel: !hasP && hasV,
            speedFromModel: hasP && !hasV,
            predictedEndSoc: num(out.predictedEndSoc) ? out.predictedEndSoc : null,
            predictedFinishS: num(out.predictedFinishS) ? out.predictedFinishS : null,
            details: out.details || null,
            info: out.info || '',
            raw: out,
        };
    }

    // memories: an object { solverId: memoryObject } kept by the caller.
    S.runAllSolvers = function (ctx, state, memories) {
        return solvers.map(solver => {
            if (!memories[solver.id]) memories[solver.id] = {};
            return S.runSolver(solver, ctx, state, memories[solver.id]);
        });
    };
})(window.Strategy);
