# Development

## Requirements

- Node.js 22 or newer
- `npm ci` installs all dependencies

## Commands

| Command                    | Purpose                                                             |
| -------------------------- | ------------------------------------------------------------------- |
| `npm run check`            | type check (TypeScript with JSDoc)                                  |
| `npm run lint`             | ESLint with `@iobroker/eslint-config`                               |
| `npm test`                 | package tests and unit tests                                        |
| `npm run test:integration` | starts a real js-controller with the adapter and a Modbus simulator |
| `npm run release minor`    | creates a release (see below)                                       |

## Object names and translations

State IDs stay German for compatibility with existing installations. The names are written in English in the code
and translated with `lib/names.json` (key = English name, values for de, ru, pt, nl, fr, it, es, pl, uk, zh-cn).
`lib/i18n.js` builds the multilingual `common.name`. When you add or change a name, add it to `lib/names.json`;
the unit test "Translations of object names" fails if a language is missing.

## Adding more models

1. Create a file in `lib/models/`. Common registers and mappings come from `midea-common.js`; with `extendModel()` you describe only the differences (capacity, backup heater stages, invalid addresses, additional or missing registers).
2. Add the model to `lib/models/index.js`.
3. Add it to the dropdown in `admin/jsonConfig.json`.

## Refrigerant tables

`lib/refrigerant.js` calculates the refrigerant cycle (condensing and evaporating temperature, superheat,
subcooling, enthalpies, cycle COP) from tables in `lib/refrigerants/<name>.json`. The tables are generated from
[CoolProp](http://www.coolprop.org/) and committed:

```bash
pip install CoolProp
python3 tools/generate-refrigerant-tables.py
```

Supported: R290 and R32. To add a refrigerant, add it to `REFRIGERANTS` in the script and to `LOADERS` in
`lib/refrigerant.js`, then add reference values to `test/refrigerant.js`. Each model names its refrigerant in
`refrigerant` and the registers of the sensors in `refrigerantSensors` (`lib/refrigerant-monitor.js` uses them). R32 is checked against CoolProp only, not against a real unit yet. The tables are excluded from Prettier (`.prettierignore`) to stay compact.

## Release

Releases are made with [`@alcalzone/release-script`](https://github.com/AlCalzone/release-script)
(configuration in `.releaseconfig.json`):

1. Describe every change in `README.md` under `### **WORK IN PROGRESS**`.
2. On a clean, up-to-date `main`: `npm run release patch|minor|major`.
   The script updates `package.json`, `io-package.json` (`version`, `common.news`) and the changelog, commits,
   tags and pushes.
3. The CI workflow creates the GitHub release from the changelog. There is no npm publishing yet.
