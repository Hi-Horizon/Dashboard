// ─── SPEED → MOTOR POWER RELATION ─────────────────────────────────────────────
// The one place where the boat's speed–power relation is worked out. Everything
// else (solvers S2–S4, the simulator, the zone calculation, the km/h ↔ W
// conversions) asks S.motorCurve() or S.motorPower().
//
// Set on the website, box "Boat model":
//   curveType 'drag'   motor(v) = dragK · vⁿ / η          (v in m/s)
//   curveType 'own'    motor(v) = your own formula in v   (v in km/h or m/s)
//
// Both give the electrical motor power in W, WITHOUT the auxiliary power, which is
// added separately (set it to 0 if your own relation already includes it).

window.Strategy = window.Strategy || {};

(function (S) {
    const FUNCTIONS = { exp: Math.exp, sqrt: Math.sqrt, ln: Math.log, log10: Math.log10, abs: Math.abs };
    const CHECK_TO_KMH = 100;            // the solvers search up to this speed
    const CHECK_FROM_KMH = 5;            // a fitted curve may dip a little below this

    // Formula text → function of v. Throws an Error that can be shown to the user.
    //   numbers (0.35, 0,35 or 1e-3), v (or x), + − * / ^ ( ), exp sqrt ln log10 abs
    //   "2v^3" = 2·v³; a leading "P =" or "f(v) =" is ignored
    S.parseFormula = function (text) {
        const src = String(text).toLowerCase()
            .replace(/^\s*[a-z]+\s*(\(\s*[vx]\s*\))?\s*=/, '')
            .replace(/\*\*/g, '^').replace(/[·×]/g, '*').replace(/[−–]/g, '-').replace(/÷/g, '/')
            .replace(/²/g, '^2').replace(/³/g, '^3').replace(/,/g, '.');
        const tokens = [];
        const re = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)|(log10|[a-z]+)|([-+*/^()]))/y;
        const end = src.trimEnd().length;
        while (re.lastIndex < end) {
            const at = re.lastIndex, m = re.exec(src);
            if (!m) throw new Error(`"${src.slice(at).trim()[0]}" is not understood`);
            tokens.push(m[1] !== undefined ? { num: parseFloat(m[1]) } : m[2] ? { name: m[2] } : { op: m[3] });
        }
        if (!tokens.length) throw new Error('type a formula');

        let i = 0;
        const isOp = o => i < tokens.length && tokens[i].op === o;
        function sum() {
            let a = product();
            while (isOp('+') || isOp('-')) {
                const plus = tokens[i++].op === '+', l = a, r = product();
                a = plus ? v => l(v) + r(v) : v => l(v) - r(v);
            }
            return a;
        }
        function product() {
            let a = signed();
            for (;;) {
                const l = a;
                if (isOp('*')) { i++; const r = signed(); a = v => l(v) * r(v); }
                else if (isOp('/')) { i++; const r = signed(); a = v => l(v) / r(v); }
                else if (i < tokens.length && (!tokens[i].op || tokens[i].op === '(')) { const r = power(); a = v => l(v) * r(v); }
                else return a;
            }
        }
        function signed() {
            if (isOp('-')) { i++; const a = signed(); return v => -a(v); }
            if (isOp('+')) { i++; return signed(); }
            return power();
        }
        function power() {
            const a = atom();
            if (!isOp('^')) return a;
            i++;
            const b = signed();
            return v => Math.pow(a(v), b(v));
        }
        function atom() {
            const t = tokens[i++];
            if (!t) throw new Error('the formula stops too early');
            if (t.num !== undefined) return () => t.num;
            if (t.op === '(') return closing(sum());
            if (t.op) throw new Error(`"${t.op}" is in an unexpected place`);
            if (t.name === 'v' || t.name === 'x') return v => v;
            const f = Object.hasOwn(FUNCTIONS, t.name) ? FUNCTIONS[t.name] : null;
            if (!f) throw new Error(`"${t.name}" is unknown: use v for the speed`);
            if (!isOp('(')) throw new Error(`write ${t.name}( … )`);
            i++;
            const a = closing(sum());
            return v => f(a(v));
        }
        function closing(a) {
            if (!isOp(')')) throw new Error('a ")" is missing');
            i++;
            return a;
        }
        const f = sum();
        if (i < tokens.length) throw new Error(`"${tokens[i].op}" is in an unexpected place`);
        return f;
    };

    // Own formula → { f(v in m/s) → W ≥ 0, error }. Checked over the whole speed
    // range, because the planner needs more power for more speed everywhere.
    let cache = { unit: null, formula: null, value: null };
    function ownCurve(boat) {
        if (cache.unit === boat.curveUnit && cache.formula === boat.curveFormula) return cache.value;
        let value;
        try {
            const raw = S.parseFormula(boat.curveFormula);
            const factor = boat.curveUnit === 'm/s' ? 1 : 3.6;
            const f = v => Math.max(0, raw(Math.max(0, v) * factor));
            let prev = null;
            for (let kmh = 0; kmh <= CHECK_TO_KMH; kmh += 0.5) {
                const p = f(kmh / 3.6);
                if (!isFinite(p)) throw new Error(`no power at ${kmh} km/h`);
                if (kmh > CHECK_FROM_KMH && p < prev - 1e-9)
                    throw new Error(`the power goes down above ${kmh - 0.5} km/h; it must keep rising up to ${CHECK_TO_KMH} km/h`);
                prev = p;
            }
            if (!(prev > f(CHECK_FROM_KMH / 3.6))) throw new Error('the power must rise with the speed');
            value = { f, error: null };
        } catch (err) { value = { f: null, error: err.message }; }
        cache = { unit: boat.curveUnit, formula: boat.curveFormula, value };
        return value;
    }

    // The relation as a function: v (m/s) → motor power (W, without auxiliary).
    // curveScale: only set by the simulator, for a "true" boat that differs.
    S.motorCurve = function (boat) {
        const own = boat.curveType === 'own' ? ownCurve(boat).f : null;
        if (own) {
            const scale = boat.curveScale ?? 1;
            return v => own(v) * scale;
        }
        const { dragK, dragExponent, drivetrainEfficiency } = boat;
        return v => dragK * Math.pow(Math.max(0, v), dragExponent) / drivetrainEfficiency;
    };
    S.motorPower = (boat, v) => S.motorCurve(boat)(v);
    // null, or why the own formula cannot be used (k·vⁿ/η is used instead)
    S.powerCurveError = boat => boat.curveType === 'own' ? ownCurve(boat).error : null;

    // Electrical power (motor + auxiliary) needed to sail at water speed v (m/s).
    S.powerForSpeed = (boat, v) => boat.auxPowerW + S.motorPower(boat, v);

    // Water speed (m/s) reached with electrical power P (W, motor + auxiliary).
    S.speedForPower = function (boat, P) {
        const motor = P - boat.auxPowerW;
        if (motor <= 0) return 0;
        if (boat.curveType !== 'own' || S.powerCurveError(boat))
            return Math.pow(motor * boat.drivetrainEfficiency / boat.dragK, 1 / boat.dragExponent);
        let lo = 0, hi = CHECK_TO_KMH / 3.6;
        const curve = S.motorCurve(boat);
        if (curve(hi) <= motor) return hi;
        for (let n = 0; n < 45; n++) {
            const mid = (lo + hi) / 2;
            if (curve(mid) <= motor) lo = mid; else hi = mid;
        }
        return lo;
    };

    // Water speed (m/s) reached with motor power M (W, without auxiliary).
    S.speedForMotor = (boat, M) => S.speedForPower(boat, M + boat.auxPowerW);

    // The k·vⁿ/η settings written as a formula, to start an own one from
    S.dragAsFormula = function (boat, unit) {
        const c = boat.dragK / boat.drivetrainEfficiency / Math.pow(unit === 'm/s' ? 1 : 3.6, boat.dragExponent);
        return `${parseFloat(c.toPrecision(4))}*v^${boat.dragExponent}`;
    };
})(window.Strategy);
