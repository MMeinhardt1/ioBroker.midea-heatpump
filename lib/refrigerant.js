'use strict';

/**
 * Refrigerant properties and the vapour compression cycle, based on the tables in lib/refrigerants/
 * (generated from CoolProp by tools/generate-refrigerant-tables.py).
 *
 * Units: temperature °C, pressure bar absolute, enthalpy kJ/kg, entropy kJ/(kg K).
 */

/**
 * @typedef {object} Table
 * @property {string} fluid - refrigerant name
 * @property {number} tCrit - critical temperature
 * @property {number} pCrit - critical pressure
 * @property {{t: number[], p: number[], hl: number[], hv: number[], sv: number[]}} sat - saturation table, 1 K steps
 * @property {{p: number[], t: number[], h: (number|null)[][], s: (number|null)[][]}} vapour - superheated vapour table
 */

/** @type {Record<string, () => Table>} */
const LOADERS = {
    R290: () => require('./refrigerants/R290.json'),
    R32: () => require('./refrigerants/R32.json'),
};

/** names of the supported refrigerants */
const REFRIGERANTS = Object.keys(LOADERS);

/**
 * Linear interpolation.
 *
 * @param {number} x0 - first x
 * @param {number} y0 - first y
 * @param {number} x1 - second x
 * @param {number} y1 - second y
 * @param {number} x - x to interpolate at
 * @returns {number} interpolated y
 */
function lerp(x0, y0, x1, y1, x) {
    return x1 === x0 ? y0 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

/** Properties of one refrigerant. */
class Refrigerant {
    /**
     * @param {string} name - refrigerant, one of REFRIGERANTS
     */
    constructor(name) {
        const load = LOADERS[name];
        if (!load) {
            throw new Error(`Unknown refrigerant ${name}`);
        }
        /** @type {Table} */
        this.table = load();
        this.name = name;
        const v = this.table.vapour;
        this._lnP0 = Math.log(v.p[0]);
        this._dLnP = (Math.log(v.p[v.p.length - 1]) - this._lnP0) / (v.p.length - 1);
        this._lnPsat = this.table.sat.p.map(p => Math.log(p));
    }

    /**
     * Position in the saturation table for a temperature.
     *
     * @param {number} t - temperature
     * @returns {[number, number] | null} index and fraction, null outside the table
     */
    _satIndex(t) {
        const ts = this.table.sat.t;
        if (!(t >= ts[0] && t <= ts[ts.length - 1])) {
            return null;
        }
        const i = Math.min(Math.floor(t - ts[0]), ts.length - 2);
        return [i, t - ts[i]];
    }

    /**
     * Saturation pressure.
     *
     * @param {number} t - temperature
     * @returns {number | null} pressure in bar, null outside the table
     */
    pSat(t) {
        const ix = this._satIndex(t);
        if (!ix) {
            return null;
        }
        const [i, f] = ix;
        return Math.exp(this._lnPsat[i] + f * (this._lnPsat[i + 1] - this._lnPsat[i]));
    }

    /**
     * Saturation temperature.
     *
     * @param {number} p - pressure in bar
     * @returns {number | null} temperature, null outside the table
     */
    tSat(p) {
        const lp = this._lnPsat;
        const x = Math.log(p);
        if (!(x >= lp[0] && x <= lp[lp.length - 1])) {
            return null;
        }
        let lo = 0;
        let hi = lp.length - 1;
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (lp[mid] <= x) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        const ts = this.table.sat.t;
        return lerp(lp[lo], ts[lo], lp[hi], ts[hi], x);
    }

    /**
     * Value of a saturation column at a temperature.
     *
     * @param {'hl'|'hv'|'sv'} key - column
     * @param {number} t - temperature
     * @returns {number | null} value, null outside the table
     */
    _sat(key, t) {
        const ix = this._satIndex(t);
        if (!ix) {
            return null;
        }
        const [i, f] = ix;
        const col = this.table.sat[key];
        return col[i] + f * (col[i + 1] - col[i]);
    }

    /**
     * Enthalpy of saturated or subcooled liquid (the influence of the pressure is neglected).
     *
     * @param {number} t - temperature
     * @returns {number | null} enthalpy
     */
    hLiquid(t) {
        return this._sat('hl', t);
    }

    /**
     * Value of the vapour table in one pressure row, starting at the saturated vapour state.
     *
     * @param {'h'|'s'} key - h or s
     * @param {number} row - pressure index
     * @param {number} t - temperature
     * @returns {number | null} value, null below the dew point or outside the table
     */
    _row(key, row, t) {
        const v = this.table.vapour;
        const ts = v.t;
        const vals = v[key][row];
        if (!(t >= ts[0] && t <= ts[ts.length - 1])) {
            return null;
        }
        const j = Math.min(Math.floor((t - ts[0]) / (ts[1] - ts[0])), ts.length - 2);
        const a = vals[j];
        const b = vals[j + 1];
        if (a !== null && b !== null) {
            return lerp(ts[j], a, ts[j + 1], b, t);
        }
        if (b === null) {
            return null;
        }
        // lower grid point lies below the dew point: interpolate from the saturated vapour state
        const p = v.p[row];
        const tDew = p < this.table.pCrit ? this.tSat(p) : null;
        if (tDew === null || t < tDew) {
            return null;
        }
        const satVal = this._sat(key === 'h' ? 'hv' : 'sv', tDew);
        return satVal === null ? null : lerp(tDew, satVal, ts[j + 1], b, t);
    }

    /**
     * Property of superheated vapour.
     *
     * @param {'h'|'s'} key - h or s
     * @param {number} p - pressure in bar
     * @param {number} t - temperature
     * @returns {number | null} value, null if the state is not superheated vapour or outside the table
     */
    _vapour(key, p, t) {
        const v = this.table.vapour;
        const n = v.p.length;
        const x = (Math.log(p) - this._lnP0) / this._dLnP;
        if (!(x >= 0 && x <= n - 1)) {
            return null;
        }
        const i = Math.min(Math.floor(x), n - 2);
        // Interpolate between the two pressure rows at the same superheat, not at the same temperature:
        // close to the dew point this keeps both rows in the vapour region and is far more accurate.
        const pc = this.table.pCrit;
        const tDew = p < pc ? this.tSat(p) : null;
        /**
         * @param {number} row - pressure index
         * @returns {number | null} value of the row
         */
        const at = row => {
            const pr = v.p[row];
            if (tDew === null || pr >= pc) {
                return this._row(key, row, t);
            }
            const tDewRow = this.tSat(pr);
            return tDewRow === null ? null : this._row(key, row, tDewRow + (t - tDew));
        };
        if (tDew !== null && t < tDew) {
            return null;
        }
        let a = at(i);
        let b = at(i + 1);
        if (a === null || b === null) {
            // far from the dew point (e.g. at the upper end of the table) the same temperature works as well
            a = this._row(key, i, t);
            b = this._row(key, i + 1, t);
        }
        if (a === null || b === null) {
            return null;
        }
        return a + (x - i) * (b - a);
    }

    /**
     * Enthalpy of superheated vapour.
     *
     * @param {number} p - pressure in bar
     * @param {number} t - temperature
     * @returns {number | null} enthalpy
     */
    hVapour(p, t) {
        return this._vapour('h', p, t);
    }

    /**
     * Entropy of superheated vapour.
     *
     * @param {number} p - pressure in bar
     * @param {number} t - temperature
     * @returns {number | null} entropy
     */
    sVapour(p, t) {
        return this._vapour('s', p, t);
    }

    /**
     * State at a pressure with a given entropy (isentropic compression end point).
     *
     * @param {number} p - pressure in bar
     * @param {number} s - entropy
     * @returns {{t: number, h: number} | null} temperature and enthalpy, null outside the table
     */
    isentropic(p, s) {
        const tDew = this.tSat(p);
        let lo = tDew === null ? this.table.vapour.t[0] : tDew;
        let hi = this.table.vapour.t[this.table.vapour.t.length - 1];
        const sLo = this.sVapour(p, lo);
        const sHi = this.sVapour(p, hi);
        if (sLo === null || sHi === null || s < sLo || s > sHi) {
            return null;
        }
        for (let k = 0; k < 40; k++) {
            const mid = (lo + hi) / 2;
            const sm = this.sVapour(p, mid);
            if (sm === null || sm < s) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        const t = (lo + hi) / 2;
        const h = this.hVapour(p, t);
        return h === null ? null : { t, h };
    }
}

/**
 * @typedef {object} CycleInput
 * @property {number} pHigh - high pressure in bar absolute
 * @property {number} pLow - low pressure in bar absolute
 * @property {number} [tDischarge] - compressor discharge temperature (Tp), needed without isentropicEfficiency
 * @property {number} [isentropicEfficiency] - calculate the compressor outlet from this efficiency instead of tDischarge
 * @property {number} [tSuction] - compressor suction temperature (Th)
 * @property {number} [tLiquid] - liquid temperature after the condenser
 * @property {number} [assumeSuperheat] - superheat used when tSuction is missing
 * @property {number} [assumeSubcooling] - subcooling used when tLiquid is missing
 */

/**
 * @typedef {object} Cycle
 * @property {number} tCond - condensing temperature
 * @property {number} tEvap - evaporating temperature
 * @property {number} superheat - superheat at the compressor inlet (K)
 * @property {number} subcooling - subcooling after the condenser (K)
 * @property {boolean} superheatMeasured - superheat comes from tSuction
 * @property {boolean} subcoolingMeasured - subcooling comes from tLiquid
 * @property {number} h1 - enthalpy at the compressor inlet
 * @property {number} h2 - enthalpy at the compressor outlet
 * @property {number} h2s - enthalpy after isentropic compression
 * @property {number} h3 - enthalpy after the condenser
 * @property {number} h4 - enthalpy after the expansion valve (= h3)
 * @property {number} heat - heat per kg in the condenser (h2 - h3)
 * @property {number} work - compressor work per kg (h2 - h1)
 * @property {number} cop - cycle COP for heating
 * @property {number} isentropicEfficiency - (h2s - h1) / (h2 - h1)
 */

/**
 * Calculate the heating cycle from the measured pressures and temperatures.
 *
 * @param {Refrigerant} r - refrigerant
 * @param {CycleInput} input - measured values
 * @returns {Cycle | null} cycle, null if the values are implausible or outside the tables
 */
function cycle(r, input) {
    const { pHigh, pLow } = input;
    const eta = input.isentropicEfficiency;
    const fromEta = typeof eta === 'number' && eta > 0 && eta <= 1;
    const tDischarge = Number(input.tDischarge);
    if (![pHigh, pLow].every(Number.isFinite) || pHigh <= pLow || (!fromEta && !Number.isFinite(tDischarge))) {
        return null;
    }
    const tCond = r.tSat(pHigh);
    const tEvap = r.tSat(pLow);
    if (tCond === null || tEvap === null) {
        return null;
    }
    const superheatMeasured = Number.isFinite(input.tSuction);
    const subcoolingMeasured = Number.isFinite(input.tLiquid);
    const superheat = superheatMeasured ? Number(input.tSuction) - tEvap : (input.assumeSuperheat ?? NaN);
    const subcooling = subcoolingMeasured ? tCond - Number(input.tLiquid) : (input.assumeSubcooling ?? NaN);
    if (!Number.isFinite(superheat) || !Number.isFinite(subcooling) || superheat < 0 || subcooling < 0) {
        return null;
    }
    // a measured discharge temperature must be superheated vapour
    if (!fromEta && tDischarge <= tCond) {
        return null;
    }
    const h1 = r.hVapour(pLow, tEvap + superheat);
    const s1 = r.sVapour(pLow, tEvap + superheat);
    const h3 = r.hLiquid(tCond - subcooling);
    const iso = s1 === null ? null : r.isentropic(pHigh, s1);
    if (h1 === null || h3 === null || !iso) {
        return null;
    }
    const h2 = fromEta ? h1 + (iso.h - h1) / Number(eta) : r.hVapour(pHigh, tDischarge);
    if (h2 === null || h2 <= h1) {
        return null;
    }
    const heat = h2 - h3;
    const work = h2 - h1;
    return {
        tCond,
        tEvap,
        superheat,
        subcooling,
        superheatMeasured,
        subcoolingMeasured,
        h1,
        h2,
        h2s: iso.h,
        h3,
        h4: h3,
        heat,
        work,
        cop: heat / work,
        isentropicEfficiency: (iso.h - h1) / work,
    };
}

/** @type {Record<string, Refrigerant>} */
const cache = {};

/**
 * Get a refrigerant (tables are loaded once).
 *
 * @param {string} name - refrigerant, one of REFRIGERANTS
 * @returns {Refrigerant} refrigerant
 */
function getRefrigerant(name) {
    if (!cache[name]) {
        cache[name] = new Refrigerant(name);
    }
    return cache[name];
}

module.exports = { REFRIGERANTS, Refrigerant, getRefrigerant, cycle };
