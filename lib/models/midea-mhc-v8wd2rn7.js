'use strict';

const { REGISTERS, MAPPING, REFRIGERANT_SENSORS } = require('./midea-common');

/**
 * Midea MHC-V8WD2RN7 — R290 monobloc, 8 kW, built-in backup heater 9 kW (3 stages: 3/6/9 kW).
 * Verified on 2026-11-07 (service menu, Modbus capture).
 *
 * @type {import('./types').ModelDef}
 */
module.exports = {
    id: 'midea-mhc-v8wd2rn7',
    label: 'Midea MHC-V8WD2RN7 (R290, 8 kW, Monoblock)',
    manufacturer: 'Midea',
    refrigerant: 'R290',
    refrigerantSensors: REFRIGERANT_SENSORS,
    registers: REGISTERS,
    mapping: MAPPING,
    // Rejected by the device with "Illegal Data Address" (register list import, November 2026).
    // The adapter learns further invalid addresses at runtime (the block is then read register by register).
    invalidAddresses: [200, 214, 223, 228, 236, 239],
    features: {
        ibhStages: 3,
        ibhStepKw: 3,
        cooling: true,
        zone2: false,
        tbh: true,
    },
    // register 123 "unit capacity" reports the capacity class in kW
    expect: { 123: 8 },
};
