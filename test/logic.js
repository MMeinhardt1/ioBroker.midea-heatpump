'use strict';

const assert = require('node:assert');
const { buildBlocks, decode, encode } = require('../lib/decoder');
const { Statistics } = require('../lib/statistics');
const { MODELS, getModel, extendModel } = require('../lib/models');
const { lookup, LANGUAGES } = require('../lib/i18n');

describe('Models', () => {
    it('every model has unique register addresses and valid mappings', () => {
        for (const m of MODELS) {
            const addrs = m.registers.map(r => r.addr);
            assert.strictEqual(new Set(addrs).size, addrs.length, `${m.id}: duplicate addresses`);
            for (const a of Object.keys(m.mapping)) {
                assert.ok(addrs.includes(Number(a)), `${m.id}: mapping for unknown register ${a}`);
            }
            const states = [];
            for (const map of Object.values(m.mapping)) {
                if (map.state) {
                    states.push(map.state);
                }
                (map.bits || []).forEach(b => states.push(b[1]));
            }
            assert.strictEqual(new Set(states).size, states.length, `${m.id}: duplicate states`);
        }
    });
    it('extendModel overrides single registers and mappings', () => {
        const base = getModel('midea-mhc-v8wd2rn7');
        const m = extendModel(base, { id: 'x', label: 'X', expect: { 123: 12 }, mapping: { 269: null } });
        assert.strictEqual(m.expect[123], 12);
        assert.strictEqual(m.mapping[269], undefined);
        assert.ok(base.mapping[269]);
    });
});

describe('Read blocks', () => {
    const r = (addr, type = 'U16') => ({ addr, key: `r${addr}`, type, group: 'live', desc: '' });
    it('merges contiguous registers, including 32 bit', () => {
        const b = buildBlocks([r(143, 'U32'), r(145, 'U32'), r(148), r(150)], {
            maxGap: 0,
            maxQty: 60,
            invalid: new Set(),
        });
        assert.deepStrictEqual(
            b.map(x => [x.start, x.qty]),
            [
                [143, 4],
                [148, 1],
                [150, 1],
            ],
        );
    });
    it('bridges gaps only up to maxGap and never across invalid addresses', () => {
        const regs = [r(210), r(212), r(213), r(215), r(216)];
        assert.deepStrictEqual(
            buildBlocks(regs, { maxGap: 2, maxQty: 60, invalid: new Set() }).map(x => [x.start, x.qty]),
            [[210, 7]],
        );
        assert.deepStrictEqual(
            buildBlocks(regs, { maxGap: 2, maxQty: 60, invalid: new Set([214]) }).map(x => [x.start, x.qty]),
            [
                [210, 4],
                [215, 2],
            ],
        );
    });
    it('decodes sign, 32 bit and factor', () => {
        assert.strictEqual(decode(r(107, 'S16'), [65531], 107).value, -5);
        assert.strictEqual(decode({ ...r(143, 'U32'), factor: 0.01 }, [1, 34464], 143).value, 1000);
        assert.strictEqual(encode(r(11, 'S16'), -3), 65533);
    });
});

describe('Statistics', () => {
    function make() {
        const out = {};
        const s = new Statistics({ heatMeter: true }, (rel, val) => {
            out[rel] = val;
        });
        return { s, out };
    }
    it('assigns electricity consumption to the operating mode, standby is the rest', () => {
        const { s, out } = make();
        s.onRegister(198, 0, 0);
        s.onMeter(100);
        s.setReady();
        s.update();
        s.onRegister(198, 16, 16); // heating
        s.onMeter(101.5);
        s.onRegister(198, 32, 32); // hot water
        s.onMeter(102);
        s.onRegister(198, 0, 0); // standby
        s.onMeter(102.2);
        s.update();
        assert.strictEqual(out['Stromverbrauch.Heizen_heute'], 1.5);
        assert.strictEqual(out['Stromverbrauch.Warmwasser_heute'], 0.5);
        assert.strictEqual(out['Stromverbrauch.Gesamt_heute'], 2.2);
        assert.strictEqual(out['Stromverbrauch.Standby_heute'], 0.2);
    });
    it('discards a single smaller meter value (read error)', () => {
        const { s, out } = make();
        s.onMeter(100);
        s.setReady();
        s.update();
        s.onMeter(0);
        s.update();
        assert.strictEqual(out['Stromverbrauch.Gesamt_heute'], 0);
    });
    it('counts compressor starts and assigns them to the operating mode', () => {
        const { s, out } = make();
        s.onRegister(100, 0, 0);
        s.setReady();
        s.update();
        s.onRegister(198, 16, 16);
        s.onRegister(100, 40, 40);
        s.update();
        assert.strictEqual(out['Verdichter.Starts_heute'], 1);
        assert.strictEqual(out['Verdichter.Heizen.Starts_heute'], 1);
        assert.strictEqual(out['Verdichter.laeuft'], true);
    });
    it('detects a disinfection from the tank temperature', () => {
        const { s, out } = make();
        s.setReady();
        s.onRegister(4, 50, 50);
        s.onRegister(220, 65, 65);
        s.onRegister(198, 32, 32);
        s.onRegister(115, 51, 51);
        assert.strictEqual(out['Status.Desinfektion_laeuft'], false);
        s.onRegister(115, 66, 66);
        assert.strictEqual(out['Status.Desinfektion_laeuft'], true);
        s.onRegister(198, 0, 0);
        assert.strictEqual(out['Status.Desinfektion_laeuft'], false);
        assert.strictEqual(out['Desinfektion.Letzte_T5_max'], 66);
        assert.strictEqual(out['Desinfektion.Letzte_Ziel_erreicht'], true);
    });
    it('flow setpoint: heating curve (reg. 136) or fixed value (reg. 11)', () => {
        const { s, out } = make();
        s.onRegister(11, 37, 37);
        s.onRegister(136, 33, 33);
        s.onRegister(5, 4096, 4096);
        s.update();
        assert.strictEqual(out['Temperaturen.Vorlauf_Soll'], 33);
        s.onRegister(5, 0, 0);
        s.update();
        assert.strictEqual(out['Temperaturen.Vorlauf_Soll'], 37);
    });
    it('backup heater: power from stages and configured power', () => {
        const { s, out } = make();
        s.onRegister(250, 3000, 30);
        s.onRegister(251, 3000, 30);
        s.onRegister(129, 3, 3);
        assert.strictEqual(out['Heizstab.Leistung_aktuell'], 6000);
        assert.strictEqual(out['Status.Heizstab_laeuft'], true);
    });
    it('day change writes yesterday values and resets today', () => {
        const { s, out } = make();
        const day1 = new Date(2026, 10, 14, 23, 59).getTime();
        const day2 = new Date(2026, 10, 15, 0, 1).getTime();
        s.onMeter(100);
        s.setReady();
        s.update(day1);
        s.onRegister(198, 16, 16);
        s.onMeter(103);
        s.update(day1);
        s.update(day2);
        assert.strictEqual(out['Stromverbrauch.Heizen_gestern'], 3);
        assert.strictEqual(out['Stromverbrauch.Gesamt_heute'], 0);
        assert.strictEqual(out['Stromverbrauch.Intern.Datum'], '2026-11-15');
    });
    it('restores daily values after a restart', () => {
        const { s, out } = make();
        const today = new Date();
        const pad = n => String(n).padStart(2, '0');
        const d = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
        s.restore({
            'Stromverbrauch.Intern.Datum': d,
            'Stromverbrauch.Intern.Zaehler_Start': 100,
            'Stromverbrauch.Heizen_heute': 2,
            'Stromverbrauch.Warmwasser_heute': 1,
            'Verdichter.Intern.Datum': d,
            'Verdichter.Starts_heute': 4,
        });
        s.onMeter(104);
        s.setReady();
        s.update();
        assert.strictEqual(out['Stromverbrauch.Heizen_heute'], 2);
        assert.strictEqual(out['Stromverbrauch.Gesamt_heute'], 4);
        assert.strictEqual(out['Stromverbrauch.Standby_heute'], 1);
        assert.strictEqual(out['Verdichter.Starts_heute'], 4);
    });
});

describe('Translations of object names', () => {
    it('every object name has all languages', () => {
        /** @type {string[]} */
        const names = [];
        for (const m of MODELS) {
            for (const map of Object.values(m.mapping)) {
                if (map.state) {
                    names.push(map.name);
                }
                (map.bits || []).forEach(b => names.push(b[2]));
            }
        }
        const s = new Statistics({ heatMeter: true }, (_rel, _val, name) => names.push(name));
        const day1 = new Date(2026, 10, 14, 23, 0).getTime();
        const day2 = new Date(2026, 10, 15, 0, 1).getTime();
        s.onMeter(100);
        s.onHeatMeter(300);
        s.setReady();
        s.onRegister(110, 36, 36);
        s.onRegister(104, 30, 30);
        s.update(day1);
        for (const [mode, kwh] of [
            [16, 101],
            [32, 102],
        ]) {
            s.onRegister(198, mode, mode);
            s.onRegister(100, 40, 40);
            s.onMeter(kwh);
            s.update(day1);
            s.onRegister(100, 0, 0);
        }
        s.onRegister(250, 3000, 30);
        s.onRegister(129, 1, 1);
        s.update(day2);
        const { RefrigerantMonitor } = require('../lib/refrigerant-monitor');
        const { REFRIGERANT_SENSORS } = require('../lib/models/midea-common');
        const rm = new RefrigerantMonitor('R290', REFRIGERANT_SENSORS, (_rel, _val, name) => names.push(name), {
            steadyMin: 0,
        });
        for (const [a, v] of Object.entries({
            116: 2370,
            117: 490,
            108: 85,
            109: 7,
            112: 55,
            110: 63,
            107: 7,
            100: 53,
        })) {
            rm.onRegister(Number(a), v, v);
        }
        rm.update(0);
        names.push(
            'Refrigerant circuit',
            'Operation',
            'Disinfection',
            'Settings',
            'Service menu',
            'Functions',
            'Heating curve',
            'Backup heater',
            'Internal',
            'Device info',
            'Raw registers',
            'Status',
            'Control',
            'Electricity consumption',
            'Daily values',
            'Heating',
            'Hot water',
            'HP internal',
            'Temperatures',
            'Compressor',
            'Selected model',
            'Modbus requests since start',
            'Missing answers since start',
            'Of these answered on the second attempt',
            'Requests without answer (even after retry)',
            'Time of the last missing answer',
            'Duration of the last poll cycle',
            'Longest response time in the last poll cycle',
            'Invalid register addresses learned at runtime (JSON)',
        );
        const missing = [];
        for (const name of new Set(names)) {
            const t = lookup(name);
            for (const lang of LANGUAGES) {
                if (!t || !t[lang]) {
                    missing.push(`${name} (${lang})`);
                }
            }
        }
        assert.deepStrictEqual(missing, []);
    });
});

describe('Names of versions before 0.4.0', () => {
    it('every old German name maps to a translated English name', () => {
        /** @type {Record<string, string>} */
        const legacy = require('../lib/legacy-names.json');
        // raw register states keep their English description without translation
        const raw = new Set(MODELS.flatMap(m => m.registers.map(r => r.desc)));
        const missing = Object.entries(legacy).filter(([, en]) => !lookup(en) && !raw.has(en));
        assert.deepStrictEqual(missing, []);
    });
});
