'use strict';

// modbus-serial v8 ships its CommonJS class export without a construct signature in the
// bundled type definitions — restored via the global ModbusRTUConstructor type (lib/adapter-config.d.ts).
const ModbusRTU = /** @type {ModbusRTUConstructor} */ (/** @type {unknown} */ (require('modbus-serial')));

/**
 * Modbus connection to the device.
 *
 * Differences to a plain implementation:
 *  - 'tcprtu' = RTU frames over TCP (e.g. ESP bridge with stream_server), 'tcp' = Modbus TCP, 'serial' = RS-485 directly
 *  - All requests run one after another with a pause in between (requestDelay)
 *  - If an answer is missing, the request is repeated WITHOUT closing the connection (retries).
 *    Only several consecutive failures lead to a reconnect.
 */
class ModbusConnection {
    /**
     * @param {object} config - connection settings
     * @param {'tcprtu'|'tcp'|'serial'} config.connectionType - connection type
     * @param {string} [config.host] - IP address or host name
     * @param {number} [config.port] - TCP-Port
     * @param {string} [config.serialPort] - serial port
     * @param {number} [config.baudRate] - baud rate
     * @param {string} [config.parity] - parity
     * @param {number} [config.stopBits] - stop bits
     * @param {number} config.unitId - Modbus unit ID
     * @param {number} config.timeout - response timeout (ms)
     * @param {number} config.requestDelay - pause between two requests (ms)
     * @param {number} config.retries - retries when an answer is missing
     * @param {object} adapter - Adapter (log, setTimeout, clearTimeout, delay)
     */
    constructor(config, adapter) {
        this.config = config;
        this.adapter = adapter;
        this.log = adapter.log;
        this.client = new ModbusRTU();
        this.connected = false;
        this._busy = Promise.resolve();
        this._lastRequestEnd = 0;
        this._lastErrorKey = null;
        /** statistics for the info states */
        this.stats = {
            requests: 0,
            timeouts: 0,
            retriesOk: 0,
            failures: 0,
            consecutiveFailures: 0,
            lastTimeout: 0,
            /** slowest answered request since the last call of takeMaxResponseMs() (ms) */
            maxResponseMs: 0,
        };
    }

    /**
     * Open the connection.
     *
     * @returns {Promise<boolean>} true on success
     */
    async connect() {
        await this._closeQuietly();
        this.client = new ModbusRTU();
        const c = this.config;
        try {
            const connectTimeout = Math.max(c.timeout || 3000, 3000);
            const connectPromise =
                c.connectionType === 'serial'
                    ? this.client.connectRTUBuffered(c.serialPort, {
                          baudRate: c.baudRate || 9600,
                          dataBits: 8,
                          parity: /** @type {'none' | 'even' | 'odd'} */ (c.parity || 'none'),
                          stopBits: c.stopBits || 1,
                      })
                    : c.connectionType === 'tcp'
                      ? this.client.connectTCP(c.host, { port: c.port || 502 })
                      : this.client.connectTelnet(c.host, { port: c.port || 502 }); // raw RTU frames (connectTcpRTUBuffered would send MBAP!)
            let timer;
            await Promise.race([
                connectPromise,
                new Promise((_, reject) => {
                    timer = this.adapter.setTimeout(
                        () => reject(new Error(`Connection attempt aborted after ${connectTimeout} ms`)),
                        connectTimeout,
                    );
                }),
            ]);
            this.adapter.clearTimeout(timer);
            this.client.setTimeout(c.timeout || 3000);
            this.client.setID(c.unitId || 1);
            this.connected = true;
            this.stats.consecutiveFailures = 0;
            if (this._lastErrorKey !== null) {
                this.log.info('Modbus connection restored');
                this._lastErrorKey = null;
            }
            return true;
        } catch (err) {
            this.connected = false;
            await this._closeQuietly();
            const key = `connect:${err.code || err.message}`;
            if (this._lastErrorKey !== key) {
                this.log.error(`Modbus connection failed: ${err.message}`);
                this._lastErrorKey = key;
            } else {
                this.log.debug(`Modbus connection still not possible: ${err.message}`);
            }
            return false;
        }
    }

    /**
     * Close the connection.
     *
     * @returns {Promise<void>}
     */
    async disconnect() {
        this.connected = false;
        await this._closeQuietly();
    }

    /**
     * Close the socket and ignore errors.
     */
    async _closeQuietly() {
        try {
            if (this.client && this.client.isOpen) {
                await new Promise(resolve => this.client.close(() => resolve(undefined)));
            }
        } catch {
            // ignore
        }
    }

    /**
     * Classify an error.
     *
     * @param {object} err - error from modbus-serial
     * @returns {'timeout'|'illegal'|'exception'|'connection'} kind of error
     */
    static classify(err) {
        if (!err) {
            return 'connection';
        }
        if (err.modbusCode === 2) {
            return 'illegal';
        }
        if (err.modbusCode) {
            return 'exception';
        }
        if (err.errno === 'ETIMEDOUT' || /timed out/i.test(err.message || '')) {
            return 'timeout';
        }
        return 'connection';
    }

    /**
     * Queue a request (sequential, with pause and retries).
     *
     * @template T
     * @param {string} label - description for the log
     * @param {() => Promise<T>} fn - the actual request
     * @returns {Promise<T>} result
     */
    _request(label, fn) {
        const run = async () => {
            if (!this.connected) {
                throw Object.assign(new Error('Not connected'), { kind: 'connection' });
            }
            const retries = Math.max(0, this.config.retries ?? 1);
            let lastErr;
            for (let attempt = 0; attempt <= retries; attempt++) {
                const wait = this._lastRequestEnd + (this.config.requestDelay || 0) - Date.now();
                if (wait > 0) {
                    await this.adapter.delay(wait);
                }
                this.stats.requests++;
                const t0 = Date.now();
                try {
                    const res = await fn();
                    this._lastRequestEnd = Date.now();
                    const ms = this._lastRequestEnd - t0;
                    if (ms > this.stats.maxResponseMs) {
                        this.stats.maxResponseMs = ms;
                    }
                    this.stats.consecutiveFailures = 0;
                    if (attempt > 0) {
                        this.stats.retriesOk++;
                        this.log.debug(`${label}: answered on attempt ${attempt + 1} after ${ms} ms`);
                    } else {
                        this.log.debug(`${label}: ok in ${ms} ms`);
                    }
                    return res;
                } catch (err) {
                    this._lastRequestEnd = Date.now();
                    const kind = ModbusConnection.classify(err);
                    err.kind = kind;
                    lastErr = err;
                    if (kind === 'timeout') {
                        this.stats.timeouts++;
                        this.stats.lastTimeout = Date.now();
                        this.log.debug(
                            `${label}: no answer after ${Date.now() - t0} ms (attempt ${attempt + 1}/${retries + 1})`,
                        );
                        continue; // retry, the connection stays open
                    }
                    if (kind === 'illegal' || kind === 'exception') {
                        this.log.debug(
                            `${label}: exception ${err.modbusCode} (${err.message}) after ${Date.now() - t0} ms`,
                        );
                        // the device answered -> the connection is fine
                        this.stats.consecutiveFailures = 0;
                        throw err;
                    }
                    // connection error (socket closed or similar)
                    this.connected = false;
                    throw err;
                }
            }
            this.stats.failures++;
            this.stats.consecutiveFailures++;
            throw lastErr;
        };
        const p = this._busy.then(run, run);
        this._busy = p.catch(() => undefined);
        return p;
    }

    /**
     * Return the slowest response time since the last call and reset it.
     *
     * @returns {number} milliseconds (0 = no answered request)
     */
    takeMaxResponseMs() {
        const v = this.stats.maxResponseMs;
        this.stats.maxResponseMs = 0;
        return v;
    }

    /**
     * Read holding registers (FC03).
     *
     * @param {number} address - start address
     * @param {number} qty - number of registers
     * @returns {Promise<number[]>} raw values
     */
    readHolding(address, qty) {
        return this._request(
            `FC03 ${address}+${qty}`,
            async () => (await this.client.readHoldingRegisters(address, qty)).data,
        );
    }

    /**
     * Write a single register (FC06).
     *
     * @param {number} address - address
     * @param {number} value - raw value (0..65535)
     * @returns {Promise<void>}
     */
    async writeRegister(address, value) {
        await this._request(`FC06 ${address}=${value}`, async () => {
            await this.client.writeRegister(address, value & 0xffff);
        });
    }
}

module.exports = ModbusConnection;
