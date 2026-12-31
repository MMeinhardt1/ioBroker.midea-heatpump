'use strict';

const assert = require('node:assert');
const { REFRIGERANTS, getRefrigerant, cycle } = require('../lib/refrigerant');
const { MODELS } = require('../lib/models');

// reference values from CoolProp 7 (pressure bar abs, temperature °C, h kJ/kg, s kJ/(kg K))
const REF = {
    R290: {
        vapour: [
            [3, -13.676, 559.686, 2.39367],
            [3, -9.176, 567.012, 2.42166],
            [3, 5.824, 591.783, 2.51292],
            [3, 30.824, 634.567, 2.65975],
            [4.8, 0.881, 576.157, 2.37515],
            [4.8, 5.381, 584.009, 2.40357],
            [4.8, 20.381, 610.415, 2.49591],
            [4.8, 45.381, 655.662, 2.6438],
            [8, 18.818, 595.229, 2.35901],
            [8, 23.318, 603.889, 2.38844],
            [8, 38.318, 632.709, 2.48328],
            [8, 63.318, 681.397, 2.63361],
            [14.2, 42.078, 616.628, 2.34237],
            [14.2, 46.578, 626.822, 2.37448],
            [14.2, 61.578, 659.83, 2.47538],
            [14.2, 86.578, 713.895, 2.63115],
            [23.5, 65.65, 630.875, 2.31825],
            [23.5, 70.15, 644.108, 2.35706],
            [23.5, 85.15, 683.892, 2.47053],
            [23.5, 110.15, 745.095, 2.63569],
            [30, 78.212, 631.809, 2.29247],
            [30, 82.712, 648.776, 2.34046],
            [30, 97.712, 694.537, 2.46651],
            [30, 122.712, 760.663, 2.63914],
        ],
        sat: [
            [-30, 1.67832, 127.975],
            [-10.5, 3.39604, 174.134],
            [0, 4.74458, 200.0],
            [25.3, 9.59364, 265.922],
            [41.6, 14.20698, 311.796],
            [65, 23.42951, 384.604],
        ],
    },
    R32: {
        vapour: [
            [3, -27.231, 507.674, 2.26559],
            [3, -22.731, 512.15, 2.28363],
            [3, -7.731, 526.291, 2.33849],
            [3, 17.269, 548.843, 2.41971],
            [4.8, -14.96, 511.996, 2.21488],
            [4.8, -10.46, 516.854, 2.23354],
            [4.8, 4.54, 532.029, 2.28974],
            [4.8, 29.54, 555.878, 2.37199],
            [8, -0.006, 515.825, 2.15843],
            [8, 4.494, 521.248, 2.17812],
            [8, 19.494, 537.935, 2.23668],
            [8, 44.494, 563.638, 2.32099],
            [14.2, 19.145, 517.683, 2.09041],
            [14.2, 23.645, 524.105, 2.11222],
            [14.2, 38.645, 543.342, 2.17549],
            [14.2, 63.645, 571.993, 2.26393],
            [23.5, 38.334, 514.504, 2.02067],
            [23.5, 42.834, 522.608, 2.0465],
            [23.5, 57.834, 545.65, 2.1178],
            [23.5, 82.834, 578.199, 2.21268],
            [30, 48.515, 509.642, 1.97946],
            [30, 53.015, 519.281, 2.00922],
            [30, 68.015, 545.281, 2.08723],
            [30, 93.015, 580.455, 2.18683],
        ],
        sat: [
            [-30, 2.73442, 149.448],
            [-10.5, 5.72594, 181.914],
            [0, 8.13101, 200.0],
            [25.3, 17.03235, 246.178],
            [41.6, 25.76446, 278.988],
            [65, 43.84271, 335.8],
        ],
    },
};

describe('Refrigerant tables', () => {
    for (const name of REFRIGERANTS) {
        describe(name, () => {
            const r = getRefrigerant(name);
            it('saturation pressure, temperature and liquid enthalpy', () => {
                for (const [t, p, hl] of REF[name].sat) {
                    assert.ok(Math.abs(Number(r.pSat(t)) - p) / p < 2e-4, `pSat(${t})`);
                    assert.ok(Math.abs(Number(r.tSat(p)) - t) < 0.01, `tSat(${p})`);
                    assert.ok(Math.abs(Number(r.hLiquid(t)) - hl) < 0.05, `hLiquid(${t})`);
                }
            });
            it('superheated vapour from close to the dew point up to 45 K superheat', () => {
                for (const [p, t, h, s] of REF[name].vapour) {
                    assert.ok(Math.abs(Number(r.hVapour(p, t)) - h) < 0.8, `h(${p} bar, ${t} °C)`);
                    assert.ok(Math.abs(Number(r.sVapour(p, t)) - s) < 0.003, `s(${p} bar, ${t} °C)`);
                }
            });
            it('returns null below the dew point and outside the tables', () => {
                const tDew = Number(r.tSat(8));
                assert.strictEqual(r.hVapour(8, tDew - 1), null);
                assert.strictEqual(r.tSat(0.01), null);
                assert.strictEqual(r.pSat(500), null);
            });
        });
    }
    it('unknown refrigerant throws', () => {
        assert.throws(() => getRefrigerant('R12'), /Unknown refrigerant/);
    });
});

describe('Heating cycle', () => {
    const r = getRefrigerant('R290');
    it('matches CoolProp for the measured operating points of an R290 unit', () => {
        // heating at 6 °C outdoor, hot water at the end of a charge (median values from a real unit)
        const heating = cycle(r, { pHigh: 14.2, pLow: 4.8, tDischarge: 55, assumeSuperheat: 5, assumeSubcooling: 3 });
        const dhw = cycle(r, { pHigh: 23.5, pLow: 4.8, tDischarge: 85, assumeSuperheat: 5, assumeSubcooling: 3 });
        assert.ok(heating && dhw);
        assert.ok(Math.abs(heating.tCond - 41.58) < 0.05);
        assert.ok(Math.abs(heating.tEvap - 0.38) < 0.05);
        assert.ok(Math.abs(heating.h1 - 584.01) < 0.5);
        assert.ok(Math.abs(heating.h2 - 645.48) < 0.5);
        assert.ok(Math.abs(heating.cop - 5.57) < 0.05);
        assert.ok(Math.abs(heating.isentropicEfficiency - 0.85) < 0.01);
        assert.ok(Math.abs(dhw.cop - 3.1) < 0.05);
        assert.strictEqual(heating.h4, heating.h3);
        assert.strictEqual(heating.superheatMeasured, false);
    });
    it('uses measured suction and liquid temperatures', () => {
        const c = cycle(r, { pHigh: 14.2, pLow: 4.8, tDischarge: 55, tSuction: 7, tLiquid: 37 });
        assert.ok(c);
        assert.ok(Math.abs(c.superheat - (7 - c.tEvap)) < 1e-9);
        assert.ok(Math.abs(c.subcooling - (c.tCond - 37)) < 1e-9);
        assert.strictEqual(c.superheatMeasured, true);
        assert.strictEqual(c.subcoolingMeasured, true);
    });
    it('rejects implausible values', () => {
        const base = { pHigh: 14.2, pLow: 4.8, tDischarge: 55, assumeSuperheat: 5, assumeSubcooling: 3 };
        assert.strictEqual(cycle(r, { ...base, pHigh: 4 }), null, 'high pressure below low pressure');
        assert.strictEqual(cycle(r, { ...base, tDischarge: 40 }), null, 'discharge below condensing temperature');
        assert.strictEqual(cycle(r, { ...base, tSuction: -5 }), null, 'negative superheat');
        assert.strictEqual(cycle(r, { ...base, assumeSuperheat: undefined }), null, 'no superheat');
        assert.strictEqual(cycle(r, { ...base, pLow: NaN }), null, 'missing pressure');
    });
    it('every model names a supported refrigerant', () => {
        for (const m of MODELS) {
            assert.ok(m.refrigerant && REFRIGERANTS.includes(m.refrigerant), m.id);
        }
    });
});

describe('Refrigerant monitor', () => {
    const { RefrigerantMonitor } = require('../lib/refrigerant-monitor');
    const { REFRIGERANT_SENSORS } = require('../lib/models/midea-common');
    // heating at 7 °C outdoor (median of a real unit): 14.4 / 4.9 bar, Tp 53, Th 8, T2 34, flow 39
    const HEATING = { 116: 1440, 117: 490, 108: 53, 109: 8, 112: 34, 110: 39, 107: 7, 100: 25, 128: 0 };

    /**
     * Feed values every 10 s.
     *
     * @param {RefrigerantMonitor} m - monitor
     * @param {Record<number, number>} values - register values
     * @param {number} from - start time in ms
     * @param {number} minutes - duration
     * @returns {number} end time
     */
    function feed(m, values, from, minutes) {
        let t = from;
        for (let i = 0; i < minutes * 6; i++) {
            for (const [a, v] of Object.entries(values)) {
                m.onRegister(Number(a), v, v);
            }
            m.update(t);
            t += 10000;
        }
        return t;
    }

    it('calculates the cycle values only after 10 minutes of steady operation', () => {
        /** @type {Record<string, number|boolean>} */
        const out = {};
        const m = new RefrigerantMonitor('R290', REFRIGERANT_SENSORS, (rel, val) => (out[rel] = val));
        let t = feed(m, HEATING, 0, 9);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], false);
        assert.strictEqual(out['Kaeltekreis.COP_geschaetzt'], undefined);
        t = feed(m, HEATING, t, 2);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], true);
        assert.strictEqual(out['Kaeltekreis.T_Verfluessigung'], 42.2);
        assert.strictEqual(out['Kaeltekreis.T_Verdampfung'], 1.1);
        assert.strictEqual(out['Kaeltekreis.Ueberhitzung'], 6.9);
        assert.strictEqual(out['Kaeltekreis.Unterkuehlung'], 8.2);
        assert.strictEqual(out['Kaeltekreis.Heissgas_Ueberhitzung'], 10.8);
        assert.strictEqual(out['Kaeltekreis.Abstand_Verfluessiger'], 3.2);
        assert.strictEqual(out['Kaeltekreis.Abstand_Verdampfer'], 5.9);
        assert.strictEqual(out['Kaeltekreis.COP_geschaetzt'], 5.27);
        // Tp reads too low at 25 Hz: no efficiency from Tp
        assert.strictEqual(out['Kaeltekreis.Guetegrad_Tp'], undefined);
        assert.ok(t > 0);
    });

    it('starts again after a defrost or a compressor stop', () => {
        /** @type {Record<string, number|boolean>} */
        const out = {};
        const m = new RefrigerantMonitor('R290', REFRIGERANT_SENSORS, (rel, val) => (out[rel] = val));
        let t = feed(m, HEATING, 0, 12);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], true);
        t = feed(m, { ...HEATING, 128: 2 }, t, 1);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], false, 'defrost');
        t = feed(m, HEATING, t, 5);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], false, 'not yet steady after the defrost');
        t = feed(m, { ...HEATING, 100: 0 }, t, 1);
        assert.strictEqual(out['Kaeltekreis.Gueltig'], false, 'compressor off');
    });

    it('calculates the efficiency from Tp at high load (hot water)', () => {
        /** @type {Record<string, number|boolean>} */
        const out = {};
        const m = new RefrigerantMonitor('R290', REFRIGERANT_SENSORS, (rel, val) => (out[rel] = val));
        feed(m, { 116: 2370, 117: 490, 108: 85, 109: 7, 112: 55, 110: 63, 107: 7, 100: 53, 128: 0 }, 0, 12);
        assert.strictEqual(out['Kaeltekreis.Guetegrad_Tp'], 0.79);
        assert.strictEqual(out['Kaeltekreis.Unterkuehlung'], 10.6);
    });

    it('cycle with a given isentropic efficiency', () => {
        const r = getRefrigerant('R290');
        const c = cycle(r, { pHigh: 14.4, pLow: 4.9, tSuction: 8, tLiquid: 34, isentropicEfficiency: 0.75 });
        assert.ok(c);
        assert.ok(Math.abs(c.isentropicEfficiency - 0.75) < 1e-9);
        assert.ok(Math.abs(c.cop - 5.27) < 0.02);
    });
});
