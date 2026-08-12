'use strict';
/**
 * Decides which `.qdocconf` governs a given source file, and turns it into the
 * settings the preview needs: macros, image directories, example directories and
 * preprocessor defines.
 *
 * Association strategy, cheapest test first:
 *
 *   1. Walk up from the file. At each ancestor directory, collect indexed
 *      `.qdocconf` files that live underneath it. The first level that yields
 *      candidates wins, which maps a source in `qtbase/src/corelib/text/` onto
 *      `qtbase/src/corelib/doc/qtcore.qdocconf` without parsing anything.
 *   2. When that level offers several candidates, parse them and prefer the one
 *      whose `sourcedirs` or `headerdirs` actually contains the file, choosing
 *      the longest matching directory.
 *
 * Parsed configurations are cached and invalidated by modification time, so
 * editing a `.qdocconf` is picked up without a restart.
 */

const fs = require('fs');
const path = require('path');
const { parseConfig } = require('./confParser');
const { buildMacroTable } = require('../doc/macros');
const { findExampleImageDirs } = require('../doc/quoter');
const { isUnderPath, samePath } = require('../extension-helpers');

class ConfResolver {
    /** @param {import('./confIndex').ConfIndex} index */
    constructor(index) {
        this.index = index;
        /** @type {Map<string, {config: any, macros: Map<string,any>, stamps: Map<string,number>}>} */
        this.parsed = new Map();
        /** @type {Map<string, string|null>} document path -> conf path */
        this.association = new Map();
    }

    clearCaches() {
        this.parsed.clear();
        this.association.clear();
    }

    /**
     * @param {import('vscode').Uri} uri document being previewed
     * @param {object} settings resolved `qdocPreview.*` settings
     * @returns {Promise<{confPath: string|null, context: object}>}
     */
    async contextFor(uri, settings) {
        const { conf: confPath, claimed } = await this.findConfig(uri, settings);
        if (!confPath) {
            return {
                confPath: null,
                context: {
                    // Nothing declares this file, so nothing can be judged against a
                    // module's search paths; see `CONFIG_DERIVED_RULES`.
                    confClaimsFile: false,
                    macros: new Map(),
                    imageDirs: [],
                    exampleDirs: [],
                    exampleImageDirs: [],
                    imageSearchDirs: [],
                    extraImageFiles: [],
                    sourceDirs: [],
                    defines: new Set(),
                    tabSize: 8,
                    // No configuration, so nothing silences a warning and nothing
                    // declares a language. Reading the pattern from `config` here threw
                    // a ReferenceError — it is not bound until after this branch.
                    spurious: null,
                    codeLanguages: new Set(),
                    reportMissingAltTextForImages: false,
                    documentationInHeaders: false,
                    problems: [],
                },
            };
        }
        const entry = this.parseCached(confPath, settings);
        const config = entry.config;
        const imageDirs = config.pathList('imagedirs');
        const exampleDirs = config.pathList('exampledirs');

        // QDoc gives its FileResolver a single root set: exampledirs, imagedirs, and
        // every `<example>/doc/images` directory found beneath exampledirs. That last
        // group is what makes `\image` work inside an example's documentation, since
        // a module's `imagedirs` never lists it. Computed once per configuration.
        if (!entry.exampleImageDirs) {
            entry.exampleImageDirs = findExampleImageDirs(exampleDirs);
        }
        // Basename lookups, hits and misses both: a page of unresolvable
        // `\snippet` names re-walked every search root on every render. Lives on
        // the entry so `clearCaches()` and an edited `.qdocconf` invalidate it.
        if (!entry.fileSearchCache) {
            entry.fileSearchCache = new Map();
        }

        return {
            confPath,
            context: {
                // False when this configuration was only the nearest one by layout.
                confClaimsFile: claimed,
                macros: entry.macros,
                imageDirs,
                exampleDirs,
                exampleImageDirs: entry.exampleImageDirs,
                fileSearchCache: entry.fileSearchCache,
                // Order: the module's own images first, then example images, then the
                // example trees themselves.
                imageSearchDirs: [...imageDirs, ...entry.exampleImageDirs, ...exampleDirs],
                // Pictures the build copies into the output wholesale, which is the
                // only way a `\youtube` thumbnail is reachable: qtdoc keeps its
                // thumbnails beside the configuration, in no `imagedirs` root. Kept
                // apart from `imageSearchDirs` on purpose — adding those directories
                // to the `\image` search would resolve images QDoc would not.
                extraImageFiles: config.fileList('HTML.extraimages'),
                sourceDirs: config.pathList('sourcedirs'),
                defines: new Set(
                    config
                        .values('defines')
                        .flatMap((v) => v.split(/\s+/))
                        .filter(Boolean)
                        .map((v) => v.split('=')[0])
                ),
                tabSize: config.int('tabsize', 8),
                // `\code` language validation is only possible when the configuration
                // says which languages are accepted.
                // Patterns the build uses to silence warnings; kept so they can be
                // marked rather than hidden.
                spurious: config.spuriousPattern(),
                codeLanguages: new Set(
                    config
                        .values('codelanguages')
                        .flatMap((v) => v.split(/[\s,]+/))
                        .filter(Boolean)
                        .map((v) => v.toLowerCase())
                ),
                // QDoc's own missing-alt-text check is opt-in per module.
                reportMissingAltTextForImages: config.bool('reportmissingalttextforimages', false),
                // QDoc reads documentation comments out of headers only when asked to;
                // otherwise headers are parsed for declarations alone, and anything
                // documented in one is silently ignored.
                documentationInHeaders: config.bool('documentationinheaders', false),
                project: config.value('project', path.basename(confPath, '.qdocconf')),
                // Directories named but absent are reported alongside parse problems.
                problems: [
                    ...config.problems,
                    ...config.missingPaths([
                        'imagedirs',
                        'exampledirs',
                        'sourcedirs',
                        'headerdirs',
                    ]),
                ],
            },
        };
    }

    /**
     * Parses `confPath`, reusing the previous result while every file it read is
     * unchanged.
     */
    /** The `$VAR` values the settings supply, with plausible derived defaults. */
    resolveVariables(settings) {
        const variables = Object.assign({}, settings.configVars || {});
        if (settings.qtInstallDocs) variables.QT_INSTALL_DOCS = settings.qtInstallDocs;
        // Supply plausible defaults so Qt's global configs resolve even when the
        // user has not filled in every build variable.
        if (variables.QT_VERSION && !variables.QT_VER) {
            variables.QT_VER = variables.QT_VERSION.split('.').slice(0, 2).join('.');
        }
        if (variables.QT_VERSION && !variables.QT_VERSION_TAG) {
            variables.QT_VERSION_TAG = variables.QT_VERSION.replace(/\./g, '');
        }
        return variables;
    }

    /**
     * Parses `confPath` fresh, optionally reading the root file's text through
     * `readFile` so an unsaved editor buffer can be linted. Never stored in the
     * cache: a buffer-based parse under this path would carry disk-matching
     * mtime stamps and silently serve every source-file lint until save.
     */
    parseStandalone(confPath, settings, readFile) {
        return parseConfig(confPath, { variables: this.resolveVariables(settings), readFile });
    }

    parseCached(confPath, settings) {
        const cached = this.parsed.get(confPath);
        if (cached && this.stampsMatch(cached.stamps)) return cached;

        const config = parseConfig(confPath, { variables: this.resolveVariables(settings) });
        const stamps = new Map();
        for (const file of config.files) stamps.set(file, mtimeOf(file));

        const entry = { config, macros: buildMacroTable(config, 'HTML'), stamps };
        this.parsed.set(confPath, entry);
        return entry;
    }

    stampsMatch(stamps) {
        for (const [file, stamp] of stamps) {
            if (mtimeOf(file) !== stamp) return false;
        }
        return true;
    }

    /**
     * @param {import('vscode').Uri} uri
     * @returns {Promise<{conf: string|null, claimed: boolean}>} `claimed` says whether
     *   the configuration declares the file or was merely the nearest one by layout
     */
    async findConfig(uri, settings) {
        const filePath = uri.fsPath;
        if (this.association.has(filePath)) return this.association.get(filePath);

        const candidates = await this.index.configsFor(uri);
        const chosen = candidates.length
            ? this.pick(filePath, candidates, settings)
            : { conf: null, claimed: false };
        this.association.set(filePath, chosen);
        return chosen;
    }

    /**
     * The configuration already chosen for `filePath`, without resolving one.
     *
     * Callers that only want to know whether a file they have *already* linted is
     * affected by something use this: resolving would parse configurations to answer
     * a question about work that has not been done yet.
     *
     * @returns {string|null|undefined} undefined when no answer is cached
     */
    associatedConf(filePath) {
        const entry = this.association.get(filePath);
        return entry === undefined ? undefined : entry.conf;
    }

    /**
     * Whether the parse behind `confPath` read `filePath` — the configuration itself
     * or anything it pulled in with `include()`.
     *
     * `stamps` is keyed by every file the parse touched, so an edit to one of Qt's
     * global files is recognised here exactly as an edit to the module's own
     * configuration is.
     */
    dependsOn(confPath, filePath) {
        if (samePath(confPath, filePath)) return true;
        const entry = this.parsed.get(confPath);
        if (!entry) return false;
        for (const file of entry.stamps.keys()) {
            if (samePath(file, filePath)) return true;
        }
        return false;
    }

    /**
     * Chooses the configuration that governs `filePath`.
     *
     * Which conf *declares* the file is the authoritative answer, but parsing every
     * candidate to find out is wasteful, so proximity comes first:
     *
     *   1. Walk up to the nearest ancestor holding any candidate, and check whether
     *      one of those declares the file. This is the common case and costs one or
     *      two parses.
     *   2. Otherwise widen to every conf in the workspace folder. A module may
     *      reach sideways into another directory — `qtqmlmodels.qdocconf` adds
     *      `../../labs/models` — so proximity alone would pick the wrong conf and
     *      leave snippets and images unresolvable.
     *   3. Fall back to the nearest candidate by layout when nothing claims it.
     *
     * Parsed configurations are cached, so the wider sweep is paid once.
     *
     * Case 3 is a guess, and the caller is told so: no build reads a file no
     * configuration declares, so the guessed configuration's search paths cannot be
     * used to judge it. See `CONFIG_DERIVED_RULES`.
     *
     * @param {string} filePath
     * @param {string[]} candidates every conf in the workspace folder
     * @param {object} [settings]
     * @returns {{conf: string|null, claimed: boolean}}
     */
    pick(filePath, candidates, settings) {
        let dir = path.dirname(filePath);
        const root = path.parse(dir).root;
        let nearest = null;

        while (true) {
            const level = candidates.filter((c) => isUnderPath(dir, c));
            if (level.length) {
                const claimed = this.verifyBySourceDirs(filePath, level, settings);
                if (claimed) return { conf: claimed, claimed: true };
                if (!nearest) nearest = level.length === 1 ? level[0] : preferByLayout(level, dir);
            }
            if (dir === root) break;
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }

        // Nothing nearby declares the file; ask every configuration in the folder.
        const wider = this.verifyBySourceDirs(filePath, candidates, settings);
        if (wider) return { conf: wider, claimed: true };

        return { conf: nearest, claimed: false };
    }

    /**
     * Parses each candidate and returns the one whose `sourcedirs` / `headerdirs`
     * most specifically contains `filePath`.
     */
    verifyBySourceDirs(filePath, candidates, settings) {
        // The same settings must be used as for rendering: `parseCached` keys on the
        // path alone, so parsing here with empty variables would poison the cache
        // and silently strip the macros from the configuration used later.
        const resolved = settings || { configVars: {}, qtInstallDocs: '' };
        let best = null;
        let bestLength = -1;
        for (const conf of candidates) {
            let config;
            try {
                config = this.parseCached(conf, resolved).config;
            } catch {
                continue;
            }
            const specificity = configClaimsFile(config, filePath);
            if (specificity > bestLength) {
                bestLength = specificity;
                best = conf;
            }
        }
        return best;
    }
}

/**
 * How specifically a configuration declares `filePath`, or -1 if it does not.
 *
 * "Declares" is what QDoc means by it: the file lies under one of the directories
 * the configuration reads, or is named outright in `sources` or `headers`. A file no
 * configuration declares is never parsed by a build, so nothing can be said about
 * it — which is what `confClaimsFile` on the render context records.
 *
 * The number is a specificity, so the most deeply nested match wins between two
 * configurations that both contain the file.
 */
function configClaimsFile(config, filePath) {
    // A configuration that disowns the file cannot be the right one, even if one of
    // its directories happens to contain it.
    if (config.excludes(filePath)) return -1;

    let best = -1;
    const dirs = [
        ...config.pathList('sourcedirs'),
        ...config.pathList('headerdirs'),
        ...config.pathList('exampledirs'),
    ];
    for (const dir of dirs) {
        // Case-folding containment: `uri.fsPath` lowercases the drive letter while a
        // resolved absolute `sourcedirs` entry keeps its written case, so a plain
        // startsWith misses on Windows.
        const specificity = dir.length + 1;
        if (isUnderPath(dir, filePath) && specificity > best) best = specificity;
    }
    // A file listed explicitly in `sources` or `headers` also counts.
    for (const key of ['sources', 'headers']) {
        for (const entry of config.vars.get(key) || []) {
            const abs = path.resolve(entry.dir, entry.value);
            if (samePath(abs, filePath) && filePath.length > best) best = filePath.length;
        }
    }
    return best;
}

/**
 * Tie-breaker when several confs sit at the same level and none claims the file:
 * prefer one in a `doc/` directory, then the shortest name, which favours
 * `qtcore.qdocconf` over `qtcore-project.qdocconf`-style helpers.
 */
function preferByLayout(candidates, dir) {
    const scored = candidates
        .map((conf) => {
            let score = 0;
            const rel = path.relative(dir, conf);
            if (/(^|[\\/])doc[\\/]/.test(rel)) score -= 10;
            if (/config[\\/]/.test(rel)) score += 5;
            score += rel.split(path.sep).length;
            score += path.basename(conf).length / 100;
            return { conf, score };
        })
        .sort((a, b) => a.score - b.score);
    return scored.length ? scored[0].conf : null;
}

function mtimeOf(file) {
    try {
        return fs.statSync(file).mtimeMs;
    } catch {
        return -1;
    }
}

module.exports = { ConfResolver, configClaimsFile };
