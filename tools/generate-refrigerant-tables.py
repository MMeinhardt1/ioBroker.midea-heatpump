#!/usr/bin/env python3
"""Generate the refrigerant property tables in lib/refrigerants/ from CoolProp.

Usage (developer only, the tables are committed):
    pip install CoolProp
    python3 tools/generate-refrigerant-tables.py

Units in the tables: temperature °C, pressure bar (absolute), enthalpy kJ/kg, entropy kJ/(kg K).
"""
import json
import math
import os

import CoolProp
import CoolProp.CoolProp as CP

REFRIGERANTS = ['R290', 'R32']
OUT = os.path.join(os.path.dirname(__file__), '..', 'lib', 'refrigerants')

# saturation table: every 1 K from -50 °C to 2 K below the critical temperature
# vapour table: log-spaced pressures x temperatures every 2 K
P_MIN, P_MAX, P_STEPS = 1.0, 60.0, 64
T_MIN, T_MAX, T_STEP = -50, 150, 2


def r(x, n):
    return round(x, n)


def main():
    os.makedirs(OUT, exist_ok=True)
    for fluid in REFRIGERANTS:
        t_crit = CP.PropsSI('Tcrit', fluid) - 273.15
        p_crit = CP.PropsSI('pcrit', fluid) / 1e5
        sat_t = list(range(-50, int(math.floor(t_crit - 2)) + 1))
        sat = {'t': sat_t, 'p': [], 'hl': [], 'hv': [], 'sv': []}
        for t in sat_t:
            tk = t + 273.15
            sat['p'].append(r(CP.PropsSI('P', 'T', tk, 'Q', 0, fluid) / 1e5, 5))
            sat['hl'].append(r(CP.PropsSI('H', 'T', tk, 'Q', 0, fluid) / 1e3, 3))
            sat['hv'].append(r(CP.PropsSI('H', 'T', tk, 'Q', 1, fluid) / 1e3, 3))
            sat['sv'].append(r(CP.PropsSI('S', 'T', tk, 'Q', 1, fluid) / 1e3, 5))
        lp = [math.log(P_MIN) + i * (math.log(P_MAX) - math.log(P_MIN)) / (P_STEPS - 1) for i in range(P_STEPS)]
        ps = [r(math.exp(x), 5) for x in lp]
        ts = list(range(T_MIN, T_MAX + 1, T_STEP))
        h, s = [], []
        for p in ps:
            hr, sr = [], []
            for t in ts:
                # null where the point is not superheated vapour (liquid or two-phase region)
                try:
                    if p < p_crit:
                        t_sat = CP.PropsSI('T', 'P', p * 1e5, 'Q', 1, fluid) - 273.15
                        if t < t_sat:
                            hr.append(None)
                            sr.append(None)
                            continue
                    hr.append(r(CP.PropsSI('H', 'T', t + 273.15, 'P', p * 1e5, fluid) / 1e3, 3))
                    sr.append(r(CP.PropsSI('S', 'T', t + 273.15, 'P', p * 1e5, fluid) / 1e3, 5))
                except ValueError:
                    hr.append(None)
                    sr.append(None)
            h.append(hr)
            s.append(sr)
        data = {
            'fluid': fluid,
            'source': f'CoolProp {CoolProp.__version__}',
            'tCrit': r(t_crit, 2),
            'pCrit': r(p_crit, 3),
            'sat': sat,
            'vapour': {'p': ps, 't': ts, 'h': h, 's': s},
        }
        path = os.path.join(OUT, f'{fluid}.json')
        with open(path, 'w') as f:
            json.dump(data, f, separators=(',', ':'))
            f.write('\n')
        print(path, os.path.getsize(path), 'bytes')


if __name__ == '__main__':
    main()
