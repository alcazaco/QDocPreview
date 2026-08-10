'use strict';
/**
 * Pure helpers for activation gating.
 *
 * Kept free of the `vscode` module so they can be unit tested outside the
 * extension host. The path functions take an optional `pathApi`, which lets the
 * tests drive them with `path.win32` and `path.posix` and so verify Windows
 * behaviour from any host.
 */

const path = require('path');

/**
 * Placeholder standing in for `**` while `*` is rewritten.
 *
 * It cannot collide with the pattern it is inserted into: the escape step runs
 * first and puts a backslash before every `{` and `}`, so no bare `{{` can survive
 * to this point — a user who literally writes `{{globstar}}` has it escaped to
 * `\{\{globstar\}\}` by then. It also carries no `*` or `?`, so the rewrites that
 * follow leave it alone.
 *
 * This was a NUL byte, which worked but made git treat the whole file as binary and
 * refuse to diff it.
 */
const DOUBLE_STAR = '{{globstar}}';

/**
 * Minimal glob matcher supporting `**`, `*` and `?`.
 *
 * Both separators are accepted on either platform, because a user may well write
 * `qtbase/**` in settings on Windows. `**` crosses separators, a single `*` does
 * not. A pattern also covers everything beneath what it names, so `qtbase` and
 * `qtbase/**` both match files inside `qtbase`.
 *
 * @param {string} pattern
 * @param {string} filePath
 * @param {boolean} [caseInsensitive] set for Windows-style comparison
 */
function globMatches(pattern, filePath, caseInsensitive = false) {
    const body = pattern
        // A backslash in the pattern is a separator, not an escape. This has to happen
        // *before* the escaping below, or it rewrites the backslashes that escaping just
        // added: `/a/b.c` became `/a/b\.c` and then `/a/b/.c`, so a root holding a dot —
        // `~/src/qt6.5/**`, say — never matched, and `/a/b.c` matched `/a/b/Xc` instead.
        .replace(/\\/g, '/')
        // A trailing separator is habit, not meaning: `C:\src\qt\*\` should match
        // what `C:\src\qt\*` matches. isUnderPath strips them the same way.
        .replace(/\/+$/, '')
        .replace(/[.+^${}()|[\]]/g, '\\$&')
        // Park `**` first so the `*` rule cannot rewrite half of it.
        .replace(/\*\*/g, DOUBLE_STAR)
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .split(DOUBLE_STAR)
        .join('.*');
    try {
        const re = new RegExp(`^${body}(?:/.*)?$`, caseInsensitive ? 'i' : '');
        // Compare in a single separator style so either form works.
        return re.test(filePath.replace(/\\/g, '/'));
    } catch {
        return false;
    }
}

/**
 * True when `filePath` sits at or below `base`.
 *
 * @param {string} base
 * @param {string} filePath
 * @param {typeof path} [pathApi]
 */
function isUnderPath(base, filePath, pathApi = path) {
    const compare = pathApi === path.win32 || pathApi.sep === '\\';
    const normalize = (p) => {
        const resolved = p.replace(/[/\\]+$/, '');
        return compare ? resolved.toLowerCase() : resolved;
    };
    const a = normalize(base);
    const b = normalize(filePath);
    if (a === b) return true;
    return b.startsWith(a + pathApi.sep) || b.startsWith(a + '/');
}

/**
 * True when `a` and `b` name the same path. Windows filesystems compare
 * case-insensitively, and the two sides often arrive with different case even
 * for one file: `uri.fsPath` lowercases the drive letter, `path.resolve`
 * preserves whatever the `.qdocconf` wrote.
 *
 * @param {string} a
 * @param {string} b
 * @param {typeof path} [pathApi]
 */
function samePath(a, b, pathApi = path) {
    const fold = pathApi === path.win32 || pathApi.sep === '\\';
    return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * The configuration problems that belong to `confPath` itself.
 *
 * A `.qdocconf` reaches most of its settings through `include()`, and what it
 * pulls in is usually somebody else's file: Qt's installed globals, or qtbase's
 * when the file being previewed lives in qtdoc. Those problems are real, but
 * they are not this writer's to fix, and a module configuration routinely brings
 * in more of them than it has of its own — enough to bury the ones that are.
 * They are reported against the file that holds them instead, when that file is
 * the one being looked at.
 *
 * A problem with no file recorded belongs to the root by construction, so it is
 * kept.
 *
 * @param {Array<{file?: string}>} problems
 * @param {string|undefined} confPath
 * @param {typeof path} [pathApi]
 */
function ownConfigProblems(problems, confPath, pathApi = path) {
    if (!confPath) return [];
    const root = pathApi.normalize(confPath);
    return (problems || []).filter(
        (problem) => !problem.file || samePath(pathApi.normalize(problem.file), root, pathApi)
    );
}

/**
 * Checks a file against the `qdocPreview.roots` setting. An entry may be an
 * absolute path, a path relative to `folderPath`, or a glob. An empty list means
 * "no restriction".
 *
 * @param {string[]} roots
 * @param {string} filePath
 * @param {string|undefined} folderPath workspace folder containing the file
 * @param {typeof path} [pathApi]
 */
function matchesAnyRoot(roots, filePath, folderPath, pathApi = path) {
    if (!roots || !roots.length) return true;
    const windows = pathApi === path.win32 || pathApi.sep === '\\';

    for (const entry of roots) {
        if (!entry) continue;
        const resolved = pathApi.isAbsolute(entry)
            ? entry
            : folderPath
              ? pathApi.join(folderPath, entry)
              : entry;

        if (entry.includes('*') || entry.includes('?')) {
            if (globMatches(resolved, filePath, windows)) return true;
        } else if (isUnderPath(resolved, filePath, pathApi)) {
            return true;
        }
    }
    return false;
}

/** File extensions QDoc reads documentation out of unconditionally. */
const PREVIEWABLE_EXTENSIONS = new Set([
    '.qdoc',
    '.qdocinc',
    '.cpp',
    '.cc',
    '.cxx',
    '.mm',
    '.qml',
    '.js',
]);

/**
 * Headers, which QDoc normally parses for declarations only. A comment in one is
 * documentation only where the configuration sets `documentationinheaders`, which is
 * off by default and, as the manual puts it, should not be set unless it is needed.
 * Without it QDoc ignores whatever is written there, so previewing it would show a
 * page that no documentation build produces.
 */
const HEADER_EXTENSIONS = new Set(['.h', '.hpp', '.hh', '.hxx']);

/**
 * Whether a file with this extension can hold documentation QDoc will read.
 *
 * @param {string} ext lower-case extension, including the dot
 * @param {boolean} documentationInHeaders `documentationinheaders` from the qdocconf
 */
function extensionCanHoldDoc(ext, documentationInHeaders) {
    if (PREVIEWABLE_EXTENSIONS.has(ext)) return true;
    return HEADER_EXTENSIONS.has(ext) && Boolean(documentationInHeaders);
}

module.exports = {
    globMatches,
    isUnderPath,
    samePath,
    ownConfigProblems,
    matchesAnyRoot,
    extensionCanHoldDoc,
    PREVIEWABLE_EXTENSIONS,
    HEADER_EXTENSIONS,
};
