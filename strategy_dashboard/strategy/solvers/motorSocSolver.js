// ─── SOLVER 3: SoC DECAY + MEASURED MOTOR POWER → SOLAR POWER ─────────────────
// Time trial and endurance. For a boat without a solar sensor: the solar power is
// worked out from the motor power and how fast the battery drains.
// The mirror image of Solver 2.
//
// Needs      soc, socPerHour, motorPowerW, velocityMs
// Solar now  battery drain (W) = socPerHour × capacity (Wh)
//            solar = motor + auxiliary − battery drain   (never below 0; not averaged;
//            only updated outside zones and not right after one, where the decay lags)
//            planned once as constant and once scaled with the forecast
// Motor(v)   measured motor power × (v / v_now)ⁿ   (or the shape of the own formula)

Strategy.makeEnergySolver({
    id: 'motor-soc',
    name: 'S3 SoC decay + motor → solar power',
    requires: ['soc', 'socPerHour', 'motorPowerW', 'velocityMs'],
    canMiss: 'Works without solar power',
    setup(ctx, state, memory, z) {
        const S = Strategy, m = state.measurements, latest = S.plannerMemory.latest;
        const drainW = S.drainFromDecay(ctx, m.socPerHour);
        const W = latest(memory, 'solarEst', m.motorPowerW + (ctx.boat.auxPowerW || 0) - drainW, z.steady);
        // The time this estimate stands for: when the decay was measured
        const atS = latest(memory, 'solarEstAtS',
            state.clockTimeS === null ? null : state.clockTimeS - (state.agesS.socPerHour || 0), z.steady);
        z.details['Battery drain now'] = `${drainW.toFixed(0)} W (${S.fmt.pctH(m.socPerHour)})`;
        const model = S.scaledModel(ctx, memory, z, m.motorPowerW, m.velocityMs, 'measured');
        if (!model) throw new Error('needs a moving boat with motor power to scale from');
        return {
            models: [model],
            solarW: Math.max(0, W), solarAtS: atS, solarNote: `estimated: motor ${m.motorPowerW.toFixed(0)} W + aux − drain`,
        };
    },
});
