'use strict';

/**
 * Translated object names. The key is the English name, `lib/names.json` holds the other languages.
 * Names ending in a phase or terminal suffix such as " L1", " L1-N" or " L1-L2" are translated by
 * their base name, so the suffix does not have to be listed for every phase.
 */

/** @type {Record<string, Record<string, string>>} */
const NAMES = require('./names.json');

/** Languages that ioBroker supports besides English. */
const LANGUAGES = ['de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

const SUFFIX = / (L\d(?:-(?:L\d|N))?)$/;

/**
 * Look up the translations of an English name.
 *
 * @param {string} en - English name
 * @returns {Record<string, string> | undefined} translations without English, if known
 */
function lookup(en) {
    if (NAMES[en]) {
        return NAMES[en];
    }
    const m = SUFFIX.exec(en);
    if (m) {
        const base = NAMES[en.slice(0, m.index)];
        if (base) {
            /** @type {Record<string, string>} */
            const out = {};
            for (const [lang, txt] of Object.entries(base)) {
                out[lang] = `${txt} ${m[1]}`;
            }
            return out;
        }
    }
    return undefined;
}

/**
 * Translate an English object name into all ioBroker languages.
 *
 * @param {ioBroker.StringOrTranslated} name - English name (or an already translated object)
 * @returns {ioBroker.StringOrTranslated} translated name, or the English text if no translation exists
 */
function translateName(name) {
    if (typeof name !== 'string') {
        return name;
    }
    const t = lookup(name);
    return t ? { en: name, ...t } : name;
}

module.exports = { translateName, lookup, LANGUAGES, NAMES };
