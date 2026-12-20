'use strict';

/**
 * Helpers: build read blocks and decode register values.
 */

/**
 * Number of 16-bit words of a register type.
 *
 * @param {import('./models/types').RegType} type - register type
 * @returns {number} words
 */
function words(type) {
    return type === 'U32' || type === 'S32' ? 2 : 1;
}

/**
 * Combine registers into contiguous read blocks.
 * A block bridges gaps up to maxGap, but never an address known to be invalid.
 *
 * @param {import('./models/types').RegisterDef[]} registers - registers to read
 * @param {object} opt - options
 * @param {number} opt.maxGap - largest gap that is read along
 * @param {number} opt.maxQty - largest block length
 * @param {Set<number>} opt.invalid - invalid addresses
 * @returns {{ start: number, qty: number, regs: import('./models/types').RegisterDef[] }[]} blocks
 */
function buildBlocks(registers, opt) {
    const sorted = [...registers].filter(r => !opt.invalid.has(r.addr)).sort((a, b) => a.addr - b.addr);
    const blocks = [];
    let cur = null;
    for (const r of sorted) {
        const n = words(r.type);
        if (cur) {
            const end = cur.start + cur.qty; // first address after the block
            const gap = r.addr - end;
            let gapOk = gap >= 0 && gap <= opt.maxGap && r.addr + n - cur.start <= opt.maxQty;
            for (let a = end; gapOk && a < r.addr; a++) {
                if (opt.invalid.has(a)) {
                    gapOk = false;
                }
            }
            if (gapOk) {
                cur.qty = r.addr + n - cur.start;
                cur.regs.push(r);
                continue;
            }
            blocks.push(cur);
        }
        cur = { start: r.addr, qty: n, regs: [r] };
    }
    if (cur) {
        blocks.push(cur);
    }
    return blocks;
}

/**
 * Get the raw value(s) of a register from the data read.
 *
 * @param {import('./models/types').RegisterDef} reg - register
 * @param {number[]} data - words read for the block
 * @param {number} start - start address of the block
 * @returns {{ raw: number, value: number } | null} raw = integer raw value (unsigned for U16), value = scaled
 */
function decode(reg, data, start) {
    const i = reg.addr - start;
    if (i < 0 || i + words(reg.type) > data.length) {
        return null;
    }
    let raw;
    switch (reg.type) {
        case 'S16':
            raw = data[i] > 32767 ? data[i] - 65536 : data[i];
            break;
        case 'U32':
            raw = data[i] * 65536 + data[i + 1];
            break;
        case 'S32': {
            const u = data[i] * 65536 + data[i + 1];
            raw = u > 2147483647 ? u - 4294967296 : u;
            break;
        }
        default:
            raw = data[i];
    }
    const f = reg.factor ?? 1;
    const value = f === 1 ? raw : Math.round(raw * f * 1e6) / 1e6;
    return { raw, value };
}

/**
 * Convert a value into the raw value for FC06.
 *
 * @param {import('./models/types').RegisterDef} reg - register
 * @param {number} value - scaled value
 * @returns {number} 16-bit raw value
 */
function encode(reg, value) {
    const f = reg.factor ?? 1;
    const raw = Math.round(value / f);
    return raw < 0 ? (raw + 65536) & 0xffff : raw & 0xffff;
}

module.exports = { words, buildBlocks, decode, encode };
