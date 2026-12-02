'use strict';
/**
 * Extracts every diagnostic QDoc can emit, and compares it against this
 * repository's catalogue.
 *
 *   node tools/scan-qdoc-warnings.js <path-to-qdoc-src> [--json] [--new-only]
 *
 * where `<path-to-qdoc-src>` is the directory holding `docparser.cpp`, normally
 * `qttools/src/qdoc/qdoc/src/qdoc`.
 *
 * QDoc grows new warnings between releases, and the linter is only worth having if
 * it keeps up. Rather than grepping by hand each time, this scans the sources and
 * reports which diagnostics are absent from `docs/qdoc-warnings.md`, so the
 * catalogue can be updated and any newly feasible check implemented.
 *
 * Messages are normalised — `%1`-style placeholders and QStringLiteral wrappers
 * removed — so the same warning matches across releases even when its wording is
 * lightly edited.
 */

const fs = require('fs');
const path = require('path');

const CALL = /\.(warning|report|fatal|error)\s*\(/g;

/** Collapses a message to a stable key, tolerant of small wording changes. */
function normalize(message) {
    return message
        .replace(/%\d+/g, '%')
        .replace(/\\\\/g, '\\')
        .replace(/[`'"]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

/**
 * The index just past the literal or comment that starts at `i`, or `i` itself when
 * nothing starts there. Parentheses inside these never count towards balance:
 * `generator.cpp` has a message containing an unclosed "(hint: ...", which, counted,
 * swallowed the rest of the file into one bogus message.
 */
function skipLiteral(text, i) {
    const c = text[i];
    if (c === '"') {
        // Raw string: R"delim( ... )delim"
        const raw = /^R"([^()\\\s]{0,16})\(/.exec(text.slice(Math.max(0, i - 1), i + 20));
        if (raw && text[i - 1] === 'R') {
            const close = text.indexOf(`)${raw[1]}"`, i);
            return close < 0 ? text.length : close + raw[1].length + 2;
        }
        let j = i + 1;
        while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
        return j + 1;
    }
    if (c === "'") {
        // A character literal: 'x', '\n', '\''. Anything else is a digit separator.
        const char = /^'(?:[^'\\\n]|\\.)'/.exec(text.slice(i, i + 4));
        return char ? i + char[0].length : i;
    }
    if (c === '/' && text[i + 1] === '/') {
        const eol = text.indexOf('\n', i);
        return eol < 0 ? text.length : eol;
    }
    if (c === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2);
        return close < 0 ? text.length : close + 2;
    }
    return i;
}

/**
 * Pulls the message out of a diagnostic call, following the argument list across
 * lines until the parentheses balance.
 */
function messageAt(text, openParenIndex) {
    let depth = 0;
    let end = text.length;
    for (let i = openParenIndex; i < text.length; i++) {
        const skipped = skipLiteral(text, i);
        if (skipped > i) {
            i = skipped - 1;
            continue;
        }
        if (text[i] === '(') depth++;
        else if (text[i] === ')') {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    // A raw string's text lies between its `delim(` and `)delim`; rewrite it as an
    // ordinary literal so the extraction below does not keep the brackets.
    const argument = text
        .slice(openParenIndex + 1, end)
        .replace(
            /R"([^()\\\s]{0,16})\(([\s\S]*?)\)\1"/g,
            (_, delim, body) => `"${body.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
        );
    // Concatenated string literals form one message.
    const parts = [...argument.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    if (parts.length) {
        return { text: parts.join(' ').replace(/\\"/g, '"').replace(/\s+/g, ' ').trim(), inline: true };
    }

    // The message may have been assembled into a variable first, as
    // `generator.cpp` does for "No such parameter". Look back a little for the
    // literals that fed it, otherwise the diagnostic is invisible to this scan.
    const identifier = /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(argument);
    if (identifier) {
        const before = text.slice(Math.max(0, openParenIndex - 600), openParenIndex);
        const assignment = new RegExp(
            `\\b${identifier[1]}\\s*=([\\s\\S]{0,300}?);`,
            'g'
        );
        let last = null;
        for (const m of before.matchAll(assignment)) last = m[1];
        if (last) {
            const literals = [...last.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
            // A ternary yields two alternatives; each is its own message.
            if (literals.length) {
                return {
                    alternatives: literals.map((l) =>
                        l.replace(/\\"/g, '"').replace(/\s+/g, ' ').trim()
                    ),
                };
            }
        }
    }
    return { text: '' };
}

/** @returns {Array<{file: string, line: number, kind: string, message: string, key: string}>} */
function scan(sourceDir) {
    const found = [];
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.cpp$/.test(entry.name)) collect(full);
        }
    };

    const collect = (file) => {
        const text = fs.readFileSync(file, 'utf8');
        const upto = (index) => text.slice(0, index).split('\n').length;
        CALL.lastIndex = 0;
        let match;
        while ((match = CALL.exec(text))) {
            const open = match.index + match[0].length - 1;
            const result = messageAt(text, open);
            const messages = result.alternatives || (result.text ? [result.text] : []);
            // No literal anywhere: assembled purely at runtime, nothing stable to track.
            for (const message of messages) {
                found.push({
                    file: path.relative(sourceDir, file),
                    line: upto(match.index),
                    kind: match[1],
                    message,
                    key: normalize(message),
                });
            }
        }
    };

    walk(sourceDir);
    return found;
}

/** Reads the keys already catalogued in docs/qdoc-warnings.md. */
function catalogued() {
    const file = path.resolve(__dirname, '..', 'docs', 'qdoc-warnings.md');
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch {
        return new Set();
    }
    const keys = new Set();
    // Table rows look like: | `message` | status | note |
    for (const line of text.split('\n')) {
        const match = /^\|\s*`(.+?)`\s*\|/.exec(line.trim());
        if (match) keys.add(normalize(match[1]));
    }
    return keys;
}

function main(argv) {
    const sourceDir = argv[2];
    if (!sourceDir) {
        console.error('usage: scan-qdoc-warnings.js <path-to-qdoc-src> [--json] [--new-only]');
        console.error('   e.g. .../qttools/src/qdoc/qdoc/src/qdoc');
        process.exit(2);
    }
    if (!fs.existsSync(path.join(sourceDir, 'docparser.cpp'))) {
        console.error(`${sourceDir} does not look like QDoc's source directory`);
        process.exit(2);
    }

    const all = scan(sourceDir);
    const known = catalogued();

    // One entry per distinct message, remembering every place it is raised.
    const byKey = new Map();
    for (const entry of all) {
        if (!byKey.has(entry.key)) byKey.set(entry.key, { ...entry, sites: [] });
        byKey.get(entry.key).sites.push(`${entry.file}:${entry.line}`);
    }

    const distinct = [...byKey.values()].sort((a, b) => a.message.localeCompare(b.message));
    const fresh = distinct.filter((e) => !known.has(e.key));

    if (argv.includes('--json')) {
        console.log(JSON.stringify({ distinct, uncatalogued: fresh }, null, 2));
        return fresh.length;
    }

    if (!argv.includes('--new-only')) {
        console.log(`${all.length} call sites, ${distinct.length} distinct messages`);
        console.log(`${known.size} catalogued in docs/qdoc-warnings.md`);
    }

    if (!fresh.length) {
        console.log('\nNothing new: the catalogue covers every diagnostic QDoc can emit.');
        return 0;
    }

    console.log(`\n${fresh.length} diagnostic(s) not in the catalogue:\n`);
    for (const entry of fresh) {
        console.log(`  [${entry.kind}] ${entry.message}`);
        console.log(`      ${entry.sites.slice(0, 3).join(', ')}`);
    }
    console.log('\nAdd each to docs/qdoc-warnings.md with a feasibility verdict.');
    return fresh.length;
}

if (require.main === module) process.exitCode = main(process.argv) ? 1 : 0;
module.exports = { scan, normalize, catalogued };
