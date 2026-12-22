// ─── SOLVER 1: SoC DECAY (minimal data) ───────────────────────────────────────
// Time trial and endurance, with the shared energy planner (energyPlanner.js).
//
// Needs      soc, socPerHour (net: SoC used per hour while sailing normally, sun
//            included), velocityMs
//            SoC per km = socPerHour / velocity (km/h), with the velocity at which
//            the decay was measured (decayVelocityMs if given, else velocityMs)
// Zones      motor power (W) in each speed zone at its limit, set per zone speed on the
//            website; the sun there = panel area × efficiency × forecast (no
//            forecast: no sun)
//
// The only assumption about the boat: energy per km grows with v², so the net
// battery drain at speed v is
//     drain(v) = SoC per km × capacity × v(km/h) × (v / v_measured)²
// No power curve, and outside zones no solar forecast (the sun is hidden in the decay).
// A zone sailed below its limit needs its motor power × (v / v_limit)³.
// If the decay ≤ 0 (the sun covers the motor) this rule cannot be used: the advice
// is then 10 % faster per update until the battery drains again.
//
// The decay and velocity are only remembered while OUTSIDE a speed zone (inside a
// zone the measured decay is the zone's), and not in the first 150 m after one.
//
// Second output ("from estimated motor and solar power"): works like Solver 4, with
// both powers estimated for the time of the decay:
//   solar   panel area × panel efficiency × forecast irradiance (boat model settings)
//   motor   battery drain + solar − auxiliary, so together they match the decay
//   Without a forecast (or panel data) the other way round: motor from the
//   speed–power relation, solar = motor + auxiliary − battery drain.
// It gives a motor power, a speed, and uses the forecast for the rest of the race.

// The plan from the SoC decay alone (also the second output of Solver 2).
// zoneFallback(zone): motor power (W) for a zone without a value set; left out = an error then.
Strategy.decaySetup = function (ctx, state, memory, z, zoneFallback) {
    const S = Strategy, m = state.measurements, cap = ctx.boat.batteryCapacityWh;
    const known = zn => typeof zn.powerW === 'number' && isFinite(zn.powerW);
    const missing = zoneFallback ? null : ctx.lapZones.find(zn => !known(zn));
    if (missing) throw new Error(`set the motor power for the ${S.msToKmh(missing.vMaxMs).toFixed(1)} km/h zones`);
    const vDecay = m.decayVelocityMs ?? m.velocityMs, perKm = S.socPerKm(m.socPerHour, vDecay);
    if (perKm !== null && (z.steady || memory.rate === undefined)) { memory.rate = perKm; memory.rateV = vDecay; }
    if (memory.rate === undefined || z.vNow === null) throw new Error('needs a moving boat: SoC per km = SoC per hour ÷ velocity');
    const rate = memory.rate, v0 = memory.rateV;
    z.details['Decay now'] = `${S.fmt.pctH(rate * S.msToKmh(v0))} at ${S.fmt.kmh(v0)} = ${S.fmt.pctKm(rate)}` + (z.steady ? '' : ' (last measured outside a zone)');

    if (rate <= 0) return { early: {
        targetSpeedMs: z.inZone ? state.speedLimitNowMs : z.vNow * 1.1,
        info: 'Battery is not draining at this speed → go 10 % faster' } };

    return {
        models: [{ label: 'Plan', motor: v => rate * cap * S.msToKmh(v) * Math.pow(v / v0, 2) }],
        solarW: null, aux: 0, zoneMotorW: zoneFallback, noPower: true,
    };
};

// Motor and solar power estimated from the decay and the forecast (see above)
Strategy.estimatedPowersSetup = function (ctx, state, memory, z) {
    const S = Strategy, m = state.measurements, b = ctx.boat, aux = b.auxPowerW || 0;
    const v = m.decayVelocityMs ?? m.velocityMs;
    if (!(v > 0.3)) throw new Error('needs a moving boat');
    const drainW = S.drainFromDecay(ctx, m.socPerHour);
    const atNow = state.clockTimeS === null ? null : state.clockTimeS - (state.agesS.socPerHour || 0);
    const perG = (b.panelAreaM2 || 0) * (b.panelEfficiency || 0);
    const bySun = ctx.forecast && atNow !== null && perG > 0;
    let solar = bySun ? perG * ctx.forecast.atClock(atNow) : 0, pvRatio;
    if (bySun && drainW + solar - aux > 0) pvRatio = perG;
    else solar = Math.max(0, S.motorCurve(b)(v) + aux - drainW);
    const motor = drainW + solar - aux;
    const how = pvRatio !== undefined ? `${b.panelAreaM2} m² × ${S.fmt.pct(b.panelEfficiency)} × forecast` : 'motor from the speed–power relation';
    z.details['Solar power now'] = `${solar.toFixed(0)} W estimated (${how})`;
    z.details['Motor power now'] = `${motor.toFixed(0)} W estimated: drain ${drainW.toFixed(0)} W + solar − aux`;
    const model = S.scaledModel(ctx, memory, z, motor, v, 'estimated');
    if (!model) throw new Error(`the estimates give ${motor.toFixed(0)} W motor power: check the decay`);
    const latest = S.plannerMemory.latest;
    return {
        models: [model], pvRatio,
        solarW: latest(memory, 'solarEst', solar, z.steady),
        solarAtS: latest(memory, 'solarEstAtS', atNow, z.steady), solarNote: 'estimated',
    };
};

Strategy.makeEnergySolver({
    id: 'soc-per-km',
    name: 'S1 SoC decay (minimal data)',
    requires: ['soc', 'socPerHour', 'velocityMs'],
    canMiss: 'Works without motor and solar power',
    setup: (ctx, state, memory, z) => Strategy.decaySetup(ctx, state, memory, z),
    alternatives: [{ key: 'power', label: 'from estimated motor and solar power', setup: Strategy.estimatedPowersSetup }],
});
