'use strict';

const { getRefrigerant, cycle } = require('./refrigerant');

/**
 * Typical isentropic efficiency of a small inverter compressor at part load. The estimated cycle COP and
 * the enthalpies h2 use this value, because the discharge sensor (Tp) sits on the pipe surface and reads too
 * low at part load.
 */
const ASSUMED_EFFICIENCY = 0.75;

/**
 * @typedef {object} SensorMap
 * @property {number} pHigh - register of the high pressure
 * @property {number} pLow - register of the low pressure
 * @property {number} pressureFactor - factor from the scaled register value to bar (kPa: 0.01)
 * @property {number} tDischarge - register of the compressor discharge temperature (Tp)
 * @property {number} tSuction - register of the compressor suction temperature (Th)
 * @property {number} tLiquid - register of the liquid refrigerant temperature after the condenser (T2)
 * @property {number} tFlow - register of the water flow temperature
 * @property {number} tOutdoor - register of the outdoor temperature
 * @property {number} frequency - register of the compressor frequency
 * @property {[number, number]} defrost - register and bit of the defrost status
 */

/**
 * @typedef {object} MonitorOptions
 * @property {number} [steadyMin] - minutes the compressor must run (and not defrost) before values are calculated
 * @property {number} [windowMin] - minutes over which the inputs are averaged (whole degrees from the unit)
 * @property {number} [efficiencyMinHz] - minimum frequency for the efficiency from Tp
 */

/** Calculates the refrigerant cycle values from the measured pressures and temperatures. */
class RefrigerantMonitor {
    /**
     * @param {string} refrigerant - refrigerant of the model
     * @param {SensorMap} sensors - registers of the sensors
     * @param {(rel: string, val: number|boolean, name: string, unit?: string, role?: string) => void} put - write a state
     * @param {MonitorOptions} [opts] - options
     */
    constructor(refrigerant, sensors, put, opts = {}) {
        this.r = getRefrigerant(refrigerant);
        this.s = sensors;
        this.put = put;
        this.steadyMs = (opts.steadyMin ?? 10) * 60000;
        this.windowMs = (opts.windowMin ?? 5) * 60000;
        this.efficiencyMinHz = opts.efficiencyMinHz ?? 45;
        /** @type {Record<number, number>} scaled register values */
        this.val = {};
        /** @type {Record<number, number>} raw register values */
        this.raw = {};
        /** @type {number | null} start of the current steady run */
        this.since = null;
        /** @type {{t: number, v: number[]}[]} averaged samples */
        this.samples = [];
    }

    /**
     * New register value.
     *
     * @param {number} addr - register
     * @param {number} value - scaled value
     * @param {number} raw - raw value
     */
    onRegister(addr, value, raw) {
        this.val[addr] = value;
        this.raw[addr] = raw;
    }

    /**
     * @param {[number, number]} rb - register and bit
     * @returns {boolean} bit set
     */
    _bit([reg, bit]) {
        return ((this.raw[reg] ?? 0) >> bit) % 2 === 1;
    }

    /**
     * Evaluate after each poll cycle.
     *
     * @param {number} [now] - time in ms
     * @returns {import('./refrigerant').Cycle | null} estimated cycle, null if not steady
     */
    update(now = Date.now()) {
        const s = this.s;
        const running = (this.val[s.frequency] ?? 0) > 0 && !this._bit(s.defrost);
        if (!running) {
            this.since = null;
            this.samples = [];
            this.put('Kaeltekreis.Gueltig', false, 'Refrigerant cycle values valid (compressor running steadily)');
            return null;
        }
        this.since ??= now;
        const keys = [s.pHigh, s.pLow, s.tDischarge, s.tSuction, s.tLiquid, s.tFlow, s.tOutdoor, s.frequency];
        const v = keys.map(k => this.val[k]);
        if (v.every(Number.isFinite)) {
            this.samples.push({ t: now, v });
        }
        this.samples = this.samples.filter(x => now - x.t <= this.windowMs);
        if (now - this.since < this.steadyMs || !this.samples.length) {
            this.put('Kaeltekreis.Gueltig', false, 'Refrigerant cycle values valid (compressor running steadily)');
            return null;
        }
        const m = keys.map((_, i) => this.samples.reduce((a, x) => a + x.v[i], 0) / this.samples.length);
        const [pH, pL, tDis, tSuc, tLiq, tFlow, tOut, hz] = m;
        const base = { pHigh: pH * s.pressureFactor, pLow: pL * s.pressureFactor, tSuction: tSuc, tLiquid: tLiq };
        const est = cycle(this.r, { ...base, isentropicEfficiency: ASSUMED_EFFICIENCY });
        if (!est) {
            this.put('Kaeltekreis.Gueltig', false, 'Refrigerant cycle values valid (compressor running steadily)');
            return null;
        }
        const r1 = (/** @type {number} */ x) => Math.round(x * 10) / 10;
        const K = 'K';
        this.put('Kaeltekreis.T_Verfluessigung', r1(est.tCond), 'Condensing temperature', '°C', 'value.temperature');
        this.put('Kaeltekreis.T_Verdampfung', r1(est.tEvap), 'Evaporating temperature', '°C', 'value.temperature');
        this.put('Kaeltekreis.Ueberhitzung', r1(est.superheat), 'Superheat at the compressor inlet', K);
        this.put('Kaeltekreis.Unterkuehlung', r1(est.subcooling), 'Subcooling after the condenser', K);
        this.put('Kaeltekreis.Heissgas_Ueberhitzung', r1(tDis - est.tCond), 'Discharge superheat (Tp - condensing)', K);
        this.put(
            'Kaeltekreis.Abstand_Verfluessiger',
            r1(est.tCond - tFlow),
            'Condenser approach (condensing - flow)',
            K,
        );
        this.put(
            'Kaeltekreis.Abstand_Verdampfer',
            r1(tOut - est.tEvap),
            'Evaporator approach (outdoor - evaporating)',
            K,
        );
        this.put(
            'Kaeltekreis.COP_geschaetzt',
            Math.round(est.cop * 100) / 100,
            'Cycle COP, estimated with an isentropic efficiency of 0.75',
        );
        this.put('Kaeltekreis.h1', r1(est.h1), 'Enthalpy compressor inlet (1)', 'kJ/kg');
        this.put('Kaeltekreis.h2', r1(est.h2), 'Enthalpy compressor outlet (2, estimated)', 'kJ/kg');
        this.put('Kaeltekreis.h3', r1(est.h3), 'Enthalpy after the condenser (3)', 'kJ/kg');
        this.put('Kaeltekreis.h4', r1(est.h4), 'Enthalpy after the expansion valve (4)', 'kJ/kg');
        // efficiency from Tp only at high load, where the pipe sensor is close to the gas temperature
        if (hz >= this.efficiencyMinHz) {
            const meas = cycle(this.r, { ...base, tDischarge: tDis });
            if (meas && meas.isentropicEfficiency >= 0.4 && meas.isentropicEfficiency <= 0.95) {
                this.put(
                    'Kaeltekreis.Guetegrad_Tp',
                    Math.round(meas.isentropicEfficiency * 100) / 100,
                    'Compressor isentropic efficiency from Tp (high load only)',
                );
            }
        }
        this.put('Kaeltekreis.Gueltig', true, 'Refrigerant cycle values valid (compressor running steadily)');
        return est;
    }
}

module.exports = { RefrigerantMonitor, ASSUMED_EFFICIENCY };
