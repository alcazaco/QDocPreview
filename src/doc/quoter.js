'use strict';
/**
 * Resolves the QDoc quoting commands against files on disk.
 *
 * Mirrors `Quoter` in qdoc/src/qdoc/quoter.cpp:
 *
 *   - A snippet is delimited by `<comment> [<id>]` on both sides, where the
 *     comment marker depends on the file's extension (`//!` by default, `#!` for
 *     `.pro`/`.py`/`.cmake`, `<!--` for XML-ish files).
 *   - The extracted text is unindented by the smaller of the marker's indent and
 *     the least-indented content line.
 *   - Lines carrying other snippet markers are dropped from the output.
 *   - `\quotefromfile` opens a file and the `\print*` / `\skip*` commands walk
 *     through it; a pattern wrapped in `/` is a regular expression, otherwise it
 *     is matched as a substring.
 */

const fs = require('fs');
const path = require('path');

/** Comment marker by file extension (`Quoter::s_commentHash`). */
const COMMENT_MARKERS = new Map([
    ['pro', '#!'],
    ['pri', '#!'],
    ['py', '#!'],
    ['cmake', '#!'],
    ['txt', '#!'],
    ['html', '<!--'],
    ['qrc', '<!--'],
    ['ui', '<!--'],
    ['xml', '<!--'],
    ['xq', '<!--'],
]);

function commentMarkerFor(filePath) {
    const ext = path.extname(filePath).replace('.', '').toLowerCase();
    if (ext === 'txt' && path.basename(filePath).toLowerCase() === 'cmakelists.txt') return '#!';
    return COMMENT_MARKERS.get(ext) || '//!';
}

function languageFor(filePath) {
    const ext = path.extname(filePath).replace('.', '').toLowerCase();
    switch (ext) {
        case 'cpp':
        case 'cc':
        case 'cxx':
        case 'h':
        case 'hpp':
            return 'cpp';
        case 'qml':
            return 'qml';
        case 'js':
            return 'javascript';
        case 'py':
            return 'python';
        case 'json':
            return 'json';
        case 'xml':
        case 'ui':
        case 'qrc':
        case 'html':
            return 'xml';
        case 'pro':
        case 'pri':
            return 'qmake';
        case 'txt':
        case 'cmake':
            return 'cmake';
        default:
            return null;
    }
}

/** Converts CRLF and lone CR to LF, so rendered code has no stray characters. */
function normalizeNewlines(text) {
    return text.replace(/\r\n?/g, '\n');
}

/**
 * Leading spaces, mirroring `Quoter::calculateIndentation()`. Only spaces count;
 * a tab does not.
 */
function indentOf(line) {
    let n = 0;
    while (n < line.length && line[n] === ' ') n++;
    return n;
}

/**
 * Collapses whitespace the way `trimWhiteSpace()` in quoter.cpp does, so that a
 * pattern and a line are compared on equal terms.
 *
 * This is why `\snippet foo.qml 0` finds `//![0]` even though the delimiter QDoc
 * builds is `//! [0]`: both sides normalise to `//![0]`.
 *
 * The transcription is deliberately literal, including a quirk. The comment in
 * QDoc says a space between two alphanumerics is preserved because it matters in
 * C++, but the code writes the character twice instead of emitting a space, so
 * `int x = 3 + 4` becomes `intxx=3+4`. Verified against the compiled original.
 * Reproducing it matters: both the pattern and the line get the same treatment, so
 * matching stays consistent with QDoc, and "fixing" it here would make some
 * `\printto` and `\skipto` patterns behave differently from the real build.
 */
function trimWhiteSpace(str) {
    const NORMAL = 0;
    const MET_ALNUM = 1;
    const MET_SPACE = 2;
    let state = NORMAL;
    const out = [];

    for (const c of str) {
        if (isLetterOrNumber(c)) {
            if (state === NORMAL) {
                state = MET_ALNUM;
            } else {
                if (state === MET_SPACE) out.push(c);
                state = NORMAL;
            }
            out.push(c);
        } else if (/\s/.test(c)) {
            if (state === MET_ALNUM) state = MET_SPACE;
        } else {
            state = NORMAL;
            out.push(c);
        }
    }
    return out.join('');
}

/** Matches `QChar::isLetterOrNumber()` closely enough for source text. */
function isLetterOrNumber(ch) {
    return /[\p{L}\p{N}]/u.test(ch);
}

/**
 * True when `line` matches `pattern`, following `Quoter::match()`:
 *
 *   - trailing newlines on the line are ignored,
 *   - a pattern wrapped in `/` is a regular expression searched for in the line,
 *   - otherwise both sides go through `trimWhiteSpace()` and the pattern has to
 *     appear somewhere in the line.
 */
function matchesPattern(line, pattern) {
    if (!pattern) return false;
    let str = String(line).replace(/\n+$/, '');

    if (pattern.length > 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
        try {
            return new RegExp(pattern.slice(1, -1)).test(str);
        } catch {
            return false; // an unusable pattern must not break the preview
        }
    }
    return trimWhiteSpace(str).includes(trimWhiteSpace(pattern));
}

/**
 * Extracts a named snippet.
 *
 * @param {string} text file contents
 * @param {string} identifier snippet id
 * @param {string} marker comment marker for the file type
 * @returns {string|null} snippet text, or null when the delimiters are missing
 */
function extractSnippet(text, identifier, marker) {
    // QDoc builds the delimiter with a space, then compares whitespace-insensitively,
    // which is what lets `//![0]` and `//!  [ 0 ]` match as well.
    const delimiter = `${marker} [${identifier}]`;
    // Split on either line ending: a Windows checkout must behave the same.
    const lines = text.split(/\r?\n/);

    let startIndex = -1;
    let markerIndent = 0;
    for (let i = 0; i < lines.length; i++) {
        if (matchesPattern(lines[i], delimiter)) {
            startIndex = i;
            markerIndent = indentOf(lines[i]);
            break;
        }
    }
    if (startIndex === -1) return null;

    let endIndex = -1;
    for (let i = startIndex + 1; i < lines.length; i++) {
        if (matchesPattern(lines[i], delimiter)) {
            endIndex = i;
            break;
        }
    }
    if (endIndex === -1) return null;

    const body = lines.slice(startIndex + 1, endIndex);

    // `Quoter::analyzeContentIndentation()`: the least-indented real content line,
    // ignoring blanks, namespace macros and other snippet markers.
    let minContentIndent = Infinity;
    let hasContent = false;
    for (const line of body) {
        const trimmed = line.trim();
        if (
            !trimmed ||
            trimmed.startsWith('QT_BEGIN_NAMESPACE') ||
            trimmed.startsWith('QT_END_NAMESPACE') ||
            trimmed.startsWith(marker)
        ) {
            continue;
        }
        hasContent = true;
        minContentIndent = Math.min(minContentIndent, indentOf(line));
    }
    const unindent = hasContent ? Math.min(markerIndent, minContentIndent) : markerIndent;

    // `Quoter::removeSpecialLines()`.
    const out = [];
    for (const line of body) {
        const trimmed = line.trim();
        if (trimmed.startsWith('QT_BEGIN_NAMESPACE')) {
            // Dropped entirely, so namespaced Qt headers read normally.
            continue;
        }
        if (trimmed.startsWith('QT_END_NAMESPACE')) {
            out.push('');
            continue;
        }
        if (trimmed.startsWith(marker)) {
            // Another snippet's marker: QDoc leaves a blank line in its place.
            out.push('');
            continue;
        }
        out.push(line.slice(Math.min(unindent, indentOf(line))));
    }

    // QDoc keeps the blank lines; trimming the outer ones reads better in a
    // preview and never changes the code itself.
    while (out.length && !out[0].trim()) out.shift();
    while (out.length && !out[out.length - 1].trim()) out.pop();
    return out.join('\n');
}

/**
 * `\printto`, `\skipto` and friends go through the same comparison as snippet
 * delimiters, so their patterns are whitespace-insensitive too.
 */
const matchLine = matchesPattern;

/**
 * Runs several `\quotefromfile` step sequences over one file, against **one**
 * cursor, and returns what each of them printed.
 *
 * This is the preview's `Quoter`. QDoc keeps one per `DocParser` (`docparser.h`,
 * `Quoter m_quoter`), quite separate from where the text lands: `\quotefromfile`
 * and the `\skip*` commands emit no atom at all, and each `\print*` calls
 * `appendToCode()`, which starts a fresh `Atom::Code` whenever the last atom is no
 * longer code. So prose between two `\printuntil` commands ends the listing while
 * the position in the file carries on. A group is one listing's worth of steps.
 *
 * The common indentation is removed **once, across every group**, so the listings
 * keep their indentation relative to each other. QDoc removes none of it —
 * `quoteTo()` and `quoteUntil()` call `getLine()` with the default `unindent` of 0,
 * and only `quoteSnippet()` unindents — so this is presentation, and one shift
 * applied to the whole excerpt is the only kind that invents no structure.
 *
 * @param {string} text file contents
 * @param {Array<Array<{op: string, pattern?: string}>>} groups
 * @returns {string[]} one string per group, in the same order
 */
function runQuoteSegments(text, groups) {
    const lines = text.split(/\r?\n/);
    let cursor = 0;
    /** @type {string[][]} */
    const segments = [];

    for (const steps of groups || []) {
        const out = [];
        cursor = runGroup(lines, steps || [], cursor, out);
        segments.push(out);
    }

    // One minimum over every line printed, so each segment moves by the same amount.
    let min = Infinity;
    for (const out of segments) {
        for (const line of out) {
            if (!line.trim()) continue;
            min = Math.min(min, indentOf(line));
        }
    }
    if (!Number.isFinite(min) || min === 0) return segments.map((out) => out.join('\n'));
    return segments.map((out) => out.map((line) => line.slice(min)).join('\n'));
}

/**
 * Runs one group's steps from `cursor`, pushing what it prints onto `out`, and
 * returns where it left off so the next group carries on from there.
 */
function runGroup(lines, steps, cursor, out) {
    const emit = (line) => out.push(line);

    for (const step of steps) {
        switch (step.op) {
            case 'printline':
                if (cursor < lines.length) emit(lines[cursor++]);
                break;
            case 'skipline':
                cursor++;
                break;
            case 'printto': {
                while (cursor < lines.length && !matchLine(lines[cursor], step.pattern)) {
                    emit(lines[cursor++]);
                }
                break;
            }
            case 'printuntil': {
                while (cursor < lines.length && !matchLine(lines[cursor], step.pattern)) {
                    emit(lines[cursor++]);
                }
                if (cursor < lines.length) emit(lines[cursor++]);
                break;
            }
            case 'skipto': {
                while (cursor < lines.length && !matchLine(lines[cursor], step.pattern)) cursor++;
                break;
            }
            case 'skipuntil': {
                while (cursor < lines.length && !matchLine(lines[cursor], step.pattern)) cursor++;
                if (cursor < lines.length) cursor++;
                break;
            }
            case 'dots': {
                const indent = Number.parseInt(step.pattern, 10);
                emit(`${' '.repeat(Number.isFinite(indent) ? indent : 4)}...`);
                break;
            }
            case 'codeline':
                emit('');
                break;
            default:
                break;
        }
    }

    return cursor;
}

/**
 * The single-group case: `\quotefromfile` and its steps with nothing interrupting
 * them.
 *
 * @param {string} text file contents
 * @param {Array<{op: string, pattern?: string}>} steps
 * @returns {string}
 */
function runQuoteSteps(text, steps) {
    return runQuoteSegments(text, [steps])[0];
}

/**
 * The order QDoc searches roots in: sorted, and without duplicates.
 *
 * `FileResolver`'s constructor sorts its search directories and runs
 * `std::unique` over them, and its documentation promises that "the order of
 * search_directories does not affect the resolution of files" — which root wins
 * when two hold the same relative path is decided by the paths themselves, not by
 * the order the `.qdocconf` happened to write its `+=` lines in. `qtgui.qdocconf`
 * lists `../../widgets/doc/snippets` before its own `snippets`, and both hold a
 * `code/src_gui_kernel_qapplication.cpp`; QDoc reads the gui one.
 *
 * A plain comparator, not `localeCompare`: `DirectoryPath` is a refined typedef
 * over `QString`, so QDoc compares code unit by code unit, where `localeCompare`
 * would fold case and follow locale rules.
 */
function searchOrder(dirs) {
    return [...new Set(dirs || [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Locates a file named by `\snippet` / `\quotefile` in the configured example
 * directories. QDoc searches `exampledirs` and accepts a path relative to any of
 * them; the leading directory component is often the example's own folder.
 *
 * @param {string} name path as written in the documentation
 * @param {string[]} searchDirs absolute directories to search
 * @returns {string|null}
 */
function findQuoteFile(name, searchDirs, fileSearchCache) {
    if (!name) return null;
    if (path.isAbsolute(name)) {
        return existsFile(name) ? name : null;
    }
    const roots = searchOrder(searchDirs);
    for (const dir of roots) {
        const candidate = path.resolve(dir, name);
        if (existsFile(candidate)) return candidate;
    }
    // Fall back to matching on the basename, which handles documentation that
    // writes a longer path than the configured directory root. One budget spans
    // all the roots, so a page of unresolvable names costs a bounded walk, and
    // the cache remembers failures too — those are the expensive case. The same
    // order applies: two roots holding the name make the earlier one win here too.
    const base = path.basename(name);
    const budget = { dirs: 2000 };
    for (const dir of roots) {
        const key = `${dir}\u0000${base}`;
        if (fileSearchCache && fileSearchCache.has(key)) {
            const hit = fileSearchCache.get(key);
            if (hit) return hit;
            continue;
        }
        const found = findByBasename(dir, base, budget);
        // A miss with the budget exhausted is not a real answer; do not keep it.
        if (fileSearchCache && (found || budget.dirs > 0)) fileSearchCache.set(key, found);
        if (found) return found;
    }
    return null;
}

function existsFile(p) {
    try {
        return fs.statSync(p).isFile();
    } catch {
        return false;
    }
}

/** Image extensions QDoc appends when the name carries none. */
const IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp'];

/**
 * Locates an image among the search roots, the way QDoc's `FileResolver` does:
 * for each root in `searchOrder()`, test whether `root/<name>` exists. The name
 * may contain directory components.
 *
 * @param {string} name path as written in `\image`
 * @param {string[]} searchDirs roots to try; the order they arrive in is not the
 *   order they are tried in
 * @returns {string|null}
 */
function findImageFile(name, searchDirs) {
    if (!name) return null;
    const candidates = path.extname(name)
        ? [name]
        : IMAGE_EXTENSIONS.map((ext) => name + ext);

    for (const dir of searchOrder(searchDirs)) {
        for (const candidate of candidates) {
            const full = path.resolve(dir, candidate);
            if (existsFile(full)) return full;
        }
    }
    return null;
}

/**
 * Locates an image a **macro's raw HTML** points at, such as the `images/<id>.jpg`
 * thumbnail `macro.youtube.HTML` writes.
 *
 * These paths are relative to QDoc's *output* directory, not to any `imagedirs`
 * root: every picture a generated page names has been copied into
 * `<outputdir>/images/` by then, either on demand from `imagedirs` or wholesale
 * from `HTML.extraimages`. A preview has no output directory, so the path is
 * mapped back to a source file instead — the qtdoc thumbnail, for one, is reachable
 * only through `extraimages`, and no `imagedirs` root leads to it.
 *
 * Tried in order: the path as written, in case it does resolve against a search
 * root; a tail match against the `extraimages` files, which are already absolute
 * and were written with the same `images/` prefix; and finally the path with a
 * leading `images/` removed, for the pictures copied out of `imagedirs`.
 *
 * A URL is returned as `null`, meaning "leave it alone" — the caller keeps the
 * attribute it already has.
 *
 * @param {string} src the `src` as written in the raw HTML
 * @param {string[]} searchDirs image search roots
 * @param {string[]} [extraImageFiles] absolute `HTML.extraimages` paths
 * @returns {string|null}
 */
function findRawImageFile(src, searchDirs, extraImageFiles) {
    if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) return null;

    const asWritten = findImageFile(src, searchDirs);
    if (asWritten) return asWritten;

    const wanted = '/' + src.split(path.sep).join('/').replace(/^\/+/, '');
    for (const file of extraImageFiles || []) {
        const normalized = file.split(path.sep).join('/');
        if (normalized.endsWith(wanted)) return file;
    }

    const stripped = src.replace(/^images[\\/]/, '');
    return stripped === src ? null : findImageFile(stripped, searchDirs);
}

/**
 * Directories that QDoc adds to the image search because they hold an example's
 * pictures.
 *
 * `main.cpp` collects every image file under `exampledirs`, keeps those whose path
 * contains `doc/images`, and adds the directory ending at that segment. The result
 * is every `<example>/doc/images` directory, which is how `\image` in an example's
 * documentation resolves even though the module's `imagedirs` never mentions it.
 *
 * Directories are scanned here instead of files, which is cheaper and gives the
 * same set.
 *
 * @param {string[]} exampleDirs resolved `exampledirs`
 * @param {number} [maxDepth] guard against pathological trees
 * @returns {string[]}
 */
function findExampleImageDirs(exampleDirs, maxDepth = 8) {
    const found = [];
    // Depth alone does not bound the walk: breadth is open-ended, and on
    // Windows a handful of junctions turns the tree into a graph that a depth
    // limit re-walks polynomially. The budget makes the worst case a truncated
    // result instead of a frozen extension host; the largest legitimate walk
    // measured (a whole qtbase checkout) stays well inside it.
    const budget = { dirs: 25000 };

    const scan = (dir, depth) => {
        if (depth < 0 || budget.dirs-- <= 0) return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (!descendableDir(entry, dir)) continue;
            const child = path.join(dir, entry.name);
            if (entry.name === 'images' && path.basename(dir) === 'doc') {
                if (!found.includes(child)) found.push(child);
                continue; // no need to descend into the images themselves
            }
            scan(child, depth - 1);
        }
    };

    for (const dir of exampleDirs || []) scan(dir, maxDepth);
    return found.sort();
}

/**
 * Whether a walk may descend into this entry. On Windows a junction or a
 * directory symlink still reports `isDirectory()` from `readdirSync` — libuv
 * tests the directory attribute before the reparse point — so a cycle of
 * junctions is walked as if it were a tree; `lstat` does see the reparse
 * point. POSIX dirents already report links as links, so the extra stat is
 * skipped there.
 */
function descendableDir(entry, parentDir) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) return false;
    if (path.sep !== '\\') return true;
    try {
        return !fs.lstatSync(path.join(parentDir, entry.name)).isSymbolicLink();
    } catch {
        return false;
    }
}

/**
 * Finds `base` anywhere under `dir`, nearest first.
 *
 * There is no depth cap: QDoc's own lookup (`Config::getIncludeFilePath`, via
 * `getFilesHere()`) descends without one, and Qt keeps include fragments as deep
 * as `doc/src/qmllanguageref/modules/`. The budget is the cost ceiling instead.
 * Breadth-first, so a shallow file cannot lose to a deeper one in a sibling
 * scanned earlier.
 */
function findByBasename(dir, base, budget) {
    const queue = [dir];
    while (queue.length) {
        if (budget.dirs-- <= 0) return null;
        const current = queue.shift();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.isFile() && entry.name === base) return path.join(current, entry.name);
        }
        for (const entry of entries) {
            if (descendableDir(entry, current)) queue.push(path.join(current, entry.name));
        }
    }
    return null;
}

/**
 * Resolves one `quote` node produced by the parser into a code block.
 *
 * @param {{mode: string, file: string, identifier?: string, steps?: Array, session?: object, group?: number}} node
 * @param {string[]} searchDirs `exampledirs` to search
 * @param {Map<object, string[]>|WeakMap<object, string[]>} [cache] holds a
 *   session's segments so a session split across several nodes reads its file
 *   once. Optional: leaving it out is slower, never wrong.
 * @param {Map<string, string|null>} [fileSearchCache] remembers basename
 *   lookups, hits and misses both. Optional: leaving it out is slower, never
 *   wrong.
 * @returns {{ok: true, text: string, lang: string|null, path: string} | {ok: false, reason: string}}
 */
function resolveQuote(node, searchDirs, cache, fileSearchCache) {
    const resolved = findQuoteFile(node.file, searchDirs, fileSearchCache);
    if (!resolved) {
        return { ok: false, reason: `file not found in exampledirs: ${node.file}` };
    }
    let text;
    try {
        text = fs.readFileSync(resolved, 'utf8');
    } catch (err) {
        return { ok: false, reason: `cannot read ${node.file}` };
    }

    const lang = languageFor(resolved);

    if (node.mode === 'snippet') {
        const marker = commentMarkerFor(resolved);
        const snippet = extractSnippet(text, node.identifier, marker);
        if (snippet === null) {
            return {
                ok: false,
                reason: `snippet marker "${marker} [${node.identifier}]" not found in ${path.basename(resolved)}`,
            };
        }
        return { ok: true, text: snippet, lang, path: resolved };
    }

    if (node.mode === 'quotefile') {
        return { ok: true, text: text.replace(/\s+$/, ''), lang, path: resolved };
    }

    // `\quotefromfile` followed by print/skip steps. The steps may be split into
    // several groups, one per listing, which all walk the same cursor.
    const session = node.session;
    const groups = session ? session.groups : [node.steps || []];

    // Nothing was ever printed from this file, so show the file. That is the
    // preview being helpful rather than QDoc being copied — `\quotefromfile` on its
    // own emits no atom at all. The test is session-wide: an empty group beside a
    // group that does print is a listing with no content, not a request for the
    // whole file.
    if (groups.every((g) => !g || !g.length)) {
        return { ok: true, text: normalizeNewlines(text).replace(/\s+$/, ''), lang, path: resolved };
    }

    // Keyed on the session, never on the path: a page may quote one file twice with
    // two independent cursors, and sharing by path would silently continue the
    // first — giving a plausible, wrong excerpt rather than an obvious failure.
    let segments = session && cache ? cache.get(session) : null;
    if (!segments) {
        segments = runQuoteSegments(text, groups);
        if (session && cache) cache.set(session, segments);
    }

    return { ok: true, text: segments[node.group || 0] || '', lang, path: resolved };
}

module.exports = {
    resolveQuote,
    extractSnippet,
    runQuoteSteps,
    runQuoteSegments,
    findQuoteFile,
    commentMarkerFor,
    languageFor,
    trimWhiteSpace,
    matchesPattern,
    normalizeNewlines,
    findImageFile,
    findRawImageFile,
    findExampleImageDirs,
    IMAGE_EXTENSIONS,
};
