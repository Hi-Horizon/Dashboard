// ─── EXAMPLE SOLVER ───────────────────────────────────────────────────────────
// Only here to show the solver interface and to give the simulator something
// to drive with. It is NOT a strategy: it just holds a fixed power.
// Copy this file to make your own solver, and add a <script> tag for it in
// viewer.html (below the other solver scripts).

Strategy.registerSolver({
    id: 'example-fixed-power',
    name: 'Example: fixed 800 W',
    canMiss: 'Needs no measurements, for testing only',
    requires: [],               // e.g. ['soc', 'solarPowerW']

    solve(ctx, state, memory) {
        return {
            targetPowerW: 800,      // motor power, without the auxiliary power
            info: 'example only',
        };
    },
});
