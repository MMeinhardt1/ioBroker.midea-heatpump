'use strict';

/**
 * Calculated values of the heat pump (port of the Node-RED flow "WP dekodieren + Tageswerte").
 *
 *  - electricity per operating mode from the calibrated electricity meter (foreign state), standby as remainder
 *  - heat per operating mode from the heat meter (foreign state), split by power or running time
 *  - daily values of the internal device counters (estimates of the heat pump, kept separately under "Tageswerte.WP intern")
 *  - compressor starts and running time per day and operating mode
 *  - backup heater: power, estimated electricity and running time per day
 *  - disinfection detection, flow setpoint (heating curve or fixed value), temperature difference
 *
 * The class does not know ioBroker: values go through put(), events through event(). This keeps it testable.
 * State IDs and the values of Status.Betrieb_Text stay German for compatibility; names are English
 * and translated by the adapter.
 */

const T = 'value.temperature';
const BIN = ['Heizen', 'Warmwasser']; // counted operating modes, the rest is standby
/** English names of the operating modes (the German words are part of the state IDs) */
const MODE_EN = /** @type {Record<string, string>} */ ({ Gesamt: 'Total', Heizen: 'Heating', Warmwasser: 'Hot water' });
const SV_MODES = ['Heizen', 'Warmwasser', 'Standby'];
const VMODI = ['Gesamt', 'Heizen', 'Warmwasser'];
const IP = 'Tageswerte.WP intern.';
const GROUPS = [
    { id: 'Gesamt', label: 'HP internal: ', path: IP, sp: '', sReg: 143, wReg: 145 },
    { id: 'Heizen', label: 'HP internal heating: ', path: `${IP}Heizen.`, sp: 'Heizen_', sReg: 162, wReg: 158 },
    {
        id: 'Warmwasser',
        label: 'HP internal hot water: ',
        path: `${IP}Warmwasser.`,
        sp: 'Warmwasser_',
        sReg: 176,
        wReg: 172,
    },
];

const r2 = x => Math.round(x * 100) / 100;
const r3 = x => Math.round(x * 1000) / 1000;
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const lt = d => `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/**
 * @typedef {object} StatOptions
 * @property {number} minKwhCop - below this daily consumption the COP is reported as 0
 * @property {boolean} heatMeter - heat meter available
 * @property {number} powerMaxAgeMs - how long a power value of the heat meter counts as current
 * @property {number} minPowerCoverage - share of the running time with a power value from which heat is split by power
 * @property {number} startAssignMs - time in which a compressor start is assigned to an operating mode
 * @property {number} diMargin - K above the hot water setpoint from which a charge counts as disinfection
 * @property {number} diDefaultTarget - disinfection target temperature if reg. 220 is missing
 * @property {number} diDefaultDhwSet - hot water setpoint if reg. 4 is missing
 * @property {number|null} diWeekday - planned weekday (0 = Sunday) or null
 * @property {string} diTime - planned time "HH:MM" or ''
 * @property {number} diWindowMin - a charge up to this many minutes after the planned time = disinfection
 */

/** @type {StatOptions} */
const DEFAULTS = {
    minKwhCop: 0.2,
    heatMeter: false,
    powerMaxAgeMs: 3 * 60000,
    minPowerCoverage: 0.8,
    startAssignMs: 120000,
    diMargin: 2,
    diDefaultTarget: 65,
    diDefaultDhwSet: 55,
    diWeekday: null,
    diTime: '',
    diWindowMin: 30,
};

/**
 * Calculated values (daily values, compressor, backup heater, disinfection, flow setpoint).
 */
class Statistics {
    /**
     * @param {Partial<StatOptions>} options - options
     * @param {(rel: string, val: ioBroker.StateValue, name: string, unit?: string, role?: string) => void} put - output of a value
     * @param {(type: string, data: object) => void} [event] - event (for the debug log)
     */
    constructor(options, put, event) {
        this.o = { ...DEFAULTS, ...options };
        this.put = put;
        this.event = event || (() => undefined);
        this.ready = false;
        /** last read (scaled) register values */
        this.raw = {};
        const c = {};
        c.sv = { Heizen: 0, Warmwasser: 0, Standby: 0 };
        c.hv = { Heizen: 0, Warmwasser: 0 };
        c.pend = {};
        c.pint = { Heizen: 0, Warmwasser: 0 };
        c.tint = { Heizen: 0, Warmwasser: 0 };
        c.pcov = 0;
        c.vs = { Gesamt: 0, Heizen: 0, Warmwasser: 0 };
        c.vl = { Gesamt: 0, Heizen: 0, Warmwasser: 0 };
        c.hs = { kwh: 0, h: 0 };
        c.di = {};
        c.grp = {};
        GROUPS.forEach(g => {
            c.grp[g.id] = { c: {}, pend: {}, start: {}, heute: {}, datum: null };
        });
        this.c = c;
    }

    /** Call after the first complete poll cycle: from now on values are calculated and booked. */
    setReady() {
        this.ready = true;
    }

    // ------------------------------------------------------------------ restore

    /**
     * Take over the stored daily values after a restart.
     *
     * @param {Record<string, ioBroker.StateValue>} st - own states (relative ID -> value)
     */
    restore(st) {
        const c = this.c;
        const num = id => (typeof st[id] === 'number' && isFinite(st[id]) ? st[id] : null);
        const str = id => (st[id] != null && st[id] !== '' ? String(st[id]) : null);
        GROUPS.forEach(g => {
            const gr = c.grp[g.id];
            const ss = num(`${IP}Intern.${g.sp}Strom_Start`);
            const ws = num(`${IP}Intern.${g.sp}Waerme_Start`);
            if (ss != null) {
                gr.start.strom = ss;
            }
            if (ws != null) {
                gr.start.waerme = ws;
            }
            const sh = num(`${g.path}Strom_heute`);
            const wh = num(`${g.path}Waerme_heute`);
            if (sh != null) {
                gr.heute.strom = sh;
            }
            if (wh != null) {
                gr.heute.waerme = wh;
            }
            gr.datum = str(`${IP}Intern.${g.sp}Datum`);
        });
        VMODI.forEach(m => {
            const p = m === 'Gesamt' ? 'Verdichter.' : `Verdichter.${m}.`;
            const s = num(`${p}Starts_heute`);
            const l = num(`${p}Laufzeit_h_heute`);
            if (s != null) {
                c.vs[m] = s;
            }
            if (l != null) {
                c.vl[m] = l;
            }
        });
        c.vDatum = str('Verdichter.Intern.Datum');
        const hk = num('Heizstab.Strom_heute');
        const hh = num('Heizstab.Laufzeit_h_heute');
        if (hk != null) {
            c.hs.kwh = hk;
        }
        if (hh != null) {
            c.hs.h = hh;
        }
        c.hsDatum = str('Heizstab.Intern.Datum');
        c.svDatum = str('Stromverbrauch.Intern.Datum');
        const ms = num('Stromverbrauch.Intern.Zaehler_Start');
        if (ms != null) {
            c.mStart = ms;
        }
        SV_MODES.forEach(m => {
            const v = num(`Stromverbrauch.${m}_heute`);
            if (v != null) {
                c.sv[m] = v;
            }
        });
        BIN.forEach(m => {
            const v = num(`Tageswerte.${m}.Waerme_heute`);
            if (v != null) {
                c.hv[m] = v;
            }
        });
        const d = str('Desinfektion.Letzte');
        if (d) {
            this.event('restore', { desinfektion_letzte: d });
        }
    }

    // ------------------------------------------------------------------ inputs

    /**
     * Process a register value.
     *
     * @param {number} addr - address
     * @param {number} v - scaled value
     * @param {number} raw - raw value
     */
    onRegister(addr, v, raw) {
        const c = this.c;
        const now = Date.now();
        this._accumulate(now);
        this.raw[addr] = v;
        const g = GROUPS.find(x => x.sReg === addr || x.wReg === addr);
        if (g) {
            this._setCounter(c.grp[g.id], g.sReg === addr ? 'strom' : 'waerme', v);
        }
        if (addr === 110) {
            c.tVl = v;
        }
        if (addr === 104) {
            c.tRl = v;
        }
        if ((addr === 110 || addr === 104) && c.tVl != null && c.tRl != null) {
            this.put(
                'Temperaturen.Spreizung',
                Math.round((c.tVl - c.tRl) * 10) / 10,
                'Temperature difference flow - return',
                'K',
                T,
            );
        }
        if (addr === 100) {
            const an = v > 0;
            if (an && c.vOn === false && this.ready) {
                c.vs.Gesamt += 1;
                c.vStartPend = now;
                this._accumulate(now);
            }
            c.vOn = an;
            this.put('Verdichter.laeuft', an, 'Compressor running (frequency > 0)', '', 'indicator.working');
        }
        if (addr === 198) {
            const w = raw;
            const ww = (w >> 5) & 1;
            const hz = (w >> 4) & 1;
            const ku = (w >> 3) & 1;
            this.put(
                'Status.Betrieb_Text',
                ww ? 'Warmwasser' : hz ? 'Heizen' : ku ? 'Kühlen' : 'Standby',
                'Current operation',
                '',
                'text',
            );
            this.put('Tageswerte.Heizen.Heizen', hz === 1, 'Heating active', '', 'indicator.working');
            this.put('Tageswerte.Warmwasser.Warmwasser', ww === 1, 'Hot water active', '', 'indicator.working');
            const newMode = ww ? 'Warmwasser' : hz ? 'Heizen' : 'Standby'; // cooling counts as standby
            if (c.mode !== newMode) {
                if (this.ready) {
                    this._flushAll();
                }
                this.event('betriebsart', {
                    von: c.mode || null,
                    nach: newMode,
                    strom: c.m ?? null,
                    waerme: c.h ?? null,
                });
                c.mode = newMode;
                if (BIN.includes(newMode)) {
                    c.lastActive = newMode;
                }
            }
        }
        if (addr === 129) {
            this.put(
                'Status.Heizstab_laeuft',
                (raw & 3) !== 0,
                'Backup heater (IBH1/IBH2) running',
                '',
                'indicator.working',
            );
        }
        if (addr === 129 || addr === 250 || addr === 251) {
            const w = Math.round(this.raw[129] || 0);
            const p1 = this.raw[250] || 0;
            const p2 = this.raw[251] || 0;
            c.hsW = (w & 1 ? p1 : 0) + (w & 2 ? p2 : 0);
            this.put(
                'Heizstab.Leistung_aktuell',
                Math.round(c.hsW),
                'Backup heater: current power (configured power of the active stages)',
                'W',
                'value.power',
            );
        }
        if (addr === 198 || addr === 115 || addr === 4) {
            this._diCheck(now);
        }
    }

    /**
     * Reading of the electricity meter (kWh).
     *
     * @param {number} kwh - meter reading
     */
    onMeter(kwh) {
        this._accumulate(Date.now());
        this._acceptMeter('m', kwh);
    }

    /**
     * Reading of the heat meter (kWh).
     *
     * @param {number} kwh - meter reading
     */
    onHeatMeter(kwh) {
        this._accumulate(Date.now());
        this._acceptMeter('h', kwh);
    }

    /**
     * Power of the heat meter (kW).
     *
     * @param {number} kw - power
     */
    onHeatPower(kw) {
        this._accumulate(Date.now());
        this.c.pP = kw;
        this.c.pTs = Date.now();
    }

    /** @returns {string|undefined} current operating mode (Heizen/Warmwasser/Standby) */
    get mode() {
        return this.c.mode;
    }

    // ------------------------------------------------------------------ calculation

    /**
     * Calculate daily values, compressor, backup heater and flow setpoint (after each cycle and every 30 s).
     *
     * @param {number} [nowMs] - point in time (for tests)
     */
    update(nowMs) {
        const now = nowMs ?? Date.now();
        this._accumulate(now);
        if (this.ready) {
            this._internalCounters(now);
            this._meterDayValues(now);
            this._compressor(now);
            this._heater(now);
        }
        this._flowSetpoint();
    }

    /**
     * COP from heat and electricity (0 below the minimum consumption).
     *
     * @param {number} w - heat (kWh)
     * @param {number} s - electricity (kWh)
     * @returns {number} COP
     */
    _cop(w, s) {
        return s >= this.o.minKwhCop ? r2(w / s) : 0;
    }

    /**
     * Internal device counter: a smaller value only when it arrives twice in a row.
     *
     * @param {object} gr - counter group
     * @param {string} field - strom (electricity) | waerme (heat)
     * @param {number} val - meter reading
     */
    _setCounter(gr, field, val) {
        const prev = gr.c[field];
        if (prev == null || val >= prev) {
            gr.c[field] = val;
            delete gr.pend[field];
            return;
        }
        if (gr.pend[field] === val) {
            gr.c[field] = val;
            delete gr.pend[field];
        } else {
            gr.pend[field] = val;
        }
    }

    // a smaller counter value is only accepted when it arrives twice in a row (protection against read errors)
    /**
     * Calibrated meter: a smaller value only when it arrives twice in a row (protection against read errors).
     *
     * @param {string} k - 'm' = electricity, 'h' = heat
     * @param {number} val - meter reading
     */
    _acceptMeter(k, val) {
        const c = this.c;
        const prev = c[k];
        if (prev == null || val >= prev) {
            c[k] = val;
            delete c.pend[k];
            return;
        }
        if (c.pend[k] === val) {
            c[k] = val;
            delete c.pend[k];
        } else {
            c.pend[k] = val;
            this.event('zaehler_ausreisser', { zaehler: k, bisher: prev, neu: val });
        }
    }

    /**
     * Assign the increase since the last boundary to the current operating mode.
     *
     * @param {string} vk - key of the meter reading
     * @param {string} lk - key of the last reading
     * @param {Record<string, number>} bins - sums per operating mode
     */
    _flushBins(vk, lk, bins) {
        const c = this.c;
        if (c[vk] == null) {
            return;
        }
        if (c[lk] == null || c[vk] < c[lk]) {
            c[lk] = c[vk];
            return;
        }
        const d = c[vk] - c[lk];
        if (d > 0) {
            if (BIN.includes(c.mode)) {
                bins[c.mode] = (bins[c.mode] || 0) + d;
            }
            c[lk] = c[vk];
        }
    }

    /**
     * Assign running times and power up to now to the current operating mode.
     *
     * @param {number} now - point in time (ms)
     */
    _accumulate(now) {
        const c = this.c;
        if (c.vT != null && c.vOn) {
            const dtv = Math.max(0, now - c.vT) / 3600000;
            if (dtv < 1) {
                c.vl.Gesamt += dtv;
                if (BIN.includes(c.mode)) {
                    c.vl[c.mode] += dtv;
                }
            }
        }
        c.vT = now;
        if (c.hsT != null && c.hsW > 0) {
            const dth = Math.max(0, now - c.hsT) / 3600000;
            if (dth < 1) {
                c.hs.kwh += (c.hsW / 1000) * dth;
                c.hs.h += dth;
            }
        }
        c.hsT = now;
        if (c.vStartPend) {
            if (BIN.includes(c.mode)) {
                c.vs[c.mode] += 1;
                c.vStartPend = 0;
            } else if (now - c.vStartPend > this.o.startAssignMs) {
                c.vStartPend = 0;
            }
        }
        if (c.pT != null && BIN.includes(c.mode)) {
            const dt = Math.max(0, now - c.pT) / 3600000;
            if (dt < 1) {
                c.tint[c.mode] += dt;
                if (c.pP != null && c.pTs != null && now - c.pTs <= this.o.powerMaxAgeMs) {
                    c.pint[c.mode] += c.pP * dt;
                    c.pcov += dt;
                }
            }
        }
        c.pT = now;
    }

    /**
     * Reset the summed power/running time for the heat split.
     */
    _resetHeatAcc() {
        this.c.pint = { Heizen: 0, Warmwasser: 0 };
        this.c.tint = { Heizen: 0, Warmwasser: 0 };
        this.c.pcov = 0;
    }

    /**
     * Split the increase of the heat meter between heating and hot water.
     */
    _bookHeat() {
        const c = this.c;
        if (c.h == null) {
            return;
        }
        if (c.hLast == null || c.h < c.hLast) {
            c.hLast = c.h;
            this._resetHeatAcc();
            return;
        }
        const d = c.h - c.hLast;
        if (d <= 0) {
            return;
        }
        const ps = c.pint.Heizen + c.pint.Warmwasser;
        const ts = c.tint.Heizen + c.tint.Warmwasser;
        let anteilH;
        let basis;
        const abdeckung = ts > 0 ? c.pcov / ts : 0;
        if (ps > 0 && abdeckung >= this.o.minPowerCoverage) {
            anteilH = c.pint.Heizen / ps;
            basis = 'leistung';
        } else if (ts > 0) {
            anteilH = c.tint.Heizen / ts;
            basis = 'laufzeit';
        } else if (BIN.includes(c.mode)) {
            anteilH = c.mode === 'Heizen' ? 1 : 0;
            basis = 'betriebsart';
        } else if (c.lastActive) {
            anteilH = c.lastActive === 'Heizen' ? 1 : 0;
            basis = 'letzte_betriebsart';
        } else {
            anteilH = null;
            basis = 'nicht_zuordenbar';
        }
        if (anteilH !== null) {
            c.hv.Heizen = (c.hv.Heizen || 0) + d * anteilH;
            c.hv.Warmwasser = (c.hv.Warmwasser || 0) + d * (1 - anteilH);
        }
        this.event('waerme_verteilung', {
            kwh: d,
            basis,
            anteil_heizen: anteilH === null ? null : r3(anteilH),
            abdeckung: r3(abdeckung),
        });
        c.hLast = c.h;
        this._resetHeatAcc();
    }

    /**
     * Assign electricity and heat up to now.
     */
    _flushAll() {
        this._flushBins('m', 'svLast', this.c.sv);
        if (this.o.heatMeter) {
            this._bookHeat();
        }
    }

    /**
     * Daily electricity values; total from the meter difference, standby as remainder.
     *
     * @returns {{H: number, W: number, G: number, S: number}} Tageswerte
     */
    _dayValues() {
        const c = this.c;
        const H = c.sv.Heizen || 0;
        const W = c.sv.Warmwasser || 0;
        const G = Math.max(0, c.m - c.mStart);
        return { H, W, G, S: Math.max(0, G - H - W) };
    }

    /**
     * Is the point in time inside the planned disinfection window?
     *
     * @param {number} t - point in time (ms)
     * @returns {boolean} true inside the window
     */
    _diPlanned(t) {
        const o = this.o;
        if (
            o.diWeekday === null ||
            o.diWeekday === undefined ||
            o.diWeekday < 0 ||
            !/^\d{1,2}:\d{2}$/.test(o.diTime || '')
        ) {
            return false;
        }
        const d = new Date(t);
        const [hh, mm] = o.diTime.split(':').map(Number);
        const plan = new Date(d);
        plan.setHours(hh, mm, 0, 0);
        if (d.getDay() !== o.diWeekday) {
            return false;
        }
        const diff = (t - plan.getTime()) / 60000;
        return diff >= -5 && diff <= o.diWindowMin;
    }

    /**
     * Detect a disinfection and write the result of the last disinfection.
     *
     * @param {number} now - point in time (ms)
     */
    _diCheck(now) {
        const c = this.c;
        const di = c.di;
        const ww = c.mode === 'Warmwasser';
        const t5 = this.raw[115];
        const soll = this.raw[4] != null ? this.raw[4] : this.o.diDefaultDhwSet;
        if (ww && !di.wwStart) {
            di.wwStart = now;
            di.t5Start = t5;
            di.t5Max = t5;
            di.aktiv = this._diPlanned(now);
            di.grund = di.aktiv ? 'zeitplan' : null;
        }
        if (ww && di.wwStart) {
            if (t5 != null) {
                di.t5Max = Math.max(di.t5Max == null ? t5 : di.t5Max, t5);
            }
            if (!di.aktiv && t5 != null && t5 >= soll + this.o.diMargin) {
                di.aktiv = true;
                di.grund = 'temperatur';
            }
        }
        if (!ww && di.wwStart) {
            if (di.aktiv) {
                const dauer = Math.round((now - di.wwStart) / 60000);
                this.put(
                    'Desinfektion.Letzte',
                    lt(new Date(di.wwStart)),
                    'Disinfection: start of the last detected disinfection',
                    '',
                    'text',
                );
                this.put(
                    'Desinfektion.Letzte_Dauer_min',
                    dauer,
                    'Disinfection: duration of the last charge',
                    'min',
                    'value',
                );
                this.put('Desinfektion.Letzte_T5_max', di.t5Max, 'Disinfection: highest tank temperature', '°C', T);
                const ziel = this.raw[220] != null ? Math.round(this.raw[220]) : this.o.diDefaultTarget;
                this.put(
                    'Desinfektion.Letzte_Ziel_erreicht',
                    di.t5Max != null && di.t5Max >= ziel,
                    'Disinfection: target temperature (reg. 220) reached',
                    '',
                    'indicator',
                );
                this.event('desinfektion', {
                    beginn: lt(new Date(di.wwStart)),
                    dauer_min: dauer,
                    t5_start: di.t5Start,
                    t5_max: di.t5Max,
                    grund: di.grund,
                });
            }
            c.di = {};
        }
        this.put(
            'Status.Desinfektion_laeuft',
            !!c.di.aktiv,
            'Disinfection running (detected from a hot water charge above the setpoint or by schedule)',
            '',
            'indicator.working',
        );
    }

    // flow setpoint zone 1: with an active heating curve (reg. 5 bit 12) reg. 136 applies, otherwise reg. 11
    /**
     * Flow setpoint zone 1 from the heating curve or a fixed value.
     */
    _flowSetpoint() {
        const r5 = this.raw[5];
        const r136 = this.raw[136];
        const kurve = r5 != null ? ((Math.round(r5) >> 12) & 1) === 1 : r136 != null && Math.round(r136) !== 255;
        const v = this.raw[kurve ? 136 : 11];
        if (v == null || Math.round(v) === 255) {
            return;
        }
        this.put(
            'Temperaturen.Vorlauf_Soll',
            Math.round(v),
            'Flow setpoint zone 1 (with heating curve reg. 136, without heating curve reg. 11)',
            '°C',
            T,
        );
        this.put(
            'Temperaturen.Vorlauf_Soll_Quelle',
            kurve ? 'heating curve (reg. 136)' : 'fixed setpoint (reg. 11)',
            'Source of the flow setpoint',
            '',
            'text',
        );
    }

    /**
     * Daily values of the internal device counters.
     *
     * @param {number} now - point in time (ms)
     */
    _internalCounters(now) {
        const today = ymd(new Date(now));
        GROUPS.forEach(g => {
            const gr = this.c.grp[g.id];
            const c = gr.c;
            if (c.strom == null || c.waerme == null) {
                return;
            }
            const newDay = gr.datum !== today;
            const missing = gr.start.strom == null || gr.start.waerme == null;
            const reset = !missing && (c.strom < gr.start.strom || c.waerme < gr.start.waerme);
            if (newDay || missing || reset) {
                if (newDay && gr.datum && gr.heute.strom != null && gr.heute.waerme != null) {
                    this.put(
                        `${g.path}Strom_gestern`,
                        r2(gr.heute.strom),
                        `${g.label}electricity consumption yesterday`,
                        'kWh',
                        'value.energy',
                    );
                    this.put(
                        `${g.path}Waerme_gestern`,
                        r2(gr.heute.waerme),
                        `${g.label}heat generation yesterday`,
                        'kWh',
                        'value.energy',
                    );
                    this.put(
                        `${g.path}COP_gestern`,
                        this._cop(gr.heute.waerme, gr.heute.strom),
                        `${g.label}COP yesterday`,
                        '',
                        'value',
                    );
                }
                gr.start = { strom: c.strom, waerme: c.waerme };
                gr.datum = today;
                this.put(
                    `${IP}Intern.${g.sp}Strom_Start`,
                    c.strom,
                    `${g.label}electricity meter reading at 00:00`,
                    'kWh',
                    'value.energy',
                );
                this.put(
                    `${IP}Intern.${g.sp}Waerme_Start`,
                    c.waerme,
                    `${g.label}heat meter reading at 00:00`,
                    'kWh',
                    'value.energy',
                );
                this.put(`${IP}Intern.${g.sp}Datum`, today, `${g.label}date of the start values`, '', 'text');
            }
            const s = r2(c.strom - gr.start.strom);
            const w = r2(c.waerme - gr.start.waerme);
            gr.heute = { strom: s, waerme: w };
            this.put(`${g.path}Strom_heute`, s, `${g.label}electricity consumption today`, 'kWh', 'value.energy');
            this.put(`${g.path}Waerme_heute`, w, `${g.label}heat generation today`, 'kWh', 'value.energy');
            this.put(`${g.path}COP_heute`, this._cop(w, s), `${g.label}COP today`, '', 'value');
        });
    }

    /**
     * Calibrated daily values from the electricity meter and the heat meter.
     *
     * @param {number} now - point in time (ms)
     */
    _meterDayValues(now) {
        const c = this.c;
        if (c.m == null) {
            return;
        }
        const heat = this.o.heatMeter && c.h != null;
        const today = ymd(new Date(now));
        if (c.mStart == null) {
            c.mStart = c.m - ((c.sv.Heizen || 0) + (c.sv.Warmwasser || 0) + (c.sv.Standby || 0));
            this.put(
                'Stromverbrauch.Intern.Zaehler_Start',
                r3(c.mStart),
                'Electricity meter reading at 00:00',
                'kWh',
                'value.energy',
            );
        }
        if (c.svDatum !== today) {
            this._flushAll();
            if (c.svDatum) {
                const d = this._dayValues();
                this.put(
                    'Stromverbrauch.Heizen_gestern',
                    r3(d.H),
                    'Electricity consumption heating yesterday',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Stromverbrauch.Warmwasser_gestern',
                    r3(d.W),
                    'Electricity consumption hot water yesterday',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Stromverbrauch.Standby_gestern',
                    r3(d.S),
                    'Electricity consumption standby yesterday',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Stromverbrauch.Gesamt_gestern',
                    r3(d.G),
                    'Electricity consumption total yesterday',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Tageswerte.Heizen.Strom_gestern',
                    r2(d.H),
                    'Heating: electricity consumption yesterday',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Tageswerte.Warmwasser.Strom_gestern',
                    r2(d.W),
                    'Hot water: electricity consumption yesterday',
                    'kWh',
                    'value.energy',
                );
                if (heat) {
                    this.put(
                        'Tageswerte.Heizen.Waerme_gestern',
                        r2(c.hv.Heizen),
                        'Heating: heat generation yesterday',
                        'kWh',
                        'value.energy',
                    );
                    this.put(
                        'Tageswerte.Warmwasser.Waerme_gestern',
                        r2(c.hv.Warmwasser),
                        'Hot water: heat generation yesterday',
                        'kWh',
                        'value.energy',
                    );
                    this.put(
                        'Tageswerte.Heizen.COP_gestern',
                        this._cop(c.hv.Heizen, d.H),
                        'Heating: COP yesterday',
                        '',
                        'value',
                    );
                    this.put(
                        'Tageswerte.Warmwasser.COP_gestern',
                        this._cop(c.hv.Warmwasser, d.W),
                        'Hot water: COP yesterday',
                        '',
                        'value',
                    );
                }
            }
            c.sv = { Heizen: 0, Warmwasser: 0, Standby: 0 };
            c.hv = { Heizen: 0, Warmwasser: 0 };
            c.mStart = c.m;
            c.svDatum = today;
            this.put('Stromverbrauch.Intern.Datum', today, 'Date of the values for today', '', 'text');
            this.put(
                'Stromverbrauch.Intern.Zaehler_Start',
                r3(c.mStart),
                'Electricity meter reading at 00:00',
                'kWh',
                'value.energy',
            );
        }
        this._flushAll();
        const d = this._dayValues();
        this.put(
            'Stromverbrauch.Heizen_heute',
            r3(d.H),
            'Electricity consumption heating today',
            'kWh',
            'value.energy',
        );
        this.put(
            'Stromverbrauch.Warmwasser_heute',
            r3(d.W),
            'Electricity consumption hot water today',
            'kWh',
            'value.energy',
        );
        this.put(
            'Stromverbrauch.Standby_heute',
            r3(d.S),
            'Electricity consumption standby today',
            'kWh',
            'value.energy',
        );
        this.put('Stromverbrauch.Gesamt_heute', r3(d.G), 'Electricity consumption total today', 'kWh', 'value.energy');
        this.put(
            'Tageswerte.Heizen.Strom_heute',
            r2(d.H),
            'Heating: electricity consumption today',
            'kWh',
            'value.energy',
        );
        this.put(
            'Tageswerte.Warmwasser.Strom_heute',
            r2(d.W),
            'Hot water: electricity consumption today',
            'kWh',
            'value.energy',
        );
        if (heat) {
            this.put(
                'Tageswerte.Heizen.Waerme_heute',
                r2(c.hv.Heizen),
                'Heating: heat generation today',
                'kWh',
                'value.energy',
            );
            this.put(
                'Tageswerte.Warmwasser.Waerme_heute',
                r2(c.hv.Warmwasser),
                'Hot water: heat generation today',
                'kWh',
                'value.energy',
            );
            this.put('Tageswerte.Heizen.COP_heute', this._cop(c.hv.Heizen, d.H), 'Heating: COP today', '', 'value');
            this.put(
                'Tageswerte.Warmwasser.COP_heute',
                this._cop(c.hv.Warmwasser, d.W),
                'Hot water: COP today',
                '',
                'value',
            );
        }
    }

    /**
     * Compressor starts and running time per day.
     *
     * @param {number} now - point in time (ms)
     */
    _compressor(now) {
        const c = this.c;
        const today = ymd(new Date(now));
        const pfad = m => `Verdichter.${m === 'Gesamt' ? '' : `${m}.`}`;
        const txt = m => (m === 'Gesamt' ? 'Compressor' : `${MODE_EN[m]}: compressor`);
        const jeStart = m => (c.vs[m] > 0 ? Math.round(((c.vl[m] * 60) / c.vs[m]) * 10) / 10 : 0);
        if (c.vDatum !== today) {
            if (c.vDatum) {
                VMODI.forEach(m => {
                    this.put(`${pfad(m)}Starts_gestern`, c.vs[m], `${txt(m)} starts yesterday`, '', 'value');
                    this.put(
                        `${pfad(m)}Laufzeit_h_gestern`,
                        r2(c.vl[m]),
                        `${txt(m)} running time yesterday`,
                        'h',
                        'value',
                    );
                    if (c.vs[m] > 0) {
                        this.put(
                            `${pfad(m)}Laufzeit_je_Start_min_gestern`,
                            jeStart(m),
                            `${txt(m)} average running time per start yesterday`,
                            'min',
                            'value',
                        );
                    }
                });
                this.event('verdichter_tag', { datum: c.vDatum, starts: c.vs, laufzeit_h: c.vl });
            }
            c.vs = { Gesamt: 0, Heizen: 0, Warmwasser: 0 };
            c.vl = { Gesamt: 0, Heizen: 0, Warmwasser: 0 };
            c.vDatum = today;
            this.put('Verdichter.Intern.Datum', today, 'Compressor: date of the values for today', '', 'text');
        }
        VMODI.forEach(m => {
            this.put(`${pfad(m)}Starts_heute`, c.vs[m], `${txt(m)} starts today`, '', 'value');
            this.put(`${pfad(m)}Laufzeit_h_heute`, r2(c.vl[m]), `${txt(m)} running time today`, 'h', 'value');
            this.put(
                `${pfad(m)}Laufzeit_je_Start_min_heute`,
                jeStart(m),
                `${txt(m)} average running time per start today`,
                'min',
                'value',
            );
        });
    }

    /**
     * Backup heater: estimated electricity and running time per day.
     *
     * @param {number} now - point in time (ms)
     */
    _heater(now) {
        const c = this.c;
        const today = ymd(new Date(now));
        if (c.hsDatum !== today) {
            if (c.hsDatum) {
                this.put(
                    'Heizstab.Strom_gestern',
                    r2(c.hs.kwh),
                    'Backup heater: electricity consumption yesterday (estimated from the configured power)',
                    'kWh',
                    'value.energy',
                );
                this.put(
                    'Heizstab.Laufzeit_h_gestern',
                    r2(c.hs.h),
                    'Backup heater: running time yesterday',
                    'h',
                    'value',
                );
                this.event('heizstab_tag', { datum: c.hsDatum, kwh: r3(c.hs.kwh), h: r3(c.hs.h) });
            }
            c.hs = { kwh: 0, h: 0 };
            c.hsDatum = today;
            this.put('Heizstab.Intern.Datum', today, 'Backup heater: date of the values for today', '', 'text');
        }
        this.put(
            'Heizstab.Strom_heute',
            r2(c.hs.kwh),
            'Backup heater: electricity consumption today (estimated from the configured power)',
            'kWh',
            'value.energy',
        );
        this.put('Heizstab.Laufzeit_h_heute', r2(c.hs.h), 'Backup heater: running time today', 'h', 'value');
    }
}

module.exports = { Statistics, GROUPS };
