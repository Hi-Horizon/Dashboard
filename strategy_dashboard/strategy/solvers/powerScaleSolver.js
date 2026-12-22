// ─── SOLVER 4: MEASURED MOTOR & SOLAR POWER, SCALED ───────────────────────────
// Time trial and endurance. Like Solver 1 it only scales from where
// the boat is now (of the boat model it uses the shape, not the level), but instead of the SoC decay it uses the
// motor and solar power measured now:
//
// Needs      soc, motorPowerW, solarPowerW, velocityMs
// Motor      motor(v) = P_ref × curve(v) / curve(v_ref)   from the operating point now;
//            with the k·vⁿ/η curve that is P_ref × (v / v_ref)ⁿ
//            (P_ref, v_ref smoothed; only updated outside zones and not right after
//            one; curve = speed–power relation from the boat model settings)
// Solar      measured now: once as the current value (constant), once predicted
//            with the forecast
// Battery    drain = motor + auxiliary − solar

Strategy.makeEnergySolver({
    id: 'power-scale',
    name: 'S4 Motor & solar power, scaled',
    requires: ['soc', 'motorPowerW', 'solarPowerW', 'velocityMs'],
    canMiss: 'Works without SoC decay',
    setup(ctx, state, memory, z) {
        const m = state.measurements;
        const model = Strategy.scaledModel(ctx, memory, z, m.motorPowerW, m.velocityMs, 'measured');
        if (!model) throw new Error('needs a moving boat with motor power to scale from');
        return {
            models: [model],
            solarW: m.solarPowerW, solarNote: 'measured',
        };
    },
});
