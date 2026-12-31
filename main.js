'use strict';

/*
 * ioBroker.midea-heatpump
 * Midea air-to-water heat pumps via Modbus (RTU over TCP, Modbus TCP or RS-485).
 */

const utils = require('@iobroker/adapter-core');
const ModbusConnection = require('./lib/modbus');
const { buildBlocks, decode, encode } = require('./lib/decoder');
const { getModel } = require('./lib/models');
const { Statistics } = require('./lib/statistics');
const { RefrigerantMonitor } = require('./lib/refrigerant-monitor');
const { translateName } = require('./lib/i18n');

/** German names of versions before 0.4.0 -> English names, used once by _migrateNames() */
const LEGACY_NAMES = /** @type {Record<string, string>} */ (require('./lib/legacy-names.json'));

/** English names of the folders (state IDs stay German for compatibility), translated via lib/names.json */
const FOLDER_NAMES = /** @type {Record<string, string>} */ ({
    Betrieb: 'Operation',
    Desinfektion: 'Disinfection',
    Einstellungen: 'Settings',
    'Einstellungen.Service': 'Service menu',
    Funktion: 'Functions',
    Heizkurve: 'Heating curve',
    Heizstab: 'Backup heater',
    Kaeltekreis: 'Refrigerant circuit',
    'Heizstab.Intern': 'Internal',
    Info: 'Device info',
    Register: 'Raw registers',
    Status: 'Status',
    Steuerung: 'Control',
    Stromverbrauch: 'Electricity consumption',
    'Stromverbrauch.Intern': 'Internal',
    Tageswerte: 'Daily values',
    'Tageswerte.Heizen': 'Heating',
    'Tageswerte.Warmwasser': 'Hot water',
    'Tageswerte.WP intern': 'HP internal',
    'Tageswerte.WP intern.Heizen': 'Heating',
    'Tageswerte.WP intern.Warmwasser': 'Hot water',
    'Tageswerte.WP intern.Intern': 'Internal',
    Temperaturen: 'Temperatures',
    Verdichter: 'Compressor',
    'Verdichter.Heizen': 'Heating',
    'Verdichter.Warmwasser': 'Hot water',
    'Verdichter.Intern': 'Internal',
});

/**
 * Check an IPv4 address or host name (same rule as the validator in admin/jsonConfig.json).
 *
 * @param {string} host - cleaned-up host
 * @returns {boolean} true if usable
 */
function isValidHost(host) {
    const ipv4 = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
    const name =
        /^(?=.{1,253}$)(?!\d+(\.\d+)*$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
    return ipv4.test(host) || name.test(host);
}

const STAT_TICK_MS = 30_000;
const FAST_POLL_REPEAT_MS = 5 * 60_000;
const RECONNECT_AFTER_FAILURES = 3;

class MideaHeatpump extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - adapter options
     */
    constructor(options) {
        super({ ...options, name: 'midea-heatpump' });
        /** @type {ModbusConnection | null} */
        this.modbus = null;
        /** @type {import('./lib/models/types').ModelDef | undefined} */
        this.model = undefined;
        /** @type {Statistics | null} */
        this.stats = null;
        /** @type {RefrigerantMonitor | null} */
        this.refrigerant = null;
        this._stopped = false;
        this._pollTimer = null;
        this._tickTimer = null;
        this._lastSettingsRead = 0;
        this._firstCycleDone = false;
        /** @type {Set<number>} */
        this._invalid = new Set();
        /** @type {import('./lib/models/types').RegisterDef[]} */
        this._registers = [];
        /** blocks whose last read failed (to log a recurring error only once at warn level) */
        this._blockErrors = new Set();
        /** last written value per state (write only on change) */
        this._last = new Map();
        /** angelegte Objekte (relative ID -> Promise) */
        this._objects = new Map();
        /** values changed in the current poll cycle (for the debug summary) */
        this._changed = 0;
        /** last shown value per register (after transform) */
        this._values = {};
        /** writable states: relative ID -> target */
        this._writable = new Map();
        this._fast = { on: undefined, sentAt: 0, followUpUntil: 0 };
        this._modelChecked = false;
        /** @type {Record<string, boolean>} */
        this._features = {};

        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    // =====================================================================================
    // start
    // =====================================================================================

    /**
     * The adapter has started.
     */
    async onReady() {
        const cfg = this.config;
        // tolerate typos such as "192.168.1.10," or " http://host/"
        cfg.host = String(cfg.host || '')
            .trim()
            .replace(/^[a-z]+:\/\//i, '')
            .replace(/^[\s,;]+|[\s,;/]+$/g, '');
        await this.setStateAsync('info.connection', { val: false, ack: true });

        this.model = getModel(cfg.model);
        if (!this.model) {
            this.log.error(`Unknown model "${cfg.model}" - please select a model in the instance settings`);
            return;
        }
        if (cfg.connectionType !== 'serial' && !isValidHost(cfg.host)) {
            this.log.warn(
                cfg.host
                    ? `Invalid IP address / host name "${cfg.host}" – please check the instance configuration`
                    : 'No IP address configured – please configure the instance',
            );
            return;
        }
        this.log.info(`Model: ${this.model.label}`);

        this._features = {
            ibh: this.model.features.ibhStages > 0,
            tbh: this.model.features.tbh && !!cfg.hasTbh,
            zone2: this.model.features.zone2 && !!cfg.hasZone2,
            cooling: this.model.features.cooling,
        };
        this._registers = this.model.registers.filter(r => {
            const m = this.model.mapping[r.addr];
            return !(m && m.feature && !this._features[m.feature]);
        });
        this.model.invalidAddresses.forEach(a => this._invalid.add(a));
        await this._loadLearnedInvalid();

        await this._createObjects();
        await this._migrateNames();
        await this._removeDisabledFeatureObjects();

        this.stats = new Statistics(
            {
                minKwhCop: Number(cfg.minKwhCop) || 0.2,
                heatMeter: !!cfg.heatMeterStateId,
                diMargin: Number(cfg.diMargin) || 2,
                diWeekday: Number(cfg.diWeekday) >= 0 ? Number(cfg.diWeekday) : null,
                diTime: cfg.diTime || '',
                diWindowMin: Number(cfg.diWindowMin) || 30,
            },
            (rel, val, name, unit, role) => this._put(rel, val, { name, unit, role }),
            (type, data) => this.log.debug(`[statistik] ${type} ${JSON.stringify(data)}`),
        );
        await this._restoreStatistics();
        this.refrigerant = this.model.refrigerantSensors
            ? new RefrigerantMonitor(
                  this.model.refrigerant,
                  this.model.refrigerantSensors,
                  (rel, val, name, unit, role) => this._put(rel, val, { name, unit, role }),
              )
            : null;
        await this._subscribeMeters();
        this.subscribeStates('*');

        this.modbus = new ModbusConnection(
            {
                connectionType: cfg.connectionType || 'tcprtu',
                host: cfg.host,
                port: Number(cfg.port) || 502,
                serialPort: cfg.serialPort,
                baudRate: Number(cfg.baudRate) || 9600,
                parity: cfg.parity || 'none',
                stopBits: Number(cfg.stopBits) || 1,
                unitId: Number(cfg.unitId) || 1,
                timeout: Number(cfg.timeout) || 3000,
                requestDelay: Math.max(0, Number(cfg.requestDelay) || 0),
                retries: Math.max(0, Math.min(3, Number(cfg.retries ?? 1))),
            },
            this,
        );

        this._tickTimer = this.setInterval(() => this._tick(), STAT_TICK_MS);
        await this._connectAndPoll();
    }

    /**
     * Load the invalid addresses learned at runtime.
     */
    async _loadLearnedInvalid() {
        const st = await this.getStateAsync('info.invalidAddresses');
        if (st && typeof st.val === 'string' && st.val) {
            try {
                const arr = JSON.parse(st.val);
                if (Array.isArray(arr)) {
                    arr.forEach(a => this._invalid.add(Number(a)));
                }
            } catch {
                // ignore
            }
        }
    }

    // =====================================================================================
    // objects
    // =====================================================================================

    /**
     * Create the states for all registers of the model.
     */
    async _createObjects() {
        const m = this.model;
        const allowWrite = !!this.config.allowWrite;
        const existing = new Set();
        for (const reg of this._registers) {
            const map = m.mapping[reg.addr];
            if (map && map.stat && !map.state && !map.bits) {
                continue; // only used internally for the statistics
            }
            if (map && map.bits) {
                for (const [bit, id, name, writable, feature] of map.bits) {
                    if (feature && !this._features[feature]) {
                        continue;
                    }
                    const w = allowWrite && !!writable;
                    await this._ensureObject(id, {
                        name,
                        type: 'boolean',
                        role: w ? 'switch' : 'indicator',
                        read: true,
                        write: w,
                    });
                    existing.add(id);
                    if (w) {
                        this._writable.set(id, { reg, bit });
                    }
                }
                continue;
            }
            if (map && map.state) {
                const w = allowWrite && !!map.write;
                const sample = map.transform ? map.transform(0, 0) : 0;
                /** @type {Partial<ioBroker.StateCommon>} */
                const common = {
                    name: map.name || reg.desc,
                    type: map.bool ? 'boolean' : typeof sample === 'string' ? 'string' : 'number',
                    role: map.role || 'value',
                    unit: map.unit ?? reg.unit ?? undefined,
                    read: true,
                    write: w,
                };
                if (map.states) {
                    common.states = map.states;
                }
                if (w && !map.bool && map.write.min !== undefined) {
                    common.min = map.write.min;
                }
                if (w && !map.bool && map.write.max !== undefined) {
                    common.max = map.write.max;
                }
                await this._ensureObject(map.state, common, { register: reg.addr });
                existing.add(map.state);
                if (w) {
                    this._writable.set(map.state, { reg, map });
                }
                continue;
            }
            if (this.config.createRawStates !== false) {
                const id = this._rawId(reg);
                await this._ensureObject(
                    id,
                    {
                        name: reg.desc,
                        type: 'number',
                        role: 'value',
                        unit: reg.unit || undefined,
                        read: true,
                        write: false,
                    },
                    { register: reg.addr },
                );
                existing.add(id);
            }
        }
        const info = [
            ['info.model', 'Selected model', 'string', 'info.name'],
            ['info.requests', 'Modbus requests since start', 'number', 'value'],
            ['info.timeouts', 'Missing answers since start', 'number', 'value'],
            ['info.retriesOk', 'Of these answered on the second attempt', 'number', 'value'],
            ['info.failures', 'Requests without answer (even after retry)', 'number', 'value'],
            ['info.lastTimeout', 'Time of the last missing answer', 'number', 'date'],
            ['info.cycleMs', 'Duration of the last poll cycle', 'number', 'value'],
            ['info.responseMsMax', 'Longest response time in the last poll cycle', 'number', 'value'],
            ['info.invalidAddresses', 'Invalid register addresses learned at runtime (JSON)', 'string', 'json'],
        ];
        for (const [id, name, type, role] of info) {
            await this._ensureObject(id, {
                name,
                type: /** @type {ioBroker.CommonType} */ (type),
                role,
                read: true,
                write: false,
                unit: id === 'info.cycleMs' || id === 'info.responseMsMax' ? 'ms' : undefined,
            });
        }
        await this.setStateAsync('info.model', { val: m.label, ack: true });
    }

    /**
     * State ID for the raw value of a register.
     *
     * @param {import('./lib/models/types').RegisterDef} reg - register
     * @returns {string} relative ID
     */
    _rawId(reg) {
        return `Register.${String(reg.addr).padStart(3, '0')}_${reg.key}`;
    }

    /**
     * Delete states of features that are disabled in the configuration (e.g. created earlier while the
     * feature was enabled). The states of an enabled feature are created by _createObjects().
     */
    async _removeDisabledFeatureObjects() {
        /** @type {string[]} */
        const ids = [];
        for (const map of Object.values(this.model.mapping)) {
            if (map.state && map.feature && !this._features[map.feature]) {
                ids.push(map.state);
            }
            for (const [, id, , , feature] of map.bits || []) {
                if (feature && !this._features[feature]) {
                    ids.push(id);
                }
            }
        }
        for (const id of ids) {
            if (await this.getObjectAsync(id)) {
                await this.delObjectAsync(id);
                this.log.info(`Removed ${id}, the feature is disabled in the configuration`);
            }
        }
    }

    /**
     * Versions before 0.4.0 created objects with German names (plain strings). Replace them once with the
     * English name translated into all languages. Names that are already translated or were changed by the
     * user are not touched.
     */
    async _migrateNames() {
        const prefix = `${this.namespace}.`;
        const list = await this.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        let count = 0;
        for (const row of list.rows) {
            const obj = row.value;
            const name = obj && obj.common ? obj.common.name : undefined;
            if (typeof name !== 'string') {
                continue;
            }
            const rel = row.id.slice(prefix.length);
            const en = (obj.type === 'folder' && FOLDER_NAMES[rel]) || LEGACY_NAMES[name] || name;
            const translated = translateName(en);
            if (translated === name) {
                continue;
            }
            await this.extendObjectAsync(rel, { common: { name: translated } });
            count++;
        }
        if (count) {
            this.log.info(`Translated the names of ${count} existing objects`);
        }
        await this._createMissingFolders(list.rows.map(r => r.id.slice(prefix.length)));
    }

    /**
     * Create missing folder objects above existing states. States created by older versions or by the
     * migration script may have no parent folder, e.g. Desinfektion.* that is only written after a disinfection.
     *
     * @param {string[]} ids - relative IDs of all existing objects of this instance
     */
    async _createMissingFolders(ids) {
        const existing = new Set(ids);
        for (const id of ids) {
            const parts = id.split('.');
            for (let i = 1; i < parts.length; i++) {
                const fid = parts.slice(0, i).join('.');
                if (existing.has(fid)) {
                    continue;
                }
                existing.add(fid);
                await this.extendObjectAsync(fid, {
                    type: 'folder',
                    common: { name: translateName(FOLDER_NAMES[fid] || parts[i - 1]) },
                    native: {},
                });
                this.log.debug(`Created missing folder ${fid}`);
            }
        }
    }

    /**
     * Create or update an object (and missing folders above it), once per ID and start.
     *
     * @param {string} id - relative ID
     * @param {Partial<ioBroker.StateCommon>} common - common
     * @param {object} [native] - native
     * @returns {Promise<void>}
     */
    _ensureObject(id, common, native) {
        let p = this._objects.get(id);
        if (!p) {
            p = (async () => {
                const parts = id.split('.');
                for (let i = 1; i < parts.length; i++) {
                    const fid = parts.slice(0, i).join('.');
                    if (fid === 'info' || this._objects.has(`#${fid}`)) {
                        continue;
                    }
                    this._objects.set(`#${fid}`, Promise.resolve());
                    await this.extendObjectAsync(fid, {
                        type: 'folder',
                        common: { name: translateName(FOLDER_NAMES[fid] || parts[i - 1]) },
                        native: {},
                    });
                }
                const c = { ...common };
                if (c.name !== undefined) {
                    c.name = translateName(c.name);
                }
                if (c.unit === undefined || c.unit === '') {
                    delete c.unit;
                }
                await this.extendObjectAsync(id, {
                    type: 'state',
                    common: /** @type {ioBroker.StateCommon} */ (c),
                    native: native || {},
                });
            })();
            this._objects.set(id, p);
        }
        return p;
    }

    /**
     * Write the value of a calculated state (the object is created if needed), only when it changed.
     *
     * @param {string} rel - relative ID
     * @param {ioBroker.StateValue} val - value
     * @param {{ name: string, unit?: string, role?: string }} meta - description
     */
    _put(rel, val, meta) {
        if (val === undefined || (typeof val === 'number' && !isFinite(val))) {
            return;
        }
        if (this._last.get(rel) === val) {
            return;
        }
        this._last.set(rel, val);
        const type = typeof val === 'boolean' ? 'boolean' : typeof val === 'number' ? 'number' : 'string';
        const role = meta.role || (type === 'boolean' ? 'indicator' : type === 'number' ? 'value' : 'text');
        this._ensureObject(rel, { name: meta.name, type, role, unit: meta.unit || undefined, read: true, write: false })
            .then(() => this.setStateAsync(rel, { val, ack: true }))
            .catch(e => this.log.warn(`State ${rel}: ${e.message}`));
    }

    /**
     * Write the value of a register state (the object already exists), only when it changed.
     *
     * @param {string} rel - relative ID
     * @param {ioBroker.StateValue} val - value
     * @param {boolean} [force] - write even without a change (confirmation after a write command)
     */
    _set(rel, val, force) {
        if (!force && this._last.get(rel) === val) {
            return;
        }
        this._last.set(rel, val);
        this._changed++;
        this.setStateAsync(rel, { val, ack: true }).catch(e => this.log.warn(`State ${rel}: ${e.message}`));
    }

    // =====================================================================================
    // statistics: restore, foreign states
    // =====================================================================================

    /**
     * Restore the daily values from the own states.
     */
    async _restoreStatistics() {
        try {
            const states = await this.getStatesAsync('*');
            /** @type {Record<string, ioBroker.StateValue>} */
            const rel = {};
            const prefix = `${this.namespace}.`;
            for (const [id, st] of Object.entries(states || {})) {
                if (st) {
                    rel[id.slice(prefix.length)] = st.val;
                }
            }
            this.stats.restore(rel);
        } catch (e) {
            this.log.warn(`Could not restore the daily values: ${e.message}`);
        }
    }

    /**
     * Subscribe to the meter states and read the start values.
     */
    async _subscribeMeters() {
        const cfg = this.config;
        for (const id of [cfg.meterStateId, cfg.heatMeterStateId, cfg.heatPowerStateId]) {
            if (!id) {
                continue;
            }
            const obj = await this.getForeignObjectAsync(id);
            if (!obj) {
                this.log.warn(`State ${id} does not exist - please check the configuration`);
                continue;
            }
            this.subscribeForeignStates(id);
            const st = await this.getForeignStateAsync(id);
            if (st) {
                this._onMeterState(id, st);
            }
        }
    }

    /**
     * @param {string} id - foreign state
     * @param {ioBroker.State} state - state
     */
    _onMeterState(id, state) {
        const v = Number(state.val);
        if (state.val === null || state.val === '' || !isFinite(v)) {
            return;
        }
        const cfg = this.config;
        if (id === cfg.meterStateId) {
            this.stats.onMeter(v * (Number(cfg.meterFactor) || 1));
        } else if (id === cfg.heatMeterStateId) {
            this.stats.onHeatMeter(v * (Number(cfg.heatMeterFactor) || 1));
        } else if (id === cfg.heatPowerStateId) {
            this.stats.onHeatPower(v);
        }
    }

    // =====================================================================================
    // connection and polling
    // =====================================================================================

    /**
     * Connect and start polling (retry after 30 s on errors).
     */
    async _connectAndPoll() {
        if (this._stopped) {
            return;
        }
        const ok = await this.modbus.connect();
        if (this._stopped) {
            return;
        }
        await this.setStateAsync('info.connection', { val: ok, ack: true });
        if (ok) {
            this.log.info(
                `Connected to ${this.config.connectionType === 'serial' ? this.config.serialPort : `${this.config.host}:${this.config.port}`}`,
            );
            this._poll();
        } else {
            this._pollTimer = this.setTimeout(() => this._connectAndPoll(), 30_000);
        }
    }

    /**
     * Schedule the next cycle.
     *
     * @param {number} ms - delay
     */
    _scheduleNext(ms) {
        if (this._stopped) {
            return;
        }
        if (this._pollTimer) {
            this.clearTimeout(this._pollTimer);
        }
        this._pollTimer = this.setTimeout(() => this._poll(), ms);
    }

    /**
     * One poll cycle.
     */
    async _poll() {
        if (this._stopped) {
            return;
        }
        const pollMs = Math.max(5, Number(this.config.pollInterval) || 10) * 1000;
        const settingsMs = Math.max(60, Number(this.config.settingsInterval) || 300) * 1000;
        const t0 = Date.now();
        const withSettings = t0 - this._lastSettingsRead >= settingsMs;
        const regs = this._registers.filter(r => r.group === 'live' || withSettings);
        const blocks = buildBlocks(regs, {
            maxGap: Math.max(0, Number(this.config.maxGap) || 0),
            maxQty: Math.max(1, Math.min(120, Number(this.config.maxBlock) || 60)),
            invalid: this._invalid,
        });
        let complete = true;
        let okBlocks = 0;
        this._changed = 0;
        for (const b of blocks) {
            if (this._stopped) {
                return;
            }
            const ok = await this._readBlock(b);
            if (ok) {
                okBlocks++;
            } else {
                complete = false;
            }
            if (!this.modbus.connected || this.modbus.stats.consecutiveFailures >= RECONNECT_AFTER_FAILURES) {
                break;
            }
        }
        if (withSettings && complete) {
            this._lastSettingsRead = t0;
        }
        const maxMs = this.modbus.takeMaxResponseMs();
        this.log.debug(
            `Cycle: ${okBlocks}/${blocks.length} blocks ok${withSettings ? ' (incl. settings)' : ''}, ` +
                `${this._changed} values changed, ${Date.now() - t0} ms, slowest answer ${maxMs} ms`,
        );
        this._set('info.responseMsMax', maxMs);
        await this._afterCycle(Date.now() - t0, complete);

        if (!this.modbus.connected || this.modbus.stats.consecutiveFailures >= RECONNECT_AFTER_FAILURES) {
            this.log.warn(
                `Heat pump does not answer (${this.modbus.stats.consecutiveFailures} requests without answer) - reconnecting`,
            );
            await this.setStateAsync('info.connection', { val: false, ack: true });
            await this.modbus.disconnect();
            this._pollTimer = this.setTimeout(() => this._connectAndPoll(), 5_000);
            return;
        }
        this._scheduleNext(Math.max(500, pollMs - (Date.now() - t0)));
    }

    /**
     * Read a block. If the device rejects it as invalid, its registers are read one by one
     * and the rejected addresses are remembered.
     *
     * @param {{ start: number, qty: number, regs: import('./lib/models/types').RegisterDef[] }} b - block
     * @returns {Promise<boolean>} true if all registers were read
     */
    async _readBlock(b) {
        try {
            const data = await this.modbus.readHolding(b.start, b.qty);
            this._blockErrors.delete(`${b.start}-${b.start + b.qty - 1}`);
            if (this.config.logRawValues) {
                this.log.debug(`Raw ${b.start}-${b.start + b.qty - 1}: ${data.join(' ')}`);
            }
            for (const reg of b.regs) {
                const d = decode(reg, data, b.start);
                if (d) {
                    this._handleValue(reg, d.raw, d.value);
                }
            }
            return true;
        } catch (err) {
            if (err.kind === 'illegal' && b.regs.length > 1) {
                this.log.info(
                    `Block ${b.start}-${b.start + b.qty - 1} rejected (Illegal Data Address) - reading registers one by one`,
                );
                let all = true;
                for (const reg of b.regs) {
                    const n = reg.type === 'U32' || reg.type === 'S32' ? 2 : 1;
                    const ok = await this._readBlock({ start: reg.addr, qty: n, regs: [reg] });
                    all = all && ok;
                }
                return all;
            }
            if (err.kind === 'illegal') {
                const addr = b.regs[0].addr;
                this._invalid.add(addr);
                this.log.warn(
                    `Register ${addr} (${b.regs[0].key}) is rejected by the device and will no longer be read`,
                );
                await this._saveLearnedInvalid();
                return false;
            }
            if (err.kind === 'timeout') {
                this.log.debug(`Block ${b.start}-${b.start + b.qty - 1}: no answer`);
            } else {
                const key = `${b.start}-${b.start + b.qty - 1}`;
                if (this._blockErrors.has(key)) {
                    this.log.debug(`Block ${key}: ${err.message}`);
                } else {
                    this._blockErrors.add(key);
                    this.log.warn(`Block ${key}: ${err.message} (repeated errors are logged at debug level)`);
                }
            }
            return false;
        }
    }

    /**
     * Store the learned invalid addresses.
     */
    async _saveLearnedInvalid() {
        const learned = [...this._invalid].filter(a => !this.model.invalidAddresses.includes(a)).sort((x, y) => x - y);
        await this.setStateAsync('info.invalidAddresses', { val: JSON.stringify(learned), ack: true });
    }

    /**
     * Distribute a register value: statistics, named states, raw value.
     *
     * @param {import('./lib/models/types').RegisterDef} reg - register
     * @param {number} raw - raw value
     * @param {number} value - scaled value
     * @param {boolean} [force] - write even without a change
     */
    _handleValue(reg, raw, value, force) {
        this.stats.onRegister(reg.addr, value, raw);
        this.refrigerant?.onRegister(reg.addr, value, raw);
        const map = this.model.mapping[reg.addr];
        if (map && map.bits) {
            for (const [bit, id, , , feature] of map.bits) {
                if (!feature || this._features[feature]) {
                    this._set(id, ((raw >> bit) & 1) === 1, force);
                }
            }
            this._values[reg.addr] = raw;
            return;
        }
        if (map && map.state) {
            if (map.invalid && map.invalid.includes(raw)) {
                return;
            }
            const val = map.transform ? map.transform(value, raw) : map.bool ? value !== 0 : value;
            this._values[reg.addr] = val;
            this._set(map.state, val, force);
            return;
        }
        this._values[reg.addr] = value;
        if (!map && this.config.createRawStates !== false) {
            this._set(this._rawId(reg), value, force);
        }
    }

    /**
     * After each cycle: statistics and diagnostics.
     *
     * @param {number} cycleMs - duration
     * @param {boolean} complete - all blocks read
     */
    async _afterCycle(cycleMs, complete) {
        if (!this._firstCycleDone && complete) {
            this._firstCycleDone = true;
            this.stats.setReady();
            this._checkModel();
        }
        this.stats.update();
        if (complete) {
            this.refrigerant?.update();
        }
        const s = this.modbus.stats;
        this._set('info.requests', s.requests);
        this._set('info.timeouts', s.timeouts);
        this._set('info.retriesOk', s.retriesOk);
        this._set('info.failures', s.failures);
        if (s.lastTimeout) {
            this._set('info.lastTimeout', s.lastTimeout);
        }
        this._set('info.cycleMs', cycleMs);
        this._fastPoll();
    }

    /**
     * Check the plausibility of the selected model.
     */
    _checkModel() {
        if (this._modelChecked || !this.model.expect) {
            return;
        }
        this._modelChecked = true;
        for (const [addr, expected] of Object.entries(this.model.expect)) {
            const got = this.stats.raw[addr];
            if (got !== undefined && got !== expected) {
                this.log.warn(
                    `Register ${addr} reports ${got}, expected for ${this.model.label}: ${expected} - is the right model selected?`,
                );
            }
        }
    }

    /**
     * Every 30 s: update the statistics.
     */
    _tick() {
        if (this.stats) {
            this.stats.update();
            this._fastPoll();
        }
    }

    // request fast polling of the heat meter while the heat pump heats or makes hot water (+ follow-up time)
    _fastPoll() {
        const id = this.config.fastPollStateId;
        if (!id || !this.stats || !this.stats.mode) {
            return;
        }
        const now = Date.now();
        const f = this._fast;
        const running = this.stats.mode === 'Heizen' || this.stats.mode === 'Warmwasser';
        let want = f.on;
        if (running) {
            want = true;
            f.followUpUntil = 0;
        } else if (f.on === undefined) {
            want = false;
        } else if (f.on === true) {
            if (!f.followUpUntil) {
                f.followUpUntil = now + Math.max(0, Number(this.config.fastPollFollowUpMin) || 0) * 60_000;
            }
            if (now >= f.followUpUntil) {
                want = false;
                f.followUpUntil = 0;
            }
        }
        if (want !== f.on || now - f.sentAt >= FAST_POLL_REPEAT_MS) {
            f.on = want;
            f.sentAt = now;
            this.setForeignStateAsync(id, { val: want, ack: false }).catch(e =>
                this.log.warn(`Fast polling ${id}: ${e.message}`),
            );
        }
    }

    // =====================================================================================
    // writing
    // =====================================================================================

    /**
     * @param {string} id - state
     * @param {ioBroker.State | null | undefined} state - state
     */
    async onStateChange(id, state) {
        if (!state) {
            return;
        }
        if (!id.startsWith(`${this.namespace}.`)) {
            if (this.stats) {
                this._onMeterState(id, state);
            }
            return;
        }
        if (state.ack) {
            return;
        }
        const rel = id.slice(this.namespace.length + 1);
        const target = this._writable.get(rel);
        if (!target) {
            return;
        }
        try {
            await this._write(rel, target, state.val);
        } catch (e) {
            this.log.error(`Writing ${rel} failed: ${e.message}`);
            await this._reread(target.reg, true);
        }
    }

    /**
     * @param {string} rel - state
     * @param {{ reg: import('./lib/models/types').RegisterDef, bit?: number, map?: import('./lib/models/types').MappingDef }} t - target
     * @param {ioBroker.StateValue} val - value
     */
    async _write(rel, t, val) {
        if (!this.modbus || !this.modbus.connected) {
            throw new Error('no connection to the heat pump');
        }
        const reg = t.reg;
        let raw;
        if (t.bit !== undefined) {
            // bit field: read the current value fresh, change one bit, write it back
            const cur = (await this.modbus.readHolding(reg.addr, 1))[0];
            const on = val === true || val === 1 || val === 'true';
            raw = on ? cur | (1 << t.bit) : cur & ~(1 << t.bit);
            if (raw === cur) {
                await this._reread(reg, true);
                return;
            }
        } else {
            const w = t.map.write;
            let num = typeof val === 'boolean' ? (val ? 1 : 0) : Number(val);
            if (!isFinite(num)) {
                throw new Error(`invalid value ${val}`);
            }
            num = Math.round(num * 100) / 100;
            const min = w.minFrom !== undefined ? this._values[w.minFrom] : w.min;
            const max = w.maxFrom !== undefined ? this._values[w.maxFrom] : w.max;
            if ((typeof min === 'number' && num < min) || (typeof max === 'number' && num > max)) {
                throw new Error(`value ${num} outside ${min ?? '-'} … ${max ?? '-'}`);
            }
            raw = encode(reg, num);
        }
        this.log.info(`Writing ${rel} = ${val} (register ${reg.addr}, raw value ${raw})`);
        await this.modbus.writeRegister(reg.addr, raw);
        await this._reread(reg, true);
    }

    /**
     * Read a register again and confirm the states.
     *
     * @param {import('./lib/models/types').RegisterDef} reg - register
     * @param {boolean} force - write even without a change
     */
    async _reread(reg, force) {
        try {
            const n = reg.type === 'U32' || reg.type === 'S32' ? 2 : 1;
            const data = await this.modbus.readHolding(reg.addr, n);
            const d = decode(reg, data, reg.addr);
            if (d) {
                this._handleValue(reg, d.raw, d.value, force);
                this.stats.update();
            }
        } catch (e) {
            this.log.warn(`Register ${reg.addr} could not be read after writing: ${e.message}`);
        }
    }

    // =====================================================================================
    // end
    // =====================================================================================

    /**
     * @param {() => void} callback - callback
     */
    async onUnload(callback) {
        this._stopped = true;
        try {
            if (this._pollTimer) {
                this.clearTimeout(this._pollTimer);
            }
            if (this._tickTimer) {
                this.clearInterval(this._tickTimer);
            }
            if (this.stats) {
                this.stats.update();
            }
            if (this.modbus) {
                await this.modbus.disconnect();
            }
            await this.setStateAsync('info.connection', { val: false, ack: true });
        } catch {
            // ignore
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    module.exports = options => new MideaHeatpump(options);
} else {
    new MideaHeatpump();
}
