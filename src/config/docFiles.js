'use strict';
/**
 * Which files a documentation build would read.
 *
 * QDoc does not document a directory; it documents what its configuration names.
 * `main.cpp` builds the source list in three steps, and this module mirrors all
 * three:
 *
 *   1. `getAllFiles(headers, headerdirs)` — only when `documentationinheaders`.
 *   2. `getAllFiles(sources, sourcedirs)`.
 *   3. `getExampleQdocFiles()` — the `*.qdoc` files under `exampledirs`, and only
 *      those. This is why `exampledirs` cannot simply be left out: Qt keeps a good
 *      many `\example` pages there rather than under any `sourcedirs`.
 *
 * `getAllFiles()` is the explicit `sources` / `headers` entries plus a recursive
 * walk of each directory filtered by `<kind>.fileextensions`. Anything whose path
 * contains `doc/snippets` is then dropped (`main.cpp`), as is any `moc_`, `qrc_` or
 * `ui_` file (`Utilities::isGeneratedFile`), and `getFilesHere()` skips names
 * beginning with `~`.
 *
 * Kept free of `vscode` so the unit tests can drive it: the one thing it needs from
 * the host, reading a directory, is injected.
 */

const fs = require('fs');
const path = require('path');
const { isUnderPath, samePath, globMatches } = require('../extension-helpers');

/**
 * The configurations a build could actually start from: those no other
 * configuration includes.
 *
 * A folder of `.qdocconf` files is mostly fragments — `fileextensions.qdocconf`,
 * `qt-module-defaults.qdocconf` — and a fragment read on its own lacks its
 * includer's `excludedirs`, `excludefiles` and extension filters, so it can only
 * widen the set. Nothing includes a root, so a root is where a build begins.
 *
 * @param {import('./confParser').QdocConfig[]} configs
 */
function rootConfigs(configs) {
    const included = new Set();
    for (const config of configs) {
        for (const read of config.files || []) {
            const resolved = path.resolve(read);
            if (!samePath(resolved, path.resolve(config.rootFile))) included.add(resolved);
        }
    }
    return configs.filter((config) => !included.has(path.resolve(config.rootFile)));
}

/**
 * Turns wildcard name filters into a predicate over a file's name.
 *
 * Anchored and case-insensitive, matching `QDir::setNameFilters()` and
 * `CodeParser::parserForSourceFile`, which compares case-insensitively.
 * `confParser`'s `wildcardMatches` is deliberately *un*anchored — it serves
 * `excludefiles`, where a bare name has to match anywhere in a path — so it is the
 * wrong tool here.
 *
 * @param {string[]} patterns e.g. `['*.cpp', '*.qdoc']`
 * @returns {(name: string) => boolean}
 */
function compileNameFilter(patterns) {
    const list = (patterns || []).filter(Boolean);
    if (!list.length) return () => false;

    // Every real configuration is `*.ext` throughout, so answer those from a set.
    const extensions = new Set();
    const rest = [];
    for (const pattern of list) {
        const simple = /^\*(\.[^*?/\\]+)$/.exec(pattern);
        if (simple) extensions.add(simple[1].toLowerCase());
        else rest.push(pattern);
    }

    const expressions = rest.map((pattern) => {
        const body = pattern
            .replace(/[.+^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '[^/\\\\]*')
            .replace(/\?/g, '[^/\\\\]');
        return new RegExp(`^${body}$`, 'i');
    });

    return (name) => {
        const lower = String(name).toLowerCase();
        for (const ext of extensions) if (lower.endsWith(ext)) return true;
        return expressions.some((re) => re.test(name));
    };
}

/** `Utilities::isGeneratedFile` — a build never parses what the build wrote. */
function isGeneratedFile(name) {
    return /^(moc_|qrc_|ui_)/.test(name);
}

/**
 * Whether a path is one of the shell transcripts and snippet fragments a build
 * quotes but never parses. `main.cpp` drops these by plain substring, on the
 * assembled source list, so the test is on the whole path.
 */
function isSnippetPath(filePath) {
    return String(filePath).replace(/\\/g, '/').includes('doc/snippets');
}

/**
 * @typedef {object} DocRoot
 * @property {string} dir absolute directory a build scans
 * @property {'sources'|'headers'|'examples'} kind
 * @property {import('./confParser').QdocConfig} config the configuration that named it
 * @property {(name: string) => boolean} accepts the `fileextensions` filter
 * @property {boolean} documentationInHeaders
 */

/**
 * Every directory a build would scan for documentation, tagged with what it
 * accepts there.
 *
 * @param {import('./confParser').QdocConfig[]} configs
 * @returns {DocRoot[]}
 */
function documentationRoots(configs) {
    const roots = [];
    for (const config of configs) {
        const documentationInHeaders = config.bool('documentationinheaders', false);

        const sources = compileNameFilter(config.nameFilters('sources'));
        for (const dir of config.pathList('sourcedirs')) {
            roots.push({ dir, kind: 'sources', config, accepts: sources, documentationInHeaders });
        }

        // A header holds documentation only where the configuration asks for it, so
        // without that there is nothing to scan a header tree for.
        if (documentationInHeaders) {
            const headers = compileNameFilter(config.nameFilters('headers'));
            for (const dir of config.pathList('headerdirs')) {
                roots.push({
                    dir,
                    kind: 'headers',
                    config,
                    accepts: headers,
                    documentationInHeaders,
                });
            }
        }

        // `getExampleQdocFiles()` hardcodes `*.qdoc`; `examples.fileextensions`
        // governs the manifest, not what gets parsed.
        const exampleQdoc = compileNameFilter(['*.qdoc']);
        for (const dir of config.pathList('exampledirs')) {
            roots.push({
                dir,
                kind: 'examples',
                config,
                accepts: exampleQdoc,
                documentationInHeaders,
            });
        }
    }
    return roots;
}

/**
 * The files a configuration names outright in `sources` / `headers`.
 *
 * `getAllFiles()` puts these in the list before walking anything, and does not pass
 * them through the extension filter — so a page named explicitly is read whatever
 * it is called.
 */
function declaredFiles(configs, { exists = (p) => fs.existsSync(p) } = {}) {
    const out = [];
    for (const config of configs) {
        const keys = ['sources'];
        if (config.bool('documentationinheaders', false)) keys.push('headers');
        for (const key of keys) {
            for (const entry of config.vars.get(key) || []) {
                const raw = String(entry.value || '').trim();
                // A wildcard here is resolved by the walk, not by us.
                if (!raw || raw.includes('*') || raw.includes('?')) continue;
                const abs = path.resolve(entry.dir, raw);
                if (exists(abs)) out.push({ file: abs, config });
            }
        }
    }
    return out;
}

/** Reads a directory, returning `[]` for anything unreadable. */
function readDirectory(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => ({
            name: entry.name,
            // A directory symlink reports `isDirectory()` here, and following one can
            // loop; `doc/quoter.js` documents the same trap.
            isDirectory: entry.isDirectory() && !entry.isSymbolicLink(),
        }));
    } catch {
        return [];
    }
}

/**
 * Yields every file a build would read, given the configurations that describe it.
 *
 * A generator rather than an async function so the unit tests can drain it
 * synchronously while the command drives it incrementally, yielding to the UI
 * between batches.
 *
 * One walk covers all the roots rather than one walk each: roots overlap heavily
 * between a module's configurations, and descending once with the set of roots
 * active at that depth visits each directory a single time. A nested root that
 * widens the filter still applies, because its rules join the active set on the way
 * down.
 *
 * @param {import('./confParser').QdocConfig[]} configs root configurations
 * @param {object} [options]
 * @param {(dir: string) => Array<{name: string, isDirectory: boolean}>} [options.listDirectory]
 * @param {string} [options.within] clamp the walk to this directory
 * @param {string[]} [options.excludeGlobs] `qdocPreview.excludeGlobs`
 * @param {(dir: string) => void} [options.onDirectory] progress hook
 * @param {() => boolean} [options.cancelled]
 * @yields {{file: string, root: DocRoot|null}}
 */
function* collectDocumentationFiles(configs, options = {}) {
    const {
        listDirectory = readDirectory,
        within = null,
        excludeGlobs = [],
        onDirectory = null,
        cancelled = null,
    } = options;

    const seen = new Set();
    const skippedOutside = [];

    const accept = (file, root) => {
        if (seen.has(file)) return null;
        seen.add(file);
        return { file, root };
    };

    // Named files come first, as `getAllFiles()` has them. They skip the extension
    // filters, so there is no `DocRoot` to attribute them to.
    for (const { file } of declaredFiles(configs, options)) {
        if (within && !isUnderPath(within, file)) {
            skippedOutside.push(file);
            continue;
        }
        if (isSnippetPath(file)) continue;
        const entry = accept(file, null);
        if (entry) yield entry;
    }

    const roots = documentationRoots(configs);

    // Clamp each root to the folder being linted. A root above it becomes the folder
    // itself with the root's rules still in force: `qt5-dita.qdocconf` names an
    // `exampledirs` of the whole checkout, and without this, linting one module would
    // walk every repository beside it.
    /** @type {Map<string, DocRoot[]>} */
    const byDir = new Map();
    for (const root of roots) {
        let dir = root.dir;
        if (within) {
            if (isUnderPath(within, dir)) {
                // fine as it stands
            } else if (isUnderPath(dir, within)) {
                dir = within;
            } else {
                skippedOutside.push(root.dir);
                continue;
            }
        }
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push(root);
    }

    // Every directory holding a root, so a walk knows to descend towards one even
    // where nothing is active yet.
    const onTheWay = new Set();
    for (const dir of byDir.keys()) {
        let current = dir;
        while (true) {
            const parent = path.dirname(current);
            if (parent === current) break;
            onTheWay.add(parent);
            current = parent;
        }
    }

    const excluded = (candidate, isDir) =>
        (excludeGlobs || []).some((pattern) => {
            if (globMatches(pattern, candidate)) return true;
            // `**/build*/**` names what is *inside* a directory, so test the
            // directory itself against the pattern with that suffix removed.
            if (isDir && pattern.endsWith('/**')) {
                return globMatches(pattern.slice(0, -3), candidate);
            }
            return false;
        });

    // Start from the outermost roots; the rest are reached on the way down.
    const starts = [...byDir.keys()]
        .filter((dir) => ![...byDir.keys()].some((other) => other !== dir && isUnderPath(other, dir)))
        .sort();

    const walked = new Set();

    function* walk(dir, active) {
        if (cancelled && cancelled()) return;
        if (walked.has(dir)) return;
        walked.add(dir);
        if (onDirectory) onDirectory(dir);

        const here = active
            .filter((root) => !root.config.excludes(dir))
            .concat(byDir.get(dir) || []);

        const entries = listDirectory(dir);
        const directories = [];
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory) {
                directories.push({ name: entry.name, full });
                continue;
            }
            if (!here.length) continue;
            // `getFilesHere()` skips these outright.
            if (entry.name.startsWith('~') || isGeneratedFile(entry.name)) continue;
            if (isSnippetPath(full)) continue;
            if (excluded(full, false)) continue;

            for (const root of here) {
                if (!root.accepts(entry.name)) continue;
                if (root.config.excludes(full)) continue;
                const yielded = accept(full, root);
                if (yielded) yield yielded;
                break;
            }
        }

        for (const child of directories.sort((a, b) => a.name.localeCompare(b.name))) {
            if (cancelled && cancelled()) return;
            // Nothing to collect here and no root below: do not descend.
            if (!here.length && !byDir.has(child.full) && !onTheWay.has(child.full)) continue;
            if (excluded(child.full, true)) continue;
            yield* walk(child.full, here);
        }
    }

    for (const start of starts) {
        if (cancelled && cancelled()) break;
        yield* walk(start, []);
    }

    // Reported through the options object so the caller can mention it without the
    // generator having to yield a different shape.
    if (options.skipped) options.skipped.push(...skippedOutside);
}

module.exports = {
    rootConfigs,
    documentationRoots,
    declaredFiles,
    collectDocumentationFiles,
    compileNameFilter,
    isGeneratedFile,
    isSnippetPath,
    readDirectory,
};
