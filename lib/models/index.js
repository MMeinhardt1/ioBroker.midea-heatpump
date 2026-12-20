'use strict';

/**
 * List of all supported models. To add a model:
 *  1. Create a file below lib/models/ (template: midea-mhc-v8wd2rn7.js; take the common registers from
 *     midea-common.js and only override the differences, see extendModel()).
 *  2. Add it to MODELS here.
 *  3. Add it to the "model" dropdown in admin/jsonConfig.json.
 */

/** @type {import('./types').ModelDef[]} */
const MODELS = [require('./midea-mhc-v8wd2rn7')];

/**
 * Get a model by its ID.
 *
 * @param {string} id - model ID from the configuration
 * @returns {import('./types').ModelDef | undefined} model
 */
function getModel(id) {
    return MODELS.find(m => m.id === id);
}

/**
 * Helper for derived models: takes a base model and replaces/extends individual parts.
 * Registers and mappings are overridden per address; `null` in mapping removes a mapping.
 *
 * @param {import('./types').ModelDef} base - base model
 * @param {Partial<import('./types').ModelDef> & { id: string, label: string }} changes - differences
 * @returns {import('./types').ModelDef} new model
 */
function extendModel(base, changes) {
    const regs = new Map(base.registers.map(r => [r.addr, r]));
    for (const r of changes.registers || []) {
        regs.set(r.addr, r);
    }
    const mapping = { ...base.mapping };
    for (const [addr, m] of Object.entries(changes.mapping || {})) {
        if (m === null) {
            delete mapping[addr];
        } else {
            mapping[addr] = m;
        }
    }
    return {
        ...base,
        ...changes,
        registers: [...regs.values()].sort((a, b) => a.addr - b.addr),
        mapping,
        features: { ...base.features, ...(changes.features || {}) },
        invalidAddresses: changes.invalidAddresses || base.invalidAddresses,
    };
}

module.exports = { MODELS, getModel, extendModel };
