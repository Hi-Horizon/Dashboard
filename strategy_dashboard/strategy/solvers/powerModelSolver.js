// ─── SOLVER 2: SoC DECAY + MEASURED SOLAR → MOTOR POWER ───────────────────────
// Time trial and endurance. For a boat without a motor power measurement: the
// motor power is worked out from how fast the battery drains and the solar power.
// The mirror image of Solver 3.
//
// Needs      soc, socPerHour, solarPowerW, velocityMs
// Motor now  battery drain (W) = socPerHour × capacity (Wh)
//            motor = battery drain + solar − auxiliary
//            (solar at the time of the decay: moved there with the forecast)
// Motor(v)   motor now × (v / v_now)ⁿ   (or the shape of the own formula), so
//            keeping the current speed needs no speed–power relation at all.
//            v_now = the speed the decay was measured at (decayVelocityMs if given)
// Solar      measured now; planned once as constant and once scaled with the forecast
//
// Two outputs: the main one from the estimated motor power (above), the second one
// from the SoC decay alone, planned like Solver 1. Speed
// zones use the motor power set on the website, or the estimated motor power when
// not set. The motor power shown with the second output's speed is the estimated one.

(function (S) {
    // Motor model from decay and solar; { model, motorW, v }, model null when impossible
    function estimateMotor(ctx, state, memory, z) {
        const m = state.measurements, aux = ctx.boat.auxPowerW || 0;
        const at = key => state.clockTimeS === null ? null : state.clockTimeS - (state.agesS[key] || 0);
        const drainW = S.drainFromDecay(ctx, m.socPerHour);
        const solarThen = S.solarAtTime(ctx, m.solarPowerW, at('solarPowerW'), at('socPerHour'));
        const motorW = drainW + solarThen - aux, v = m.decayVelocityMs ?? m.velocityMs;
        z.details['Battery drain now'] = `${drainW.toFixed(0)} W (${S.fmt.pctH(m.socPerHour)})`;
        z.details['Motor power now'] = `${motorW.toFixed(0)} W estimated: drain + solar ${solarThen.toFixed(0)} W − aux`;
        const model = S.scaledModel(ctx, memory, z, motorW, v, 'from the decay');
        return { model, motorW, v };
    }

    S.makeEnergySolver({
        id: 'power-model',
        name: 'S2 SoC decay + solar → motor power',
        requires: ['soc', 'socPerHour', 'solarPowerW', 'velocityMs'],
        canMiss: 'Works without motor power',
        setup(ctx, state, memory, z) {
            const { model, motorW, v } = estimateMotor(ctx, state, memory, z);
            if (!model) throw new Error(v > 0.3
                ? `decay and solar power give ${motorW.toFixed(0)} W motor power: check these two values`
                : 'needs a moving boat');
            return { models: [model], solarW: state.measurements.solarPowerW, solarNote: 'measured' };
        },
        alternatives: [{
            key: 'decay', label: 'from the SoC decay',
            setup(ctx, state, memory, z) {
                const { model } = estimateMotor(ctx, state, memory, z);
                const su = S.decaySetup(ctx, state, memory, z, model ? zn => Math.max(0, model.motor(zn.vMaxMs)) : undefined);
                su.zoneSunW = state.measurements.solarPowerW;
                return model ? { ...su, motorFor: model.motor } : su;
            },
        }],
    });
})(window.Strategy);
