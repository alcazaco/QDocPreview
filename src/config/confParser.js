'use strict';
/**
 * Parser for QDoc `.qdocconf` configuration files.
 *
 * The grammar mirrors `Config::load()` in qttools/src/qdoc/qdoc/src/qdoc/config.cpp:
 *
 *   - `#` starts a comment that runs to the end of the line.
 *   - `include(path)` recursively loads another file. `$VAR` is substituted in
 *     the path; braces are not accepted there.
 *   - `key = value...` replaces a variable, `key += value...` appends to it.
 *   - Keys may use brace expansion, so `{sourcedirs,headerdirs} += ..` assigns
 *     to both variables.
 *   - Right-hand sides are whitespace-separated words. Double quotes group a
 *     word, a trailing backslash continues the line, `\a\b\f\n\r\t\v` and octal
 *     escapes are recognised, `$VAR` appends an external value and `${VAR}`
 *     splices one into the stream for further processing.
 *
 * QDoc calls `QDir::setCurrent()` for each file it loads, so a relative path in
 * a variable resolves against the directory of the file that declared it, not
 * against the top-level configuration. Every parsed value therefore records its
 * own base directory.
 *
 * Where QDoc calls `Location::fatal()` this parser records a problem and skips
 * to the next line: a preview is more useful than an abort.
 */

const fs = require('fs');
const path = require('path');
const { isUnderPath, samePath } = require('../extension-helpers');
const { checkConfig } = require('./confVars');

const MAX_INCLUDE_DEPTH = 20;

/**
 * Ceiling on `${VAR}` splices per file. QDoc re-tokenises the inserted text
 * (`text.insert(i, ...)` in `Config::load()`), so a value that contains its own
 * reference grows the input forever — QDoc would hang on it too, but a preview
 * must not. Real files use a handful of splices; past the cap the value is
 * appended un-tokenised instead.
 */
const MAX_VALUE_SPLICES = 1000;

/**
 * Marks a `$key` reference whose value is not known yet, so it can be resolved
 * once every file has been read. A unit separator cannot occur in a configuration
 * value; the macro tokenizer uses \x01..\x07, which this stays clear of.
 */
const PENDING = '\x1f';

/**
 * Variables the documentation build supplies that a preview cannot know, with the
 * empty value they take until someone fills them in.
 *
 * Every one is set by `qt_internal_add_docs()` in `QtDocsHelpers.cmake` — either in
 * the environment or as a `-D` define — and this is the complete list Qt's own
 * `.qdocconf` files reference. Defining them as empty rather than leaving them
 * undefined means nothing is reported about them, which is the point: an undefined
 * `BUILDDIR` says nothing a documentation writer can act on, and the Apple platform
 * versions are computed by CMake from the installed SDK, so no checkout can supply
 * them either.
 *
 * They are also the default of `qdocPreview.configVars`, so the settings UI lists
 * them and a real value can be dropped in. The extension merges this table *under*
 * whatever the user sets: VS Code replaces an object setting wholesale rather than
 * merging it, so without this, filling in one variable would make all the others
 * start complaining again.
 *
 * `QT_INSTALL_DOCS` is deliberately absent. It carries Qt's global macros, so its
 * absence changes what is rendered, and `qdocPreview.qtInstallDocs` supplies it.
 */
const BUILD_VARIABLES = {
    // Where a build would put generated sources and output. A preview has neither.
    BUILDDIR: '',
    QDOC_PROJECT_ROOT: '',
    // Qt's version. QT_VER and QT_VERSION_TAG are derived from QT_VERSION when only
    // that one is given; see confResolver.
    QT_VERSION: '',
    QT_VER: '',
    QT_VERSION_TAG: '',
    // Apple platform requirements, behind qtdoc's \macOSMinVersion and friends.
    QT_SUPPORTED_MIN_MACOS_SDK_VERSION: '',
    QT_SUPPORTED_MIN_MACOS_XCODE_VERSION: '',
    QT_SUPPORTED_MIN_MACOS_VERSION: '',
    QT_SUPPORTED_MAX_MACOS_VERSION_TESTED: '',
    QT_SUPPORTED_MIN_IOS_SDK_VERSION: '',
    QT_SUPPORTED_MIN_IOS_XCODE_VERSION: '',
    QT_SUPPORTED_MIN_IOS_VERSION: '',
    QT_SUPPORTED_MAX_IOS_VERSION_TESTED: '',
    QT_SUPPORTED_MIN_VISIONOS_SDK_VERSION: '',
    QT_SUPPORTED_MIN_VISIONOS_XCODE_VERSION: '',
    QT_SUPPORTED_MIN_VISIONOS_VERSION: '',
    QT_SUPPORTED_MAX_VISIONOS_VERSION_TESTED: '',
};

/**
 * The name filters QDoc scans a `sourcedirs` or `headerdirs` tree with when the
 * configuration names none itself.
 *
 * Not "everything": QDoc loads `config/defaults.qdocconf` out of its own resources
 * before any user file (`Config::load`), and these are the two lines it sets there,
 * copied verbatim. A module that says nothing about extensions still gets them, so
 * a preview that defaulted to every file would read files no build ever parses.
 */
const FILEEXTENSION_DEFAULTS = {
    sources: '*.c++ *.cc *.cpp *.cxx *.mm *.qml *.qdoc',
    headers: '*.ch *.h *.h++ *.hh *.hpp *.hxx',
};

/** Characters QDoc accepts in a variable name (`Config::isMetaKeyChar`). */
function isMetaKeyChar(ch) {
    return ch !== undefined && /[0-9A-Za-z_.{},]/.test(ch);
}

function isSpace(ch) {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\v' || ch === '\f';
}

/**
 * Expands `a{b,c}d` into `abd`, `acd`. QDoc supports this for variable names so
 * that one line can assign to several related variables.
 */
function expandKey(key) {
    const open = key.indexOf('{');
    if (open === -1) return [key];
    let depth = 0;
    let close = -1;
    for (let i = open; i < key.length; i++) {
        if (key[i] === '{') depth++;
        else if (key[i] === '}') {
            depth--;
            if (depth === 0) {
                close = i;
                break;
            }
        }
    }
    if (close === -1) return [key];
    const prefix = key.slice(0, open);
    const suffix = key.slice(close + 1);
    const out = [];
    for (const part of splitTopLevel(key.slice(open + 1, close))) {
        out.push(...expandKey(prefix + part + suffix));
    }
    return out;
}

function splitTopLevel(text) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of text) {
        if (ch === '{') {
            depth++;
            current += ch;
        } else if (ch === '}') {
            depth--;
            current += ch;
        } else if (ch === ',' && depth === 0) {
            parts.push(current);
            current = '';
        } else current += ch;
    }
    parts.push(current);
    return parts;
}

/**
 * A parsed configuration: variable name -> ordered list of values, each tagged
 * with the directory it resolves against.
 */
class QdocConfig {
    constructor(rootFile) {
        this.rootFile = rootFile;
        /** @type {Map<string, Array<{value: string, dir: string, file: string, line: number}>>} */
        this.vars = new Map();
        /** @type {string[]} every file read, so callers can watch them */
        this.files = [];
        /** @type {Array<{message: string, file: string, line: number}>} */
        this.problems = [];
        /**
         * Keys whose value was built from a `$variable`, mapped to the variables it
         * named, whatever they expanded to.
         *
         * A value that came from a variable may legitimately be empty here — the
         * build supplies these and a preview cannot — so an empty result must not be
         * read as "never declared". The key is **defined**; only its value is
         * missing. `buildMacroTable()` uses this to keep such a macro rather than
         * reporting every use of it as unknown, and the names let the preview say
         * which variable would fill it in.
         *
         * @type {Map<string, string[]>}
         */
        this.expandedIn = new Map();
        /**
         * Every name referenced as `$name`/`${name}` in a value or an `include()`
         * line. A key defined only to be expanded elsewhere is a legitimate custom
         * variable — qtbase's `componenturl` is one — so the unknown-variable
         * check accepts anything named here. Expansion order does not matter in a
         * qdocconf, so the reference may precede the definition.
         * @type {Set<string>}
         */
        this.referencedVars = new Set();
        /**
         * Where each key was last assigned, for problems about keys whose entry
         * list is empty (`key =` with no value stores no entries).
         * @type {Map<string, {file: string, line: number}>}
         */
        this.keyLocations = new Map();
    }

    set(key, values, replace) {
        if (replace || !this.vars.has(key)) this.vars.set(key, values.slice());
        else this.vars.get(key).push(...values);
    }

    /** Raw string values for `key`, in declaration order. */
    values(key) {
        const entries = this.vars.get(key);
        return entries ? entries.map((e) => e.value) : [];
    }

    /**
     * `key` as a single string, or `fallback` when it was never declared.
     *
     * Every value of the key is concatenated, the way `ConfigVar::asString()` does,
     * with a space inserted only when what has accumulated so far does not already
     * end in a newline. Reading the *last* value instead truncated every variable
     * written as several quoted segments: `macro.youtube.HTML` came out as its
     * closing `</div>\n` alone, and `project = Qt GUI` as `GUI`.
     *
     * The space-unless-newline rule is not cosmetic. It is what separates
     * `<img src="images/\1.jpg"` from the `title="..."` on the segment after it,
     * while leaving the segments that end in `\n` joined without one.
     *
     * `asStringList()` — `values()` here — does not concatenate, which is why the
     * path and file accessors below still walk the entries one by one.
     */
    value(key, fallback) {
        const entries = this.vars.get(key);
        if (!entries || entries.length === 0) return fallback;
        let result = '';
        for (const entry of entries) {
            if (result !== '' && !result.endsWith('\n')) result += ' ';
            result += entry.value;
        }
        return result;
    }

    /**
     * `value(key)` interpreted as a boolean, the way QDoc does.
     *
     * `ConfigVar::asBool()` is `QVariant(asString()).toBool()`, which is false only for
     * an empty string, `0` and `false`, and true for everything else — which is why
     * QDoc's own test configurations can write `documentationinheaders = indeed` and
     * have it work. Accepting only `true` and `1` rejected those, and treating the
     * empty string as true had the sense of `foo =` backwards.
     */
    bool(key, fallback = false) {
        const raw = this.value(key);
        if (raw === undefined) return fallback;
        const text = String(raw).trim().toLowerCase();
        return text !== '' && text !== '0' && text !== 'false';
    }

    /** `value(key)` interpreted as an integer. */
    int(key, fallback) {
        const raw = this.value(key);
        const n = Number.parseInt(raw, 10);
        return Number.isFinite(n) ? n : fallback;
    }

    /**
     * Absolute directories for a path-valued variable such as `imagedirs`. Each
     * value resolves against the directory of the file that declared it.
     * Non-existent paths are dropped, matching `Config::getCanonicalPathList()`.
     */
    pathList(key, { mustExist = true } = {}) {
        const out = [];
        for (const entry of this.vars.get(key) || []) {
            const raw = entry.value.trim();
            if (!raw) continue;
            const abs = path.resolve(entry.dir, raw);
            if (mustExist) {
                try {
                    if (!fs.statSync(abs).isDirectory()) continue;
                } catch {
                    continue;
                }
            }
            if (!out.includes(abs)) out.push(abs);
        }
        return out;
    }

    /**
     * Absolute paths for a variable naming files rather than directories, such as
     * `excludefiles`. Unlike `pathList` nothing has to exist, because a pattern may
     * contain wildcards.
     */
    fileList(key) {
        const out = [];
        for (const entry of this.vars.get(key) || []) {
            const raw = entry.value.trim();
            if (!raw) continue;
            const abs = path.resolve(entry.dir, raw);
            if (!out.includes(abs)) out.push(abs);
        }
        return out;
    }

    /**
     * The wildcard name filters a build scans a `sourcedirs` / `headerdirs` tree
     * with — `<kind>.fileextensions`, read by `Config::getAllFiles()` and handed to
     * `QDir::setNameFilters()`.
     *
     * `value()` is what does the work: it concatenates the entries the way
     * `ConfigVar::asString()` does, so both spellings Qt uses come out right — the
     * quoted single string `"*.cpp *.qdoc"`, and a `+=` chain with line
     * continuations. Falls back to what QDoc's own defaults set; see
     * `FILEEXTENSION_DEFAULTS`.
     *
     * There is deliberately no `examples` kind: `Config::getExampleQdocFiles()`
     * hardcodes `*.qdoc` and never reads `examples.fileextensions`, so offering one
     * here would invite the wrong call.
     *
     * @param {'sources'|'headers'} kind
     * @returns {string[]} patterns, e.g. `['*.cpp', '*.qdoc']`
     */
    nameFilters(kind) {
        const raw = this.value(`${kind}.fileextensions`, FILEEXTENSION_DEFAULTS[kind] || '');
        return String(raw).split(/\s+/).filter(Boolean);
    }

    /**
     * True when this configuration explicitly disowns `filePath`, through
     * `excludefiles` or `excludedirs`.
     *
     * Qt uses this to hand a shared example to the right module: `qtcore.qdocconf`
     * lists `examples/widgets/tools` in `exampledirs` but excludes
     * `customcompleter.qdoc`, which belongs to Qt Widgets. Mirrors
     * `Config::isFileExcluded()`, wildcards included.
     */
    excludes(filePath) {
        for (const pattern of this.fileList('excludefiles')) {
            if (pattern.includes('*') || pattern.includes('?')) {
                if (wildcardMatches(pattern, filePath)) return true;
            } else if (samePath(pattern, filePath)) {
                return true;
            }
        }
        for (const dir of this.pathList('excludedirs')) {
            if (isUnderPath(dir, filePath)) return true;
        }
        return false;
    }

    /**
     * Reports path-valued entries that do not exist, as `getCanonicalPathList()` does
     * with its Validate flag ("Cannot find file or directory"). These are usually
     * typos or directories left behind by a rename, and they silently cost you every
     * image or snippet underneath.
     *
     * @param {string[]} keys variables to check
     * @returns {Array<{message: string, file: string, line: number}>}
     */
    missingPaths(keys) {
        const problems = [];
        for (const key of keys) {
            for (const entry of this.vars.get(key) || []) {
                const raw = entry.value.trim();
                // A glob is resolved later by the caller, so it cannot be checked here.
                if (!raw || raw.includes('*') || raw.includes('?')) continue;
                const abs = path.resolve(entry.dir, raw);
                try {
                    fs.statSync(abs);
                } catch {
                    problems.push({
                        message: `Cannot find file or directory: ${raw}`,
                        file: entry.file,
                        line: entry.line,
                    });
                }
            }
        }
        return problems;
    }

    /**
     * The `spurious` patterns, combined the way `Config::getRegExp()` does: each
     * entry becomes one alternative, and a warning is suppressed when a pattern
     * matches its message in full.
     *
     * Qt's `disabledwarnings.qdocconf` silences `Missing comma`, `Redundant link to
     * self`, `No such template parameter` and others. QDocPreview reads the list but
     * still shows those warnings, marking them as silenced by the build rather than
     * dropping them: the point is documentation in good order, not a quiet log.
     *
     * @returns {RegExp|null}
     */
    spuriousPattern() {
        const patterns = this.values('spurious').filter(Boolean);
        if (!patterns.length) return null;
        try {
            return new RegExp(patterns.map((p) => `(?:${p})`).join('|'));
        } catch {
            return null; // an unusable pattern must not break linting
        }
    }

    /** Variable names beginning with `prefix`. */
    keysWithPrefix(prefix) {
        const out = [];
        for (const key of this.vars.keys()) if (key.startsWith(prefix)) out.push(key);
        return out;
    }
}

/**
 * Reads and parses `rootFile` plus everything it includes.
 *
 * @param {string} rootFile absolute path to a `.qdocconf`
 * @param {object} [options]
 * @param {Record<string,string>} [options.variables] values for `$VAR` substitution
 * @param {(p: string) => string} [options.readFile] override, for tests
 * @returns {QdocConfig}
 */
function parseConfig(rootFile, options = {}) {
    const variables = options.variables || {};
    const readFile = options.readFile || ((p) => fs.readFileSync(p, 'utf8'));
    const config = new QdocConfig(rootFile);
    const loading = new Set();

    /**
     * A variable's value: what the caller supplied, then the environment as QDoc's
     * `qgetenv()` does, then empty for the ones only a build can supply.
     *
     * The build-supplied table comes last on purpose. Someone who has `BUILDDIR`
     * exported should get their value, not the empty stand-in.
     */
    function lookup(name) {
        if (Object.prototype.hasOwnProperty.call(variables, name)) return String(variables[name]);
        if (process.env[name] !== undefined) return process.env[name];
        if (Object.prototype.hasOwnProperty.call(BUILD_VARIABLES, name)) return BUILD_VARIABLES[name];
        return undefined;
    }

    function load(file, depth, includedFrom, includedFromLine) {
        const resolved = path.resolve(file);
        if (depth > MAX_INCLUDE_DEPTH) {
            config.problems.push({ message: 'Too many nested includes', file: resolved, line: 0 });
            return;
        }
        // Guard against include cycles. A diamond is fine and re-reading a file
        // is meaningful in qdocconf (later assignments win), so only refuse a
        // file that is already on the current include stack.
        if (loading.has(resolved)) return;

        let text;
        try {
            // QDoc opens configurations with QFile::Text, so its tokenizer never
            // sees a CRLF; without this, the `\r` of a Windows checkout is
            // whitespace that nothing skips, and the value loop below never
            // advances past it.
            text = readFile(resolved).replace(/\r\n/g, '\n');
        } catch {
            config.problems.push({
                message:
                    `Cannot open '${resolved}'` +
                    (includedFrom ? ` included from '${path.basename(includedFrom)}'` : ''),
                file: includedFrom || resolved,
                // The offending line is the `include(...)` that named the file, so a
                // diagnostic on it is navigable.
                line: includedFromLine || 0,
            });
            return;
        }

        loading.add(resolved);
        if (!config.files.includes(resolved)) config.files.push(resolved);
        parseText(text, resolved, path.dirname(resolved), depth);
        loading.delete(resolved);
    }

    /**
     * Tokenises one configuration file. `buf` is rebound when `${VAR}` splices
     * text in, so its length is read fresh on every access.
     */
    function parseText(initialText, file, baseDir, depth) {
        let buf = initialText;
        let i = 0;
        let line = 1;
        let splices = 0;

        // Every whitespace but the newline, as QDoc's SKIP_SPACES has it — a lone
        // `\r`, `\v` or `\f` must advance the cursor, or the value loop sits on it.
        const skipSpaces = () => {
            while (i < buf.length && isSpace(buf[i]) && buf[i] !== '\n') i++;
        };
        const skipToEol = () => {
            while (i < buf.length && buf[i] !== '\n') i++;
        };

        while (i < buf.length) {
            const ch = buf[i];
            if (isSpace(ch)) {
                if (ch === '\n') line++;
                i++;
                continue;
            }
            if (ch === '#') {
                skipToEol();
                continue;
            }
            if (!isMetaKeyChar(ch)) {
                config.problems.push({
                    message: `Unexpected character '${ch}' at beginning of line`,
                    file,
                    line,
                });
                skipToEol();
                continue;
            }

            const keyLine = line;
            let rawKey = '';
            while (i < buf.length && isMetaKeyChar(buf[i])) rawKey += buf[i++];
            skipSpaces();

            if (rawKey === 'include') {
                if (buf[i] !== '(') {
                    config.problems.push({ message: 'Bad include syntax', file, line: keyLine });
                    skipToEol();
                    continue;
                }
                i++;
                skipSpaces();
                let target = '';
                let unresolved = null;
                while (i < buf.length && !isSpace(buf[i]) && buf[i] !== '#' && buf[i] !== ')') {
                    if (buf[i] === '$') {
                        i++;
                        let name = '';
                        while (i < buf.length && /[0-9A-Za-z_]/.test(buf[i])) name += buf[i++];
                        if (name) {
                            config.referencedVars.add(name);
                            const val = lookup(name);
                            if (val === undefined) unresolved = name;
                            else target += val;
                        }
                    } else target += buf[i++];
                }
                skipToEol();

                if (unresolved) {
                    config.problems.push({
                        message:
                            `Cannot resolve $${unresolved} in include(). ` +
                            (unresolved === 'QT_INSTALL_DOCS'
                                ? 'Set "qdocPreview.qtInstallDocs" so Qt’s global macros load.'
                                : 'Define it under "qdocPreview.configVars".'),
                        file,
                        line: keyLine,
                    });
                } else if (target) {
                    load(path.resolve(baseDir, target), depth + 1, file, keyLine);
                }
                continue;
            }

            let replace = true;
            if (buf[i] === '+') {
                replace = false;
                i++;
            }
            if (buf[i] !== '=') {
                config.problems.push({
                    message: `Expected '=' or '+=' after key '${rawKey}'`,
                    file,
                    line: keyLine,
                });
                skipToEol();
                continue;
            }
            i++;
            skipSpaces();

            /** @type {string[]} */
            const rhs = [];
            let word = '';
            let inQuote = false;
            // Whether any `$variable` fed this value, however it resolved.
            const usedVariables = [];
            // Set when a `$VAR` contributed to the current word, so an empty
            // result still counts as a value rather than being dropped.
            let produced = false;

            for (;;) {
                if (i >= buf.length) {
                    if (word || produced) rhs.push(word);
                    break;
                }
                const c = buf[i];

                if (c === '\\') {
                    i++;
                    const n = buf[i];
                    if (n === '\n' || (n === '\r' && buf[i + 1] === '\n')) {
                        line++;
                        i += n === '\r' ? 2 : 1;
                        skipSpaces();
                    } else if (n >= '1' && n <= '7') {
                        word += String.fromCharCode(Number(n));
                        i++;
                    } else {
                        const idx = 'abfnrtv'.indexOf(n);
                        if (idx !== -1) {
                            word += '\x07\b\f\n\r\t\v'[idx];
                            i++;
                        } else if (n !== undefined) {
                            word += n;
                            i++;
                        }
                    }
                } else if (isSpace(c) || c === '#') {
                    if (inQuote) {
                        if (c === '\n') {
                            config.problems.push({
                                message: 'Unterminated string',
                                file,
                                line: keyLine,
                            });
                            if (word || produced) rhs.push(word);
                            break;
                        }
                        word += c;
                        i++;
                    } else {
                        if (word || produced) {
                            rhs.push(word);
                            word = '';
                            produced = false;
                        }
                        if (c === '\n' || c === '#') break;
                        skipSpaces();
                    }
                } else if (c === '"') {
                    if (inQuote) {
                        if (word || produced) rhs.push(word);
                        word = '';
                        produced = false;
                    }
                    inQuote = !inQuote;
                    i++;
                } else if (c === '$') {
                    i++;
                    let braces = false;
                    if (buf[i] === '{') {
                        braces = true;
                        i++;
                    }
                    let name = '';
                    while (i < buf.length && /[0-9A-Za-z_]/.test(buf[i])) name += buf[i++];
                    if (braces) {
                        // `${VAR,delim}` overrides the list separator. The
                        // preview reads scalars, so the delimiter is skipped.
                        if (buf[i] === ',') i += 2;
                        if (buf[i] === '}') i++;
                    }
                    if (name) {
                        if (!usedVariables.includes(name)) usedVariables.push(name);
                        config.referencedVars.add(name);
                        const val = lookup(name);
                        if (val === undefined) {
                            // It may still be a key of this configuration, declared
                            // in a file not read yet: `Config::expandVariables()`
                            // runs once everything is loaded, so a reference may
                            // point forward. Leave a mark and settle it later.
                            produced = true;
                            word += PENDING + name + PENDING;
                        } else if (braces && splices < MAX_VALUE_SPLICES) {
                            // Splice the value in so it is parsed as input.
                            splices++;
                            buf = buf.slice(0, i) + val + buf.slice(i);
                        } else if (braces) {
                            if (splices === MAX_VALUE_SPLICES) {
                                splices++;
                                config.problems.push({
                                    message: `\${${name}} expanded too many times — recursive value?`,
                                    file,
                                    line: keyLine,
                                });
                            }
                            word += val;
                        } else {
                            word += val;
                        }
                    }
                } else {
                    if (!inQuote && c === '=') {
                        config.problems.push({ message: "Unexpected '='", file, line: keyLine });
                        skipToEol();
                        break;
                    }
                    word += c;
                    i++;
                }
            }

            for (const key of expandKey(rawKey)) {
                if (usedVariables.length) {
                    const seen = config.expandedIn.get(key) || [];
                    config.expandedIn.set(key, [...new Set([...seen, ...usedVariables])]);
                }
                config.keyLocations.set(key, { file, line: keyLine });
                config.set(
                    key,
                    rhs.map((v) => ({ value: v, dir: baseDir, file, line: keyLine })),
                    replace
                );
            }
        }
    }

    load(rootFile, 0, null);
    expandPending(config);
    checkConfig(config, { variables, buildVariables: BUILD_VARIABLES });
    return config;
}

/**
 * Resolves the `$key` references left marked during parsing, mirroring
 * `Config::expandVariables()`, which runs after every file has been read so a
 * reference may point at a key declared later.
 *
 * A reference nothing defines is a fatal error in QDoc. Here it becomes a problem
 * on the line that used it and an empty expansion, because the documentation build
 * supplies some of these on the command line and a preview never sees them.
 */
function expandPending(config) {
    const marked = new RegExp(`${PENDING}([^${PENDING}]*)${PENDING}`, 'g');
    for (const [key, entries] of config.vars) {
        for (const entry of entries) {
            if (!entry.value.includes(PENDING)) continue;
            const missing = [];
            entry.value = entry.value.replace(marked, (_, name) => {
                // Nested expansion is not allowed, so one pass is enough; strip any
                // mark the substituted text brings with it.
                const values = config.vars.get(name);
                if (!values) {
                    missing.push(name);
                    return '';
                }
                return values.map((v) => v.value).join('').split(PENDING).join('');
            });
            if (!missing.length) continue;
            config.problems.push({
                message:
                    `Environment or configuration variable '${missing.join("', '")}' undefined, ` +
                    `so '${key}' is incomplete. The documentation build supplies it; define it ` +
                    'under "qdocPreview.configVars".',
                file: entry.file,
                line: entry.line,
            });
        }
    }
}

/**
 * Wildcard match, as `Config::isFileExcluded()` applies it: the pattern goes
 * through `QRegularExpression::wildcardToRegularExpression` with
 * `UnanchoredWildcardConversion`, so it may match anywhere in the path, and a
 * wildcard never crosses a separator — `[^/\\]` on Windows, `[^/]` elsewhere.
 * QDoc compares case-sensitively even on Windows, but both its sides come from
 * one canonical walk; here they have different provenance (`uri.fsPath`
 * lowercases the drive letter, the pattern keeps the case the `.qdocconf`
 * wrote), so Windows folds case to reproduce QDoc's outcome.
 */
function wildcardMatches(pattern, filePath, windows = path.sep === '\\') {
    const wild = windows ? '[^/\\\\]' : '[^/]';
    const body = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, `${wild}*`)
        .replace(/\?/g, wild);
    try {
        return new RegExp(body, windows ? 'i' : '').test(filePath);
    } catch {
        return false;
    }
}

module.exports = {
    parseConfig,
    QdocConfig,
    expandKey,
    wildcardMatches,
    BUILD_VARIABLES,
    FILEEXTENSION_DEFAULTS,
};
