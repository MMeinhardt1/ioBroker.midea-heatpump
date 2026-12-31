// Types of the model definitions (type check only, no effect at runtime)

export type RegType = 'U16' | 'S16' | 'U32' | 'S32';

export interface RegisterDef {
    addr: number;
    key: string;
    type: RegType;
    factor?: number;
    unit?: string;
    group: 'live' | 'settings';
    rw?: boolean;
    desc: string;
}

/** [bit, state, name, writable?, feature?] */
export type BitDef = [number, string, string, boolean?, string?];

export interface WriteDef {
    min?: number;
    max?: number;
    /** register whose current value provides the lower limit */
    minFrom?: number;
    /** register whose current value provides the upper limit */
    maxFrom?: number;
}

export interface MappingDef {
    state?: string;
    name?: string;
    role?: string;
    unit?: string;
    bool?: boolean;
    states?: Record<number, string>;
    transform?: (value: number, raw: number) => number | string | boolean;
    invalid?: number[];
    write?: WriteDef;
    bits?: BitDef[];
    feature?: string;
    /** register is only used internally for the statistics (no state of its own) */
    stat?: boolean;
}

export interface ModelDef {
    id: string;
    label: string;
    manufacturer: string;
    /** refrigerant, one of the tables in lib/refrigerants/ */
    refrigerant: 'R290' | 'R32';
    /** registers for the refrigerant cycle values; without them no values are calculated */
    refrigerantSensors?: import('../refrigerant-monitor').SensorMap;
    /** register table (already merged with extensions) */
    registers: RegisterDef[];
    mapping: Record<number, MappingDef>;
    /** addresses the device rejects with "Illegal Data Address"; read blocks are built around them */
    invalidAddresses: number[];
    /** features of the model */
    features: {
        /** number of stages of the internal backup heater (0 = none) */
        ibhStages: number;
        /** power per stage in kW (display/documentation only) */
        ibhStepKw?: number;
        cooling: boolean;
        zone2: boolean;
        tbh: boolean;
    };
    /** plausibility check at start: register -> expected value (scaled) */
    expect?: Record<number, number>;
    /** free-text notes about the model */
    notes?: string;
}
