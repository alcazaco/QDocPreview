'use strict';
/**
 * Extraction of QDoc comment blocks from a source file.
 *
 * QDoc's tokenizer recognises `/*!` ... `*\/` as a documentation comment and
 * hands the whole lexeme to `Doc::trimCStyleComment()` (qdoc/src/qdoc/doc.cpp),
 * which strips the `/*!` and `*\/` delimiters and, when every line carries an
 * asterisk in the margin column, replaces those asterisks with spaces. That is
 * why both Qt's usual style
 *
 *     /*!
 *         \class QString
 *     *\/
 *
 * and the asterisk-margin style are accepted. This module reproduces that, plus
 * `//!` single-line doc comments.
 *
 * String and character literals are skipped so that a `/*!` inside one is not
 * mistaken for a comment opener.
 */

/**
 * @typedef {object} DocBlock
 * @property {string} text     comment body, delimiters removed
 * @property {number} line     0-based line of the `/*!` opener
 * @property {number} endLine  0-based line of the closing delimiter
 * @property {number} column   0-based column of the `/*!` opener
 * @property {number} offset   character offset of the body within the file
 */

/**
 * Finds every QDoc comment in `text`.
 *
 * @param {string} text file contents
 * @param {object} [options]
 * @param {boolean} [options.wholeFileIsDoc] the file is markup throughout, as a
 *   `.qdoc` page or a `.qdocinc` fragment is. With no `/*!` comment in it the whole
 *   file becomes one block, and `//!` lines are left for the parser rather than
 *   collected as one-line comments.
 * @returns {DocBlock[]}
 */
function extractDocBlocks(text, options = {}) {
    /** @type {DocBlock[]} */
    const blocks = [];
    const len = text.length;
    let i = 0;
    let line = 0;
    let lineStart = 0;

    const advanceTo = (target) => {
        while (i < target && i < len) {
            if (text[i] === '\n') {
                line++;
                lineStart = i + 1;
            }
            i++;
        }
    };

    while (i < len) {
        const ch = text[i];

        // Skip string and character literals.
        if (ch === '"' || ch === "'") {
            const quote = ch;
            i++;
            while (i < len) {
                if (text[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (text[i] === quote) {
                    i++;
                    break;
                }
                if (text[i] === '\n') break; // unterminated; resync at the newline
                i++;
            }
            continue;
        }

        // Raw string literals: R"delim( ... )delim"
        if (ch === 'R' && text[i + 1] === '"') {
            const open = text.indexOf('(', i + 2);
            if (open !== -1 && open - (i + 2) < 17) {
                const delim = text.slice(i + 2, open);
                const closer = `)${delim}"`;
                const end = text.indexOf(closer, open);
                if (end !== -1) {
                    advanceTo(end + closer.length);
                    continue;
                }
            }
        }

        if (ch === '/' && text[i + 1] === '*') {
            const isDoc = text[i + 2] === '!';
            const startLine = line;
            const column = i - lineStart;
            const bodyStart = i + 3;
            const end = text.indexOf('*/', i + 2);
            const stop = end === -1 ? len : end;
            if (isDoc) {
                const rawBody = text.slice(bodyStart, stop);
                advanceTo(stop);
                const endLine = line;
                blocks.push({
                    text: demargin(rawBody, column),
                    line: startLine,
                    endLine,
                    column,
                    offset: bodyStart,
                    followingDeclaration: findFollowingDeclaration(text, stop + 2),
                });
            } else {
                advanceTo(stop);
            }
            advanceTo(stop + 2);
            continue;
        }

        if (ch === '/' && text[i + 1] === '/') {
            // In a file that is documentation throughout, `//!` is not a one-line doc
            // comment: it either disables the rest of the line, or names a section a
            // caller can `\include`. Collecting them as blocks left the markup between
            // them out of the preview entirely — a bare `.qdocinc` came out as a dozen
            // empty comments and no content.
            const isDoc = text[i + 2] === '!' && !options.wholeFileIsDoc;
            const startLine = line;
            const column = i - lineStart;
            let eol = text.indexOf('\n', i);
            if (eol === -1) eol = len;
            if (isDoc) {
                // Consecutive `//!` lines form one block.
                const parts = [text.slice(i + 3, eol)];
                let cursor = eol;
                let lastEnd = eol;
                for (;;) {
                    const nextLineStart = cursor + 1;
                    if (nextLineStart >= len) break;
                    let probe = nextLineStart;
                    while (probe < len && (text[probe] === ' ' || text[probe] === '\t')) probe++;
                    if (text.slice(probe, probe + 3) !== '//!') break;
                    let nextEol = text.indexOf('\n', probe);
                    if (nextEol === -1) nextEol = len;
                    parts.push(text.slice(probe + 3, nextEol));
                    cursor = nextEol;
                    lastEnd = nextEol;
                }
                advanceTo(lastEnd);
                blocks.push({
                    text: parts.join('\n'),
                    line: startLine,
                    endLine: line,
                    column,
                    offset: i + 3,
                    // Joining `//!` lines drops their prefixes, so body offsets no
                    // longer map onto file offsets. The linter uses line ranges.
                    fromLineComment: true,
                });
                continue;
            }
            advanceTo(eol);
            continue;
        }

        advanceTo(i + 1);
    }

    // A `/*!` comment wins even here: the nine `.qdocinc` files in Qt that wrap
    // themselves in one keep their `//! [id]` markers inside it, and `.qdoc` pages are
    // written as comments too.
    if (blocks.length === 0 && options.wholeFileIsDoc) {
        const start = afterFileHeader(text);
        blocks.push({
            text: text.slice(start.offset),
            line: start.line,
            endLine: countLines(text),
            column: 0,
            offset: start.offset,
        });
    }
    return blocks;
}

/**
 * Where the documentation starts in a file that is markup throughout, skipping the
 * licence header.
 *
 * Every Qt source begins with `// Copyright (C)` and `// SPDX-License-Identifier:`,
 * and 28 of the 103 `.qdocinc` files do too. Nobody wants to read that in a preview,
 * and nobody does in the real build either: `\include file {section}` copies only the
 * lines between the `//! [section]` markers, and the header sits above the first one
 * (`DocParser::include()`).
 *
 * Only a run at the very start is skipped, and `//!` is never part of it — that is a
 * section marker, which is content. Returning the offset as well as the line keeps
 * diagnostics landing on the right place in the file.
 *
 * @param {string} text
 * @returns {{offset: number, line: number}}
 */
function afterFileHeader(text) {
    let offset = 0;
    let line = 0;
    while (offset < text.length) {
        let eol = text.indexOf('\n', offset);
        if (eol === -1) eol = text.length;
        const lineText = text.slice(offset, eol);
        const trimmed = lineText.trim();
        const isComment = trimmed.startsWith('//') && !trimmed.startsWith('//!');
        if (trimmed !== '' && !isComment) break;
        offset = eol + 1;
        line++;
    }
    // A file of nothing but comments is left alone: skipping all of it would render
    // an empty preview with no hint as to why.
    if (offset >= text.length) return { offset: 0, line: 0 };
    return { offset, line };
}

/**
 * Removes an asterisk margin, mirroring `Doc::trimCStyleComment()`: the margin is
 * only stripped when every line has an asterisk in the expected column, so a
 * body whose continuation lines are plain text is left untouched.
 *
 * @param {string} body comment text between `/*!` and `*\/`
 * @param {number} startColumn column at which the `/*` appeared
 */
function demargin(body, startColumn) {
    const marginColumn = startColumn + 1;
    const lines = body.split('\n');
    if (lines.length < 2) return body;

    for (let i = 1; i < lines.length; i++) {
        const lineText = lines[i];
        // The final line holds only the indentation before `*\/`; allow it.
        if (i === lines.length - 1 && lineText.trim() === '') continue;
        if (lineText.length <= marginColumn) return body;
        if (lineText[marginColumn] !== '*') return body;
        for (let c = 0; c < marginColumn; c++) {
            if (lineText[c] !== ' ' && lineText[c] !== '\t') return body;
        }
    }

    return lines
        .map((lineText, index) => {
            if (index === 0) return lineText;
            if (lineText.length <= marginColumn) return lineText;
            return lineText.slice(0, marginColumn) + ' ' + lineText.slice(marginColumn + 1);
        })
        .join('\n');
}

function countLines(text) {
    let n = 0;
    for (const ch of text) if (ch === '\n') n++;
    return n;
}

/**
 * How many blank, preprocessor or plain-comment lines may sit between a comment and
 * the declaration it documents before the two are considered unrelated.
 */
const MAX_DECLARATION_SKIP = 6;

/**
 * The declaration a comment belongs to.
 *
 * QDoc's `ClangCodeParser` ties a comment carrying no topic command to the next
 * declaration in the file (`clangcodeparser.cpp`, around the
 * `doc.topicsUsed().isEmpty()` branch), and only warns when no declaration can be
 * found. The preview has no C++ parser, so it takes the following source lines as a
 * readable stand-in for the signature.
 *
 * This always reports the next declaration; whether it is used is the renderer's
 * decision, and it only does so for a comment with no topic command.
 *
 * @param {string} text file contents
 * @param {number} from offset just past the comment's closing delimiter
 * @returns {string|null}
 */
function findFollowingDeclaration(text, from) {
    const lines = text.slice(from).split('\n');
    const collected = [];
    let skipped = 0;

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index].trim();

        if (!line) {
            // Qt often leaves a blank line between the comment and what it
            // documents, as in qbuffer.cpp's `Destroys the buffer.` before
            // `QBuffer::~QBuffer()`. QDoc walks the token stream, so blank lines are
            // irrelevant to it; stopping at one hid the declaration.
            if (collected.length) break;
            if (++skipped > MAX_DECLARATION_SKIP) break;
            continue;
        }

        // Skip preprocessor lines and ordinary comments before the declaration.
        if (line.startsWith('#') || line.startsWith('//')) {
            if (collected.length) break;
            if (++skipped > MAX_DECLARATION_SKIP) break;
            continue;
        }
        // Another documentation comment begins: this one documents nothing here.
        if (line.startsWith('/*')) break;

        collected.push(line);
        const joined = collected.join(' ');
        // Stop once the signature looks complete.
        const open = (joined.match(/\(/g) || []).length;
        const close = (joined.match(/\)/g) || []).length;
        if (open <= close && /[;{)]$|\bQ_[A-Z_]+\b/.test(joined)) break;
        if (collected.length >= 4) break;
    }

    if (!collected.length) return null;
    return collected
        .join(' ')
        .replace(/\s*\{\s*$/, '')
        .replace(/;$/, '')
        .replace(/\s+/g, ' ')
        .trim() || null;
}

/**
 * True when a document is worth previewing at all.
 *
 * The leading-whitespace class must not cross a newline: with the `m` flag,
 * `^\s*` rescans the rest of a whitespace run from every line start inside it,
 * which is quadratic — seconds of a blocked host on a large blank region, and
 * CRLF doubles the run. Any match `^\s*` found across lines is also found by
 * the later line's own anchor, so excluding `\n` changes no outcome.
 */
function looksLikeQDoc(text) {
    return /\/\*!|^[^\S\n]*\\(class|page|fn|qmltype|module|group|property|enum|example|headerfile|qmlproperty|qmlmodule|namespace|struct)\b/m.test(
        text
    );
}

/** A topic command at the start of a line, which marks a real documentation page. */
const TOPIC_LINE =
    /^[ \t\r*]*\\(page|class|struct|union|namespace|fn|typedef|enum|property|variable|macro|module|qmlmodule|group|example|externalpage|headerfile|qmltype|qmlvaluetype|qmlbasictype|qmlsignal|qmlmethod|qmlattachedproperty|qmlproperty)\b/m;

/**
 * How a file carries its documentation, from its name and, where the name alone
 * cannot say, its content.
 *
 * Four layouts:
 *
 *   - **`.qdoc`** — the whole file is markup, and QDoc's `PureDocParser` expects a
 *     topic command in it.
 *   - **`.qdocinc`** — the whole file is markup too, but it is a *fragment*: another
 *     file pulls it in with `\include`, so it has no topic command of its own, may
 *     hold `\1`..`\9` for the caller to fill in, and may even begin inside a list the
 *     caller opened. Of Qt's 103 such files only nine wrap themselves in `/*!` …
 *     `*\/`, and those wrappers sit outside the `//! [id]` sections that get included;
 *     `extractDocBlocks` handles both, since `wholeFileIsDoc` only applies when there
 *     is no comment to find.
 *   - **quoted material** — a `.qdoc` file under a `snippets` directory with no topic
 *     command. Qt has 47 of these and only two are pages; the rest are shell
 *     transcripts and code that `\snippet` lifts verbatim into somebody else's
 *     `\code` block. Reading them as markup invents commands out of Windows paths:
 *     `cd C:\path\to\Qt` alone yields three. Unknown commands are printed as written
 *     and nothing is reported, because the file is not markup and its author is not
 *     making a mistake.
 *   - anything else — source code, where `/*!` comments are picked out.
 *
 * One function so that the preview and the linter cannot disagree about a file.
 *
 * @param {string} fileName
 * @param {string} [text] contents, needed only to tell a snippet file from a page
 * @returns {{wholeFileIsDoc: boolean, fragment: boolean, quoted: boolean}}
 */
function documentKind(fileName, text) {
    const ext = require('path').extname(fileName || '').toLowerCase();
    if (ext === '.qdocinc') return { wholeFileIsDoc: true, fragment: true, quoted: false };
    if (ext === '.qdoc') {
        const inSnippets = /(^|[\\/])snippets[\\/]/.test(fileName || '');
        if (inSnippets && typeof text === 'string' && !TOPIC_LINE.test(text)) {
            return { wholeFileIsDoc: true, fragment: true, quoted: true };
        }
        return { wholeFileIsDoc: true, fragment: false, quoted: false };
    }
    return { wholeFileIsDoc: false, fragment: false, quoted: false };
}

module.exports = {
    extractDocBlocks,
    demargin,
    looksLikeQDoc,
    findFollowingDeclaration,
    documentKind,
};
