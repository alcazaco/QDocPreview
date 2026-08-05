'use strict';
/**
 * QDoc macro handling.
 *
 * A macro is declared in a `.qdocconf` as either
 *
 *   macro.nullptr      = "\\c{nullptr}"     # default definition, re-parsed as markup
 *   macro.BR.HTML      = "<br />"           # format definition, emitted raw
 *   macro.baseline.match = "..."            # regex post-filter
 *
 * QDoc mirrors this in `Doc::initialize()` (qdoc/src/qdoc/doc.cpp): the default
 * definition is substituted back into the input and re-parsed, while a
 * format-specific definition becomes raw output for that format. A macro may not
 * have both. Parameters are encoded as control characters \x01..\x07 by the
 * configuration tokenizer, and the parameter count is the highest index used
 * (`Config::numParams`).
 */

const MACRO_PREFIX = 'macro.';

/**
 * Highest parameter index referenced by a definition, mirroring
 * `Config::numParams()`.
 */
function numParams(def) {
    let max = 0;
    for (let i = 0; i < def.length; i++) {
        const c = def.charCodeAt(i);
        if (c > 0 && c < 8) max = Math.max(max, c);
    }
    return max;
}

/**
 * Builds the macro table from a parsed configuration.
 *
 * @param {import('../config/confParser').QdocConfig} config
 * @param {string} [format] output format whose definitions win, e.g. `HTML`
 * @returns {Map<string, {name: string, def: string, raw: string|null, match: string|null, params: number}>}
 */
function buildMacroTable(config, format = 'HTML') {
    /** @type {Map<string, any>} */
    const table = new Map();

    for (const key of config.keysWithPrefix(MACRO_PREFIX)) {
        const rest = key.slice(MACRO_PREFIX.length);
        if (!rest) continue;
        const dot = rest.indexOf('.');
        const name = dot === -1 ? rest : rest.slice(0, dot);
        const sub = dot === -1 ? null : rest.slice(dot + 1);
        if (!name) continue;

        let entry = table.get(name);
        if (!entry) {
            entry = { name, def: '', raw: null, match: null, params: 0 };
            table.set(name, entry);
        }
        const value = config.value(key, '');

        if (sub === null) entry.def = value;
        else if (sub === 'match') entry.match = value;
        else if (sub === format) entry.raw = value;
        // Definitions for other output formats (DocBook, ...) are ignored.
    }

    for (const entry of table.values()) {
        entry.params = Math.max(numParams(entry.def), numParams(entry.raw || ''));
    }

    // QDoc only registers a macro that has at least one definition:
    // `Doc::initialize()` leaves numParams at -1 when every definition is empty and
    // skips the insert. The exception is a definition built from a variable, such as
    // `macro.iOSMinVersion = $QT_SUPPORTED_MIN_IOS_VERSION` in qtdoc, which the build
    // passes in with `-D`. QDoc never meets an empty one, because an undefined
    // variable aborts the run; a preview has no such value and must carry on. The
    // macro is kept and expands to nothing, since dropping it would report every use
    // as an unknown command — a complaint about the writer's markup, when the markup
    // is fine and only the build's value is missing.
    for (const [name, entry] of [...table]) {
        if (entry.def || entry.raw !== null) continue;
        if (config.expandedIn && config.expandedIn.has(MACRO_PREFIX + name)) {
            // Defined, but with nothing in it: the value came from a variable only the
            // build has. The variable names let the preview say what is missing.
            entry.unresolved = true;
            entry.variables = config.expandedIn.get(MACRO_PREFIX + name) || [];
            continue;
        }
        table.delete(name);
    }
    return table;
}

/**
 * Applies a macro's `match` regex, concatenating capture groups across all
 * matches. Mirrors the tail of `DocParser::expandMacroToString()`.
 */
function applyMatch(text, matchExpr) {
    let re;
    try {
        re = new RegExp(matchExpr, 'g');
    } catch {
        return text; // an unusable pattern should not break the preview
    }
    let result = '';
    let found = false;
    for (const m of text.matchAll(re)) {
        found = true;
        if (m.length > 1) {
            for (let c = 1; c < m.length; c++) result += m[c] === undefined ? '' : m[c];
        } else {
            result += m[0];
        }
    }
    return found ? result : '';
}

/**
 * Substitutes `args` into a definition, replacing the \x01..\x07 placeholders.
 */
function substitute(def, args) {
    let out = '';
    for (let i = 0; i < def.length; i++) {
        const code = def.charCodeAt(i);
        if (code >= 1 && code <= 7) {
            out += code <= args.length ? args[code - 1] : '';
        } else {
            out += def[i];
        }
    }
    return out;
}

module.exports = { buildMacroTable, numParams, applyMatch, substitute, MACRO_PREFIX };
