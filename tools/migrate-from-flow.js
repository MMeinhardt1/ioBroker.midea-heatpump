// Migration from the Node-RED flow (0_userdata.0.Wärmepumpe.*) to the adapter midea-heatpump.0
// Type: JavaScript (ioBroker script). Requirement: "Enable command setObject" in the javascript instance.
//
// Steps:
//  1. Disable the Node-RED tab of the heat pump and stop modbus.1 (the bridge allows only one client per port).
//  2. Configure the midea-heatpump instance, but do NOT start it yet (or stop it again).
//  3. Run this script with DRY_RUN = true and check the log, then run it again with DRY_RUN = false.
//  4. Start midea-heatpump.0.
//
// What the script does:
//  - For every state below 0_userdata.0.Wärmepumpe the state with the same name is created below
//    midea-heatpump.0 (if missing), with the same common and the same value. The adapter then continues today's
//    daily values, start meter readings and compressor starts seamlessly.
//  - The InfluxDB settings (including the alias) are moved and disabled at the old state.
//    Because the alias stays the same, the Grafana queries keep working and the history stays continuous.
//  - The old states are NOT deleted.

const DRY_RUN = true;
const OLD = '0_userdata.0.Wärmepumpe.';
const NEW = 'midea-heatpump.0.';
const INFLUX = 'influxdb.0';

// states that have another name in the adapter or no longer exist
const RENAME = {
    // old (relative): new (relative) or null = skip
};

(async () => {
    const ids = [];
    $(`state[id=${OLD}*]`).each(id => ids.push(id));
    let created = 0;
    let influx = 0;
    let values = 0;
    let skipped = 0;
    for (const oldId of ids) {
        const rel0 = oldId.slice(OLD.length);
        const rel = Object.prototype.hasOwnProperty.call(RENAME, rel0) ? RENAME[rel0] : rel0;
        if (rel === null) {
            skipped++;
            continue;
        }
        const newId = NEW + rel;
        const oldObj = await getObjectAsync(oldId);
        if (!oldObj) {
            continue;
        }
        let newObj = await getObjectAsync(newId);
        const cust = oldObj.common && oldObj.common.custom && oldObj.common.custom[INFLUX];

        if (!newObj) {
            const common = JSON.parse(JSON.stringify(oldObj.common));
            common.write = false;
            if (DRY_RUN) {
                log(`[DRY] create ${newId}${cust && cust.enabled ? ` (Influx ${cust.aliasId || ''})` : ''}`);
            } else {
                await setObjectAsync(newId, { type: 'state', common, native: {} });
            }
            created++;
            newObj = { common };
        } else if (cust && cust.enabled) {
            if (DRY_RUN) {
                log(`[DRY] move Influx ${newId} (${cust.aliasId || ''})`);
            } else {
                await extendObjectAsync(newId, { common: { custom: { [INFLUX]: cust } } });
            }
        }
        if (cust && cust.enabled) {
            influx++;
            if (!DRY_RUN) {
                await extendObjectAsync(oldId, { common: { custom: { [INFLUX]: { ...cust, enabled: false } } } });
            }
        }
        // copy the value (only if the new state has none yet)
        const st = await getStateAsync(oldId);
        const stNew = (await existsStateAsync(newId)) ? await getStateAsync(newId) : null;
        if (st && st.val !== null && st.val !== undefined && (!stNew || stNew.val === null)) {
            if (!DRY_RUN) {
                await setStateAsync(newId, { val: st.val, ack: true });
            }
            values++;
        }
    }
    log(
        `${DRY_RUN ? '[DRY] ' : ''}${ids.length} old states: ${created} created, ${influx} moved with Influx, ${values} values copied, ${skipped} skipped`,
    );
    if (DRY_RUN) {
        log('Check the log, then set DRY_RUN = false and run again. Afterwards start midea-heatpump.0.');
    }
    stopScript();
})();
