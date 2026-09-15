'use strict';
/**
 * Parses QDoc markup into a tree the renderer can walk.
 *
 * The scanner follows `DocParser::parse()` in qdoc/src/qdoc/docparser.cpp: a
 * single pass over the text, a stack of open commands, and paragraph state that
 * blank lines and block commands close. QDoc emits a flat stream of `Atom`s; this
 * parser builds a tree instead, which is easier to render directly.
 *
 * Deliberate differences from QDoc, since the preview does not have a node tree
 * for the whole project:
 *
 *   - Link targets are not resolved. Every link keeps its raw target for display
 *     and the renderer emits an anchor with no `href`.
 *   - `\value` opens an implicit definition list. QDoc requires an enclosing
 *     `\list` of value style, which `\enum` supplies from the code parser.
 *   - Commands needing global knowledge (`\generatelist`, `\annotatedlist`,
 *     `\sincelist`) become placeholder nodes.
 */

const {
    INLINE_FORMATS,
    VERBATIM_BLOCKS,
    ADMONITIONS,
    TOPIC_COMMANDS,
    META_COMMANDS,
    UNSUPPORTED_COMMANDS,
    MARKUP_COMMANDS,
    DEPRECATED_COMMANDS,
    COMPARISON_CATEGORIES,
} = require('./commands');
const { applyMatch, substitute } = require('./macros');
const { ruleForMessage } = require('./rules');

/** Trailing punctuation `getArgument()` strips from a bare argument. */
const TRAILING_PUNCT = '.,:;!?';

/**
 * Languages QDoc's own code markers recognise, so `\code [cpp]` needs no entry in
 * `codelanguages`. From `CppCodeMarker::recognizeLanguage` (`c`, `cpp`),
 * `QmlCodeMarker::recognizeLanguage` (`qml`) and `CodeMarker::recognizeLanguage`
 * (`text`).
 */
const BUILTIN_CODE_LANGUAGES = new Set(['c', 'cpp', 'qml', 'text']);

/**
 * Ceilings on the two constructs that splice text into the input and re-parse
 * it. QDoc has no guard on either — `expandMacro()` rewinds onto its own
 * expansion, and `DocParser::include()` splices unconditionally — so a macro
 * that reintroduces its own invocation, or a section that includes itself,
 * hangs QDoc too. A preview must not hang; past the cap the construct stops
 * expanding and a problem says why. The largest legitimate counts measured
 * over Qt are orders of magnitude below both limits.
 */
const MAX_MACRO_EXPANSIONS = 1000;
const MAX_INCLUDE_SPLICES = 100;

class Parser {
    /**
     * @param {object} [context]
     * @param {Map<string, any>} [context.macros] macro table from `buildMacroTable`
     * @param {Set<string>} [context.defines] names considered defined by `\if`
     * @param {(name: string) => ({text: string, path: string}|null)} [context.resolveInclude]
     * @param {number} [context.tabSize]
     * @param {boolean} [context.fragment] the source is a `.qdocinc`, meant to be
     *   pulled into another file: `\1`..`\9` stand for arguments the caller passes and
     *   `//! [id]` marks the sections it can ask for, so both are shown rather than
     *   treated as mistakes
     * @param {boolean} [context.quoted] the source is material `\snippet` quotes
     *   verbatim, so an unknown command is a plain backslash in someone's shell
     *   command rather than a mistake
     * @param {boolean} [context.singleLineParagraph] the text is a section title or
     *   `\title`, QDoc's `InSingleLineParagraph` state, in which `\tm` is ignored
     */
    constructor(context = {}) {
        this.macros = context.macros || new Map();
        this.defines = context.defines || new Set();
        this.resolveInclude = context.resolveInclude || (() => null);
        this.tabSize = context.tabSize || 8;
        /** `codelanguages` from the configuration; empty means do not validate. */
        this.codeLanguages = context.codeLanguages || new Set();
        this.fragment = Boolean(context.fragment);
        /** The text is quoted verbatim by `\snippet`, so it is not markup at all. */
        this.quoted = Boolean(context.quoted);
        /**
         * QDoc's `InSingleLineParagraph`: a section title or `\title`. A sub-parser
         * given the whole of a section title starts in that state; `\title` switches
         * into it and `closePara()` — QDoc's `leavePara()` — switches back.
         */
        this.baseSingleLineParagraph = Boolean(context.singleLineParagraph);
        this.singleLineParagraph = this.baseSingleLineParagraph;
        this.includeSplices = 0;
        this.macroExpansions = 0;
    }

    /**
     * @param {string} source doc comment body
     * @returns {{topics: Array, metas: Map, brief: Array|null, title: string|null,
     *            subtitle: string|null, body: Array, problems: Array,
     *            isInternal: boolean}}
     */
    parse(source) {
        this.input = source;
        this.originalLength = source.length;
        // Macro expansion and `\include` splice text into `input`, which shifts
        // every offset after the splice. The edit log lets `warn()` translate a
        // position in the mutated buffer back to one in the original comment, so
        // diagnostics land on the line the author actually wrote.
        this.edits = [];
        this.pos = 0;
        this.topics = [];
        this.metas = new Map();
        this.brief = null;
        this.briefOffset = undefined;
        this.title = null;
        this.subtitle = null;
        this.problems = [];
        /**
         * Every `\target` and `\keyword` name this comment registered, by original
         * offset. One map for both commands, as `DocParser::insertTarget` and
         * `insertKeyword` share `m_targetMap` — and per comment, as QDoc's is: a
         * `DocParser` is constructed per `Doc` (doc.cpp), so the same name in two
         * comments of one file is not a duplicate to a build.
         */
        this.targetMap = new Map();

        this.blocks = [];
        this.containers = [this.blocks];
        this.para = null;
        this.paraWrap = null;
        // Inline formatting currently open, innermost last.
        this.formatStack = [];
        // Block commands currently open, innermost last. Each entry is
        // `{name, at, reported}`: `at` anchors a missing-`\end` diagnostic on the
        // opening command, `reported` stops the end-of-parse sweep from repeating
        // a warning the mismatched-close unwind already gave.
        this.openBlocks = [];
        this.valueList = null;
        // `\brief` and `\title` are paragraph-scoped in QDoc, so their text is
        // collected by closePara() rather than read off a single line.
        this.captureInto = null;
        this.titleNodes = null;
        /** `\target` and `\keyword` names seen here, for duplicate detection. */
        this.targets = new Map();
        // The open `\quotefromfile`, and the step list of the listing being built out
        // of it. QDoc resets `m_quoter` once per comment, at the top of `parse()`.
        this.quoteSession = null;
        this.quoteGroup = null;

        this.run();
        this.closePara();
        // A fragment legitimately ends inside blocks its includer closes, the
        // mirror image of openImplicitList(), so only a whole comment is swept.
        if (!this.fragment) this.reportUnclosed();
        while (this.containers.length > 1) this.containers.pop();

        return {
            topics: this.topics,
            metas: this.metas,
            brief: this.brief,
            briefOffset: this.briefOffset,
            title: this.title,
            subtitle: this.subtitle,
            body: this.blocks,
            problems: this.problems,
            isInternal: this.metas.has('internal'),
        };
    }

    // ---------------------------------------------------------------- scanning

    get atEnd() {
        return this.pos >= this.input.length;
    }

    peek(offset = 0) {
        return this.input[this.pos + offset];
    }

    /**
     * Records a markup problem at the current position.
     * @param {string} message
     * @param {'error'|'warning'|'info'} [severity]
     * @param {number} [at] buffer offset, defaults to the cursor
     */
    warn(message, severity = 'warning', at = this.pos, rule, extra = undefined) {
        this.problems.push({
            ...extra,
            message,
            severity,
            rule: rule || ruleForMessage(message),
            offset: this.toOriginalOffset(at),
            synthetic: this.isSynthetic(at),
        });
    }

    /**
     * Records a problem and marks the spot in the rendered output, so the preview
     * shows *where* the markup went wrong instead of only listing it in the status
     * bar. `text` is what the author wrote, when there is something to show.
     */
    flag(message, severity = 'warning', { at, text, rule } = {}) {
        const id = rule || ruleForMessage(message);
        this.warn(message, severity, at === undefined ? this.pos : at, id);
        const node = { type: 'badmarkup', message, severity, rule: id, text: text || '' };
        if (this.para) this.appendInline(node);
        else this.currentContainer.push(node);
    }

    /** Notes that `[at, at+inserted)` replaced `removed` characters. */
    recordEdit(at, removed, inserted) {
        this.edits.push({ at, removed, inserted });
    }

    /**
     * Maps an offset in the mutated buffer back to the original comment text by
     * undoing the recorded edits in reverse order.
     */
    toOriginalOffset(offset) {
        let result = offset;
        for (let i = this.edits.length - 1; i >= 0; i--) {
            const { at, removed, inserted } = this.edits[i];
            if (result >= at + inserted) result += removed - inserted;
            else if (result > at) result = at; // inside the insertion: blame its start
        }
        return Math.max(0, Math.min(result, this.originalLength));
    }

    /** True when `offset` falls inside spliced-in text rather than the source. */
    isSynthetic(offset) {
        let result = offset;
        for (let i = this.edits.length - 1; i >= 0; i--) {
            const { at, removed, inserted } = this.edits[i];
            if (result >= at + inserted) result += removed - inserted;
            else if (result > at) return true;
        }
        return false;
    }

    skipSpacesOnLine() {
        while (!this.atEnd && (this.peek() === ' ' || this.peek() === '\t')) this.pos++;
    }

    skipSpacesOrOneEndl() {
        this.skipSpacesOnLine();
        if (this.peek() === '\r') this.pos++;
        if (this.peek() === '\n') {
            this.pos++;
            this.skipSpacesOnLine();
        }
    }

    skipAllSpaces() {
        while (!this.atEnd && /\s/.test(this.peek())) this.pos++;
    }

    /**
     * True when the rest of the current line is empty.
     *
     * `\r` counts as a line ending so that a CRLF source still separates
     * paragraphs. Offsets stay in the original coordinates rather than normalising
     * the buffer, because the linter maps them back onto the document.
     */
    isBlankLine() {
        let i = this.pos;
        while (i < this.input.length && (this.input[i] === ' ' || this.input[i] === '\t')) i++;
        return i >= this.input.length || this.input[i] === '\n' || this.input[i] === '\r';
    }

    isLeftBraceAhead() {
        let i = this.pos;
        let newlines = 0;
        while (i < this.input.length && /\s/.test(this.input[i])) {
            if (this.input[i] === '\n' && ++newlines > 1) return false;
            i++;
        }
        return this.input[i] === '{';
    }

    isLeftBracketAhead() {
        let i = this.pos;
        while (i < this.input.length && (this.input[i] === ' ' || this.input[i] === '\t')) i++;
        return this.input[i] === '[';
    }

    /** Reads `{...}` honouring nesting. Mirrors `getBracedArgument()`. */
    getBracedArgument({ verbatim = false } = {}) {
        if (this.peek() !== '{') return null;
        this.pos++;
        let depth = 0;
        let out = '';
        while (!this.atEnd) {
            const c = this.peek();
            if (c === '{') {
                depth++;
                out += c;
                this.pos++;
            } else if (c === '}') {
                depth--;
                if (depth < 0) {
                    this.pos++;
                    return out;
                }
                out += c;
                this.pos++;
            } else if (c === '\\' && !verbatim && this.expandMacroInPlace()) {
                // input was rewritten; continue from the same position
            } else {
                out += !verbatim && /\s/.test(c) ? ' ' : c;
                this.pos++;
            }
        }
        this.flag("Missing '}'", 'error');
        return out;
    }

    /** Mirrors `DocParser::getArgument()`. */
    getArgument({ verbatim = false } = {}) {
        this.skipSpacesOrOneEndl();
        const braced = this.getBracedArgument({ verbatim });
        if (braced !== null) return braced.trim().replace(/\s+/g, ' ');

        const start = this.pos;
        let depth = 0;
        let out = '';
        while (!this.atEnd && (depth > 0 || !/\s/.test(this.peek()))) {
            const c = this.peek();
            if (c === '(' || c === '[' || c === '{') {
                depth++;
                out += c;
                this.pos++;
            } else if (c === ')' || c === ']' || c === '}') {
                depth--;
                if (this.pos === start || depth >= 0) {
                    out += c;
                    this.pos++;
                } else break;
            } else if (c === '\\' && !verbatim && this.expandMacroInPlace()) {
                // rewritten in place
            } else {
                out += c;
                this.pos++;
            }
        }
        // QDoc drops a trailing sentence punctuation mark and a possessive `'s`,
        // so `\l QString.` links to QString rather than "QString.".
        if (out.length > 1 && TRAILING_PUNCT.includes(this.input[this.pos - 1]) && !out.endsWith('...')) {
            out = out.slice(0, -1);
            this.pos--;
        }
        if (out.length > 2 && this.input.slice(this.pos - 2, this.pos) === "'s") {
            out = out.slice(0, -2);
            this.pos -= 2;
        }
        return out.trim().replace(/\s+/g, ' ');
    }

    /**
     * An argument only if one appears before the end of the line.
     *
     * A following command is not an argument: `\list \li One` read `\li` as the list
     * style and left `One` adrift after an empty list.
     *
     * Neither is a `//!` comment — the case QDoc fixed for `\list`, where the `//`
     * became the style and the comment text leaked into the page. Comments are
     * already stripped before this parser sees them, so that guard only keeps the
     * primitive faithful.
     */
    getOptionalArgument() {
        this.skipSpacesOnLine();
        if (this.atEnd) return null;
        if (this.peek() === '\n' || this.peek() === '\r') return null;
        if (this.peek() === '\\' && /[0-9A-Za-z]/.test(this.input[this.pos + 1] || '')) return null;
        if (this.input.startsWith('//!', this.pos)) return null;
        return this.getArgument();
    }

    getBracketedArgument() {
        this.skipSpacesOnLine();
        if (this.peek() !== '[') return null;
        this.pos++;
        let out = '';
        let depth = 0;
        while (!this.atEnd) {
            const c = this.peek();
            if (c === '[') depth++;
            else if (c === ']') {
                if (depth === 0) {
                    this.pos++;
                    return out;
                }
                depth--;
            }
            out += c;
            this.pos++;
        }
        this.flag("Missing ']'", 'error');
        return out;
    }

    /**
     * Reads the argument list of `\sa`, mirroring `DocParser::parseAlso()`.
     *
     * The list is read argument by argument rather than line by line, which is what
     * makes the documented forms work: a trailing comma continues the list on the
     * next line, and `{target}` and `{text}` may sit on different lines because
     * `isLeftBraceAhead()` crosses one newline. Taking the rest of the line instead
     * dropped every entry after the first and left its braces in the page.
     *
     * `//!` comments are skipped, since Qt uses them to disable one entry of a list.
     *
     * Repeated targets are dropped, as `Generator::generateAlsoList()` does with its
     * `used` set. QDoc does that at render time, but the check for a link pointing at
     * the thing being documented is a separate pass here, over `node.links`; deduping
     * at the source keeps the two agreeing, so a repeated self-link warns once.
     */
    parseAlso(backslashAt) {
        const links = [];
        const seen = new Set();

        // `line_comment()` in QDoc: skips spaces first, so the cursor moves either
        // way.
        const atLineComment = () => {
            this.skipSpacesOnLine();
            return this.input.startsWith('//!', this.pos);
        };
        const skipToNewline = () => {
            while (!this.atEnd && this.peek() !== '\n') this.pos++;
        };

        this.skipSpacesOnLine();
        while (!this.atLineEnd()) {
            const entryStart = this.pos;
            let target;
            let text;
            let skipMe = false;

            // `[QML] {Popup::}{popupType}`: the bracket is `\l`'s genus or module
            // qualifier (`LinkAtom::resolveSquareBracketParams`), and `\sa` takes
            // the same links. QDoc's own `parseAlso()` reads the bracket as a
            // target and warns "Missing comma" — the very warning Qt's global
            // `spurious` exists to silence — so the accepted syntax, not the
            // parser's stumble over it, is what is mirrored here.
            let genus = '';
            if (this.peek() === '[') {
                genus = this.getBracketedArgument();
                this.skipSpacesOnLine();
            }

            if (this.peek() === '{') {
                target = this.getArgument();
                if (this.isLeftBraceAhead()) {
                    text = this.getArgument();
                    // Supports `\l{QString::}{count()}`: the halves make one target.
                    if (target.endsWith('::')) target += text;
                } else {
                    text = target;
                }
            } else {
                target = this.getArgument();
                text = cleanLink(target);
                // Prose joining two targets, not targets themselves.
                if (target === 'and' || target === '.') skipMe = true;
            }

            if (!skipMe && target && !seen.has(target)) {
                seen.add(target);
                links.push(genus ? { target, text, genus } : { target, text });
            }

            this.skipSpacesOnLine();
            if (atLineComment()) skipToNewline();

            if (this.peek() === ',') {
                this.pos++;
                if (atLineComment()) skipToNewline();
                // What allows the list to continue on the next line.
                this.skipSpacesOrOneEndl();
            } else if (this.closesTheSentence()) {
                // `getArgument()` drops a trailing sentence mark and rewinds onto it, so
                // the cursor can be sitting on the full stop that ends the sentence
                // rather than where a separator should have been. QDoc reports a missing
                // comma here, which sends the writer looking for the wrong thing: what
                // the markup needs is the mark gone.
                this.warn(
                    `A trailing '${this.peek()}' is not needed in '\\sa'`,
                    'hint',
                    backslashAt,
                    'sa-trailing-punctuation'
                );
                this.skipToLineEnd();
            } else if (!this.atLineEnd()) {
                this.flag("Missing comma in '\\sa'", 'warning', {
                    at: backslashAt,
                    text: '\\sa',
                });
            }

            // The preview re-parses on every keystroke, so half-typed markup must not
            // be able to spin here. QDoc has no such guard and does not need one.
            if (this.pos === entryStart) {
                this.pos++;
                break;
            }
        }
        return links;
    }

    /**
     * Optional `[language]` argument, mirroring `DocParser::getLanguageArgument()`:
     * in brackets, on the command's own line, case-insensitive. Shared by `\code`
     * and, since Qt 6.11, by `\snippet`, `\quotefile` and `\quotefromfile`, which
     * use it to override the marker their file name would otherwise choose.
     *
     * Returns `''` when no language is given.
     */
    readLanguageArgument(cmdName, backslashAt) {
        if (!this.isLeftBracketAhead()) return '';
        const lang = (this.getBracketedArgument() || '').toLowerCase();
        // QDoc stays quiet for the languages its own markers handle, whatever
        // `codelanguages` says; for the rest, that list is the only authority, and
        // without one there is nothing to check against.
        if (
            lang &&
            !BUILTIN_CODE_LANGUAGES.has(lang) &&
            this.codeLanguages.size &&
            !this.codeLanguages.has(lang)
        ) {
            this.flag(`Unrecognized markup language '${lang}'`, 'warning', {
                rule: 'code-language',
                at: backslashAt,
                text: `\\${cmdName} [${lang}]`,
            });
        }
        return lang;
    }

    /** True at a line ending or the end of input. `\r` counts, so CRLF behaves. */
    atLineEnd() {
        return this.atEnd || this.peek() === '\n' || this.peek() === '\r';
    }

    /** Advances to the line ending, leaving it unconsumed. */
    skipToLineEnd() {
        while (!this.atLineEnd()) this.pos++;
    }

    /**
     * True when the cursor sits on a sentence mark that closes the line — the one
     * `getArgument()` stripped from the argument and rewound onto.
     */
    closesTheSentence() {
        if (!TRAILING_PUNCT.includes(this.peek())) return false;
        let i = this.pos + 1;
        while (i < this.input.length && (this.input[i] === ' ' || this.input[i] === '\t')) i++;
        return i >= this.input.length || this.input[i] === '\n' || this.input[i] === '\r';
    }

    /** Mirrors `getRestOfLine()`, including backslash line continuation. */
    getRestOfLine() {
        this.skipSpacesOnLine();
        let out = '';
        let simplify = false;
        for (;;) {
            let line = '';
            let continued = false;
            while (!this.atLineEnd()) {
                if (this.peek() === '\\' && this.isLineContinuation()) {
                    this.pos++;
                    this.skipSpacesOnLine();
                    continued = true;
                    break;
                }
                line += this.input[this.pos++];
            }
            out += (out ? ' ' : '') + line;
            if (this.peek() === '\r') this.pos++;
            if (this.peek() === '\n') this.pos++;
            if (!continued) break;
            simplify = true;
            // A blank line after a continuation belongs to the line ending, not to
            // the argument. Scanning it as content dropped everything read so far.
            while (this.peek() === '\r' || this.peek() === '\n') this.pos++;
            this.skipSpacesOnLine();
        }
        return simplify ? out.trim().replace(/\s+/g, ' ') : out.trim();
    }

    /**
     * True when the backslash at the cursor ends the line, making it a
     * continuation. The carriage return of a CRLF source is part of the line
     * ending: reading it as content made the same markup parse differently on
     * Windows, silently dropping the leading words of the argument.
     */
    isLineContinuation() {
        let i = this.pos + 1;
        while (i < this.input.length && (this.input[i] === ' ' || this.input[i] === '\t')) i++;
        return i >= this.input.length || this.input[i] === '\n' || this.input[i] === '\r';
    }

    /**
     * Argument of a meta command, mirroring `getMetaCommandArgument()`: it runs to
     * the end of the line, but keeps going across newlines while parentheses are
     * unbalanced, so `\relates QFoo::bar(int,\n int)` stays in one piece.
     *
     * Unlike `getRestOfLine()` this does not honour trailing-backslash
     * continuation, matching QDoc.
     */
    getMetaCommandArgument(cmdStr) {
        this.skipSpacesOnLine();
        const begin = this.pos;
        let parenDepth = 0;

        while (this.pos < this.input.length && (this.peek() !== '\n' || parenDepth > 0)) {
            const c = this.peek();
            if (c === '(') parenDepth++;
            else if (c === ')') parenDepth--;
            else if (c === '\\' && this.expandMacroInPlace()) continue;
            this.pos++;
        }
        if (this.pos === this.input.length && parenDepth > 0) {
            this.pos = begin;
            this.warn(`Unbalanced parentheses in '${cmdStr}'`);
        }
        const text = this.input.slice(begin, this.pos).trim().replace(/\s+/g, ' ');
        this.skipSpacesOnLine();
        return text;
    }

    /** Raw text up to `\end<name>`, consuming the terminator. */
    getUntilEnd(name) {
        const terminator = `\\end${name}`;
        const at = this.input.indexOf(terminator, this.pos);
        let text;
        if (at === -1) {
            text = this.input.slice(this.pos);
            this.pos = this.input.length;
            this.flag(`Missing '${terminator}'`, 'error', { rule: 'unterminated-block',
                at: at === -1 ? this.pos : at,
                text: terminator,
            });
        } else {
            text = this.input.slice(this.pos, at);
            this.pos = at + terminator.length;
        }
        return text;
    }

    // ------------------------------------------------------------------ macros

    /**
     * When the backslash at the cursor names a macro with a default definition,
     * splices the expansion into the input so it is re-parsed, exactly as
     * `DocParser::expandMacro()` does. Returns true when the input was rewritten.
     */
    expandMacroInPlace() {
        const start = this.pos;
        let i = this.pos + 1;
        let name = '';
        while (i < this.input.length && /[0-9A-Za-z]/.test(this.input[i])) name += this.input[i++];
        if (!name) {
            // `\\` escapes a backslash, inside an argument as much as in body text.
            // `DocParser::expandMacro()` deletes the second one and reports that
            // nothing expanded, so the caller emits a single literal backslash and
            // then reads the rest as text. Without this, `\l {x}{\\borderedimage}`
            // expanded the macro it was quoting — which is how QDoc's own manual
            // ended up rendering an image where it means to print a command name.
            if (this.input[this.pos + 1] === '\\') {
                this.recordEdit(this.pos + 1, 1, 0);
                this.input = this.input.slice(0, this.pos + 1) + this.input.slice(this.pos + 2);
            }
            return false;
        }
        const macro = this.macros.get(name);
        if (!macro || !macro.def) return false;

        if (this.macroExpansions >= MAX_MACRO_EXPANSIONS) {
            if (this.macroExpansions === MAX_MACRO_EXPANSIONS) {
                this.macroExpansions++;
                this.flag(
                    `Macro '\\${name}' expanded ${MAX_MACRO_EXPANSIONS} times — ` +
                        'recursive definition? Expansion stopped.',
                    'error',
                    { at: start, text: `\\${name}` }
                );
            }
            return false;
        }
        this.macroExpansions++;

        this.pos = i;
        const args = this.readMacroArguments(macro);
        let expanded = substitute(macro.def, args);
        if (macro.match) expanded = applyMatch(expanded, macro.match);
        this.recordEdit(start, this.pos - start, expanded.length);
        this.input = this.input.slice(0, start) + expanded + this.input.slice(this.pos);
        this.pos = start;
        return true;
    }

    readMacroArguments(macro) {
        const args = [];
        const start = this.pos;
        for (let n = 0; n < macro.params; n++) {
            const before = this.pos;
            const arg = this.getArgument();
            // Nothing consumed means the argument was not there at all.
            if (!arg && this.pos === before) break;
            args.push(arg);
        }
        if (args.length < macro.params) {
            this.flag(
                `Macro '\\${macro.name}' invoked with too few arguments ` +
                    `(expected ${macro.params}, got ${args.length})`,
                'warning',
                { at: start, text: `\\${macro.name}` }
            );
        }
        return args;
    }

    // -------------------------------------------------------- tree maintenance

    get currentContainer() {
        // Malformed markup can unbalance the container stack. A preview must keep
        // rendering rather than throw, so fall back to the document root.
        if (!this.containers.length) this.containers.push(this.blocks);
        return this.containers[this.containers.length - 1];
    }

    /** Pops a container only when this parser pushed one. */
    popContainer() {
        if (this.containers.length > 1) this.containers.pop();
    }

    pushBlock(node) {
        this.closePara();
        this.currentContainer.push(node);
    }

    /**
     * Appends a part to the code block the cursor is sitting after, mirroring
     * `DocParser::appendToCode()`: QDoc concatenates onto the last atom when that atom
     * is code, and starts a new one otherwise. `m_lastAtom` is refreshed to the real
     * last atom before every command, so plain adjacency is what decides — a blank line
     * between two snippets does not separate them, because it emits no atom, while a
     * paragraph of prose does.
     *
     * A lone construct keeps the node shape it always had; a group appears only once
     * something lands next to it.
     */
    appendCodePart(part) {
        const container = this.currentContainer;
        const last = container[container.length - 1];

        if (last && last.type === 'codegroup') {
            last.parts.push(part);
            return;
        }
        const absorbed = codePartFor(last);
        if (absorbed) {
            container[container.length - 1] = { type: 'codegroup', parts: [absorbed, part] };
            return;
        }
        // Nothing to join, so stay in the shape a single construct has always had. A gap
        // has no such shape and becomes a group of one, which is what QDoc does too:
        // `appendToCode()` creates a bare code atom for a `\dots` that follows no
        // listing at all.
        container.push(nodeForCodePart(part));
    }

    /**
     * Routes `\dots` and `\codeline`, which mark a gap rather than quote anything.
     *
     * While a `\quotefromfile` is the block being extended, the gap has to join its
     * `steps`: those walk one file in order, and a `\printuntil` after a `\dots` must
     * come out after it. Anywhere else the gap is a part in its own right.
     *
     * No `closePara()` here. `CMD_DOTS` and `CMD_CODELINE` are the only quoting
     * commands that do not call `leavePara()`.
     */
    appendGapToCode(step, part) {
        if (this.quoteGroup && this.quoteGroupIsCurrent()) {
            this.quoteGroup.push(step);
            return;
        }
        this.appendCodePart(part);
    }

    /**
     * Opens the quoting session a `\quotefromfile` starts.
     *
     * The session is this parser's `Quoter`: one file, one cursor, shared by however
     * many listings the steps end up split across. QDoc keeps exactly one
     * (`DocParser`'s `Quoter m_quoter`), quite separate from where the text lands.
     * Both pointers are set here and nowhere else, so a second `\quotefromfile`
     * cannot leave half of the old session behind.
     */
    startQuoteSession(node) {
        this.quoteSession = { file: node.file, lang: node.lang, groups: [node.steps] };
        node.session = this.quoteSession;
        node.group = 0;
        this.quoteGroup = node.steps;
    }

    /**
     * Whether the listing being built is still the one the cursor sits after.
     *
     * Compared by the `steps` array, not by the node: `appendCodePart()` replaces a
     * node with a spread copy when something lands beside it, so the node the
     * session started with may no longer be in the tree — but the array it shares
     * with the session survives that copy.
     */
    quoteGroupIsCurrent() {
        const container = this.currentContainer;
        const last = container[container.length - 1];
        if (!last || !this.quoteGroup) return false;
        if (last.steps === this.quoteGroup) return true;
        if (last.type === 'codegroup') {
            const tail = last.parts[last.parts.length - 1];
            return Boolean(tail && tail.steps === this.quoteGroup);
        }
        return false;
    }

    /**
     * The step list a `\print*` or `\skip*` belongs to, opening a new listing when
     * something has come between it and the last one.
     *
     * This is `appendToCode()`'s test, `isCode(m_lastAtom)`, and the separator is
     * therefore *code*, not *prose*: a `\code` block or a `\snippet` in between
     * concatenates into one listing, while a paragraph, a heading or a `\badcode`
     * starts a fresh one. Going through `appendCodePart()` gets all of those right,
     * and keeps the new listing in document order.
     */
    quoteGroupForStep(backslashAt) {
        if (this.quoteGroupIsCurrent()) return this.quoteGroup;

        const session = this.quoteSession;
        const steps = [];
        session.groups.push(steps);
        this.appendCodePart({
            kind: 'quote',
            mode: 'open',
            file: session.file,
            steps,
            lang: session.lang,
            session,
            group: session.groups.length - 1,
            offset: this.toOriginalOffset(backslashAt),
        });
        this.quoteGroup = steps;
        return steps;
    }

    openPara() {
        if (!this.para) {
            // `enterPara()` ends an open value list, with two exceptions. A paragraph
            // that is the first thing inside the current item belongs to it — QDoc tests
            // the last atom for `ListItemLeft`, `DivLeft` or `DetailsLeft`, and here the
            // item's container is still empty. And an admonition always belongs to the
            // value it follows (QTBUG-145755). So a value's own description stays in the
            // table, while a second paragraph after it ends the table.
            if (this.valueList && !this.paraWrap && this.currentContainer.length) {
                this.closeValueList();
            }
            this.para = [];
            this.formatStack = [];
        }
        return this.para;
    }

    /** Destination for inline nodes: the innermost open formatting run. */
    get inlineTarget() {
        this.openPara();
        if (this.formatStack.length) {
            return this.formatStack[this.formatStack.length - 1].children;
        }
        return this.para;
    }

    appendInline(node) {
        this.inlineTarget.push(node);
    }

    appendText(text) {
        if (!text) return;
        const target = this.inlineTarget;
        const last = target[target.length - 1];
        if (last && last.type === 'text') last.value += text;
        else target.push({ type: 'text', value: text });
    }

    /**
     * Appends a single space, collapsing runs of whitespace the way
     * `DocParser::appendChar()` does. Without this, a line break plus the next
     * line's indentation would survive as a long gap in the rendered text.
     */
    appendSpace() {
        const target = this.inlineTarget;
        const last = target[target.length - 1];
        if (last && last.type === 'text') {
            if (!last.value.endsWith(' ')) last.value += ' ';
            return;
        }
        target.push({ type: 'text', value: ' ' });
    }

    closePara() {
        if (!this.para) return;
        const children = trimInline(this.para);
        this.para = null;
        this.formatStack = [];

        // `\brief` and `\title` claim the paragraph they opened rather than adding
        // it to the body.
        if (this.captureInto) {
            const slot = this.captureInto;
            this.captureInto = null;
            this.paraWrap = null;
            this.singleLineParagraph = this.baseSingleLineParagraph;
            if (children.length) {
                if (slot === 'brief') {
                    this.brief = children;
                } else {
                    this.titleNodes = children;
                    this.title = flattenText(children);
                }
            }
            return;
        }

        if (!children.length) {
            this.paraWrap = null;
            return;
        }
        const node = { type: 'para', children };
        if (this.paraWrap) {
            this.currentContainer.push({
                type: 'admonition',
                kind: this.paraWrap,
                children: [node],
            });
            this.paraWrap = null;
        } else {
            this.currentContainer.push(node);
        }
    }

    closeValueList() {
        if (this.valueList) {
            this.closePara();
            this.popContainer();
            this.valueList = null;
        }
    }

    // ------------------------------------------------------------- main loop

    run() {
        while (!this.atEnd) {
            const ch = this.peek();
            if (ch === '\\') {
                this.handleBackslash();
                continue;
            }
            if (ch === '\n') {
                this.pos++;
                if (this.isBlankLine()) {
                    // A blank line ends the paragraph, and nothing else: QDoc's blank
                    // line is `leavePara()` alone, which does not touch an open value
                    // list. Ending that list is `enterPara()`'s job, mirrored in
                    // `openPara()` — closing it here put every `\value` separated by a
                    // blank line into a table of its own.
                    this.closePara();
                    while (!this.atEnd && /[ \t\r]/.test(this.peek())) this.pos++;
                } else if (this.para) {
                    // Only within a paragraph is the line break a space. QDoc skips
                    // whitespace outright while `m_paragraphState == OutsideParagraph`,
                    // and only real content calls `enterPara()` — so the newline before
                    // the next `\value` must not open a paragraph, which would end the
                    // value list the way any second paragraph does.
                    this.appendSpace();
                }
                continue;
            }
            // `//!` inside a documentation comment comments out the rest of the
            // line, which Qt uses to disable a command without deleting it — as in
            // `//!    \nativetype QQmlTableModel`. Mirrors the `case '/'` branch of
            // `DocParser::parse()`.
            if (ch === '/' && this.peek(1) === '/' && this.peek(2) === '!') {
                const commentAt = this.pos;
                this.pos += 2;
                const rest = this.getRestOfLine();
                // Leave the newline for the main loop, so it still separates lines.
                if (this.input[this.pos - 1] === '\n') this.pos--;
                // In a fragment these comments are structure, not a way of disabling
                // something: `//! [linux]` opens or closes the section a caller names
                // in `\include supported-platforms.qdocinc linux`. Showing them is
                // the only way to tell from the preview which part goes where.
                // `getRestOfLine()` starts after `//`, so the `!` is still there.
                const marker = this.fragment && /^!\s*\[(.+)\]\s*$/.exec(rest);
                if (marker) {
                    this.closePara();
                    this.currentContainer.push({
                        type: 'sectionmarker',
                        name: marker[1].trim(),
                        offset: this.toOriginalOffset(commentAt),
                    });
                }
                continue;
            }
            if (ch === '\r') {
                this.pos++;
                continue;
            }
            if (ch === ' ' || ch === '\t') {
                this.pos++;
                if (this.para) this.appendSpace();
                continue;
            }
            this.appendText(ch);
            this.pos++;
        }
    }

    handleBackslash() {
        const backslashAt = this.pos;
        this.pos++;
        let name = '';
        while (!this.atEnd && /[0-9A-Za-z]/.test(this.peek())) name += this.input[this.pos++];

        if (!name) {
            // `\\` escapes a backslash, `\ ` a space, `\{` a brace, and so on.
            const next = this.peek();
            if (next === undefined) return;
            if (next === '\\') {
                this.appendText('\\');
                this.pos++;
            } else if (/\s/.test(next)) {
                this.skipAllSpaces();
                this.appendSpace();
            } else {
                this.appendText(next);
                this.pos++;
            }
            return;
        }

        // QDoc still accepts these, with advice attached. The two announced for
        // removal go through `Location::report()`, which is a notice rather than a
        // warning and is emitted once per message, so they are quieter here too.
        if (DEPRECATED_COMMANDS.has(name)) {
            const announced = name === 'instantiates' || name === 'tableofcontents';
            this.warn(DEPRECATED_COMMANDS.get(name), announced ? 'info' : 'warning', backslashAt);
        }

        if (this.dispatch(name, backslashAt)) return;

        // Not markup: try a macro, then topic/meta commands, then give up.
        const macro = this.macros.get(name);
        if (macro) {
            // The macro is defined; it is its *value* that is missing, because the
            // definition reads a variable only the build supplies —
            // `macro.macOSMinVersion = $QT_SUPPORTED_MIN_MACOS_VERSION` in qtdoc.
            // Expanding to nothing would be indistinguishable from a value that is
            // genuinely empty, so the name is shown in its place and the renderer marks
            // it as waiting for a value. Not a warning: the markup is correct.
            // No arguments to consume: `params` counts the `\1`..`\7` markers in the
            // definition, and a definition holding one is never empty, so a macro that
            // reaches here never took any.
            if (macro.unresolved) {
                this.pos = backslashAt + 1 + name.length;
                this.appendInline({
                    type: 'unresolvedmacro',
                    name,
                    variables: macro.variables || [],
                });
                return;
            }
            if (!macro.def && macro.raw === null) {
                this.flag(`Macro '${name}' does not have a default definition`, 'warning', {
                    at: backslashAt,
                    text: `\\${name}`,
                });
            }
            this.pos = backslashAt;
            if (macro.raw !== null && !macro.def) {
                this.pos = backslashAt + 1 + name.length;
                const args = this.readMacroArguments(macro);
                this.appendInline({ type: 'raw', html: substitute(macro.raw, args), inline: true });
                return;
            }
            if (this.expandMacroInPlace()) return;
            this.pos = backslashAt + 1 + name.length;
        }

        if (TOPIC_COMMANDS.has(name)) {
            this.readTopic(name);
            return;
        }
        if (META_COMMANDS.has(name)) {
            this.readMeta(name);
            return;
        }
        // In a `.qdocinc`, `\1`..`\9` are the arguments whoever writes
        // `\include file {section} {value}` supplies — `expandArgumentsInString()`
        // fills them in. Read on its own there is nothing to fill them with, so the
        // placeholder is shown as what it is instead of being called a mistake.
        if (this.fragment && /^[1-9]$/.test(name)) {
            this.appendInline({ type: 'parameter', index: Number(name) });
            return;
        }
        // Nothing in quoted material is markup, so a backslash is just a backslash:
        // `cd C:\path\to\Qt` is a line someone will read, not three bad commands.
        if (this.quoted) {
            this.appendText(`\\${name}`);
            return;
        }
        // Marked rather than printed plainly: an unknown command is usually a typo
        // such as `\\macOS` for `\\macos`, and it should stand out where it appears.
        // A name that looks like a macro invocation is reported as one, matching how
        // QDoc words the two cases.
        const looksLikeMacro = /[A-Z]/.test(name) && this.macros.size > 0;
        this.flag(
            looksLikeMacro ? `Unknown macro '${name}'` : `Unknown command '\\${name}'`,
            'warning',
            { at: backslashAt, text: `\\${name}` }
        );
    }

    /**
     * Handles a markup command. Returns false when `name` is not markup, so the
     * caller can try macros and topic/meta commands.
     */
    dispatch(name, backslashAt) {
        if (!MARKUP_COMMANDS.has(name)) {
            // `\brief`, `\title` and friends are meta commands but appear in the
            // markup table too; let the caller route them.
            return false;
        }

        // --- inline formatting -------------------------------------------------
        if (INLINE_FORMATS.has(name)) {
            const style = INLINE_FORMATS.get(name);
            this.openPara();
            if (name === 'c' || name === 'tt') {
                const text = this.getArgument({ verbatim: true });
                this.appendInline({ type: 'code', text, inline: true });
            } else if (name === 'tm' && this.singleLineParagraph) {
                // "In section titles, the \tm command is ignored and its argument
                // rendered as-is." A trademark symbol in a heading would also land in
                // the anchor the heading generates.
                this.appendText(this.getArgument());
            } else {
                const text = this.getArgument();
                this.appendInline({
                    type: 'format',
                    style,
                    children: [{ type: 'text', value: text }],
                    // `\a` names a parameter; the position lets the check that compares
                    // it against the signature point at the right place.
                    offset: this.toOriginalOffset(backslashAt),
                });
            }
            return true;
        }

        switch (name) {
            // --- sections ------------------------------------------------------
            case 'section1':
            case 'section2':
            case 'section3':
            case 'section4': {
                const level = Number(name.slice(-1));
                // `startSection()` calls `leaveValueList()` before anything else, then
                // `enterPara(Atom::SectionHeadingLeft, ...)` — so a title is a
                // paragraph, and `\c`, `\b` and `\l` in one render as markup. Reading
                // it as raw text put the backslashes on the page.
                this.closeValueList();
                const children = this.parseInlineFragment(this.getRestOfLine(), {
                    singleLineParagraph: true,
                });
                // Links and the anchor match a section by its plain title, so the
                // flattened text is what they need — `\l {The foo command}` finds
                // `\section1 The \c foo command`, which the raw line never did.
                const text = flattenText(children);
                this.pushBlock({
                    type: 'heading',
                    level,
                    text,
                    children,
                    id: slugify(text),
                });
                return true;
            }
            case 'endsection1':
            case 'endsection2':
            case 'endsection3':
            case 'endsection4':
                this.closePara();
                return true;

            // --- paragraph-scoped admonitions ----------------------------------
            case 'note':
            case 'warning':
            case 'important':
                this.closePara();
                this.paraWrap = ADMONITIONS.get(name);
                this.skipSpacesOrOneEndl();
                return true;

            // --- block admonitions --------------------------------------------
            case 'legalese':
            case 'quotation':
            case 'sidebar':
            case 'footnote': {
                this.closePara();
                const node = { type: 'admonition', kind: ADMONITIONS.get(name), children: [] };
                this.currentContainer.push(node);
                this.containers.push(node.children);
                this.openBlocks.push({ name, at: backslashAt });
                return true;
            }
            case 'endlegalese':
            case 'endquotation':
            case 'endsidebar':
            case 'endfootnote':
                this.closeContainer(name.slice(3), backslashAt);
                return true;

            case 'details': {
                this.closePara();
                // QDoc opens the summary with
                // `enterPara(Atom::DetailsSummaryLeft, ...)`, so it is a paragraph and
                // may hold formatting commands; it used to be plain text. With no
                // argument QDoc writes `...` as the summary.
                let summary = [{ type: 'text', value: '...' }];
                if (this.isLeftBraceAhead()) {
                    summary = this.parseInlineFragment(this.getArgument({ verbatim: true }));
                } else if (!this.isBlankLine()) {
                    // QDoc takes a summary only in braces; anything else is dropped.
                    this.flag("Expected '{' when parsing \\details argument", 'warning', {
                        at: backslashAt,
                        text: '\\details',
                    });
                    this.getRestOfLine();
                }
                const node = { type: 'details', summary, children: [] };
                this.currentContainer.push(node);
                this.containers.push(node.children);
                this.openBlocks.push({ name: 'details', at: backslashAt });
                return true;
            }
            case 'enddetails':
                this.closeContainer('details', backslashAt);
                return true;

            case 'div': {
                this.closePara();
                const attrs = this.isLeftBraceAhead() ? this.getArgument() : '';
                const node = { type: 'div', attrs, children: [] };
                this.currentContainer.push(node);
                this.containers.push(node.children);
                this.openBlocks.push({ name: 'div', at: backslashAt });
                return true;
            }
            case 'enddiv':
                this.closeContainer('div', backslashAt);
                return true;

            case 'notranslate': {
                // `startFormat(ATOM_FORMATTING_NOTRANSLATE, cmd)`, so it takes an
                // argument the way `\c` and `\b` do. Ignoring it left the braces in
                // the page: `\notranslate {\\section1}` read as `{\section1}`.
                // Re-parsed rather than flattened, since it wraps prose that may
                // itself hold a link.
                this.openPara();
                const text = this.getArgument({ verbatim: true });
                this.appendInline({
                    type: 'format',
                    style: 'notranslate',
                    children: this.parseInlineFragment(text),
                });
                return true;
            }

            // --- verbatim blocks ----------------------------------------------
            case 'code':
            case 'badcode':
            case 'qml':
            case 'cpp':
            case 'cpptext': {
                this.closePara();
                // Of the verbatim blocks only `\code` takes a language. Anything else
                // after the command is code: `\code Q` in qqml.cpp really does mean a
                // line holding `Q`, and reading it as a language both lost the line and
                // invented a warning.
                const lang = name === 'code' ? this.readLanguageArgument(name, backslashAt) : '';
                // Whatever else is on the line is an argument list, substituted into
                // `\1`..`\9` in the block — `getCode()` passes it through
                // `expandArgumentsInString()`. That is how qqml.cpp writes
                // `\code Q` over a body containing `\1_NAMESPACE`: splitting the macro
                // name keeps moc from seeing it, and the block still reads
                // `Q_NAMESPACE`.
                const parameters = this.getMetaCommandArgument(`\\${name}`)
                    .split(' ')
                    .filter(Boolean);
                const endName = name === 'badcode' ? 'code' : name;
                const raw = expandArgumentsInString(untabify(this.getUntilEnd(endName), this.tabSize), parameters);
                this.currentContainer.push({
                    type: 'code',
                    lang: lang || defaultLanguage(name),
                    text: dedent(raw),
                    bad: name === 'badcode',
                });
                return true;
            }
            case 'endcode':
            case 'endqml':
            case 'endcpp':
            case 'endcpptext':
                // Reached only when no verbatim block is open — a matched one is
                // consumed by getUntilEnd().
                return this.strayEnd(name, backslashAt);

            case 'raw': {
                this.closePara();
                const format = this.getOptionalArgument();
                if (!format) {
                    this.flag("Missing format name after '\\raw'", 'warning', {
                        at: backslashAt,
                        text: '\\raw',
                    });
                }
                const html = this.getUntilEnd('raw');
                if (!format || /html/i.test(format)) {
                    this.currentContainer.push({ type: 'raw', html });
                }
                return true;
            }
            case 'endraw':
                return this.strayEnd(name, backslashAt);

            case 'omit':
                this.closePara();
                this.getUntilEnd('omit');
                return true;
            case 'endomit':
                return this.strayEnd(name, backslashAt);

            // --- lists ---------------------------------------------------------
            case 'list': {
                this.closePara();
                this.closeValueList();
                const hint = this.getOptionalArgument();
                const parsed = parseListHint(hint);
                if (parsed.unrecognized) {
                    this.flag(`Unrecognized list style '${hint}'`, 'warning', { rule: 'list-style',
                        at: backslashAt,
                        text: `\\list ${hint}`,
                    });
                }
                const node = {
                    type: 'list',
                    style: parsed.style,
                    start: parsed.start,
                    prefix: parsed.prefix,
                    suffix: parsed.suffix,
                    items: [],
                };
                this.currentContainer.push(node);
                this.openBlocks.push({ name: 'list', at: backslashAt });
                this.listStack = this.listStack || [];
                this.listStack.push(node);
                return true;
            }
            case 'endlist': {
                this.closePara();
                if (this.listStack && this.listStack.length) {
                    const node = this.listStack[this.listStack.length - 1];
                    if (node._itemOpen) this.popContainer();
                    this.listStack.pop();
                    if (this.topOpenName() !== 'list') this.warnUnwind('list');
                    this.popOpen('list');
                } else {
                    this.flag("Unexpected '\\endlist'", 'warning', {
                        at: backslashAt,
                        text: '\\endlist',
                    });
                }
                return true;
            }

            case 'li':
            case 'o':
                this.handleListItem(backslashAt);
                return true;

            // --- tables --------------------------------------------------------
            case 'table': {
                this.closePara();
                this.closeValueList();
                const width = this.getOptionalArgument();
                const node = { type: 'table', width: width || null, rows: [], caption: null };
                this.currentContainer.push(node);
                this.openBlocks.push({ name: 'table', at: backslashAt });
                this.tableStack = this.tableStack || [];
                this.tableStack.push(node);
                return true;
            }
            case 'endtable': {
                this.closePara();
                if (this.tableStack && this.tableStack.length) {
                    const node = this.tableStack[this.tableStack.length - 1];
                    if (node._cellOpen) this.popContainer();
                    this.tableStack.pop();
                    if (this.topOpenName() !== 'table') this.warnUnwind('table');
                    this.popOpen('table');
                } else {
                    this.flag("Unexpected '\\endtable'", 'warning', {
                        at: backslashAt,
                        text: '\\endtable',
                    });
                }
                return true;
            }
            case 'header':
            case 'row':
                this.handleTableRow(name === 'header', backslashAt);
                return true;

            case 'caption': {
                const table = this.tableStack && this.tableStack[this.tableStack.length - 1];
                const text = this.getRestOfLine();
                if (table) table.caption = text;
                else this.pushBlock({ type: 'caption', text });
                return true;
            }

            // --- enum values ---------------------------------------------------
            case 'value':
                this.handleValue();
                return true;
            case 'omitvalue':
                this.closePara();
                this.getArgument();
                return true;

            // --- links ---------------------------------------------------------
            case 'l': {
                this.openPara();
                let params = null;
                if (this.isLeftBracketAhead()) params = this.getBracketedArgument();
                const target = this.getArgument();
                if (this.isLeftBraceAhead()) {
                    this.skipSpacesOrOneEndl();
                    // Read verbatim: the text is re-parsed as markup below, and QDoc
                    // treats it the same way — `startFormat(ATOM_FORMATTING_LINK)`
                    // hands `{...}` back to the main loop rather than expanding it as
                    // an argument. Expanding here as well applied every escape twice,
                    // so `{\\borderedimage}` lost its escape and then ran the macro.
                    const text = this.getBracedArgument({ verbatim: true });
                    this.appendInline({
                        type: 'link',
                        target,
                        params,
                        children: this.parseInlineFragment(text),
                    });
                } else {
                    this.appendInline({
                        type: 'link',
                        target,
                        params,
                        children: [{ type: 'text', value: cleanLink(target) }],
                    });
                }
                return true;
            }
            case 'link': {
                this.openPara();
                const target = this.getArgument();
                const node = { type: 'link', target, params: null, children: [] };
                this.appendInline(node);
                this.formatStack.push(node);
                this.skipSpacesOrOneEndl();
                return true;
            }
            case 'endlink': {
                for (let i = this.formatStack.length - 1; i >= 0; i--) {
                    if (this.formatStack[i].type === 'link') {
                        this.formatStack.length = i;
                        return true;
                    }
                }
                return true;
            }
            case 'sa': {
                this.closePara();
                this.closeValueList();
                const links = this.parseAlso(backslashAt);
                if (!links.length) {
                    // `generateAlsoList()` is wrapped in `if (!alsoList.isEmpty())`, so
                    // nothing is written. Without the guard a `\sa` holding only prose
                    // rendered as a bare "See also .".
                    this.warn("'\\sa' has no link targets", 'hint', backslashAt, 'sa-empty');
                    return true;
                }
                this.currentContainer.push({
                    type: 'seealso',
                    links,
                    // Read by the check for a link pointing at the documented thing.
                    offset: this.toOriginalOffset(backslashAt),
                });
                return true;
            }

            case 'target':
            case 'keyword': {
                const target = this.getRestOfLine();
                if (!target) {
                    this.flag(`Expected an argument for \\${name}`, 'warning', {
                        at: backslashAt,
                        text: `\\${name}`,
                    });
                    return true;
                }
                // Inside a table the anchor has to sit in a cell, or it is dropped.
                // QDoc checks this for `\target` only — `case CMD_KEYWORD` in
                // docparser.cpp does no such test — and Qt relies on that: qtqml's
                // debugging.qdoc puts nine `\keyword`s directly after a `\row`.
                if (
                    name === 'target' &&
                    this.tableStack &&
                    this.tableStack.length &&
                    this.topOpenName() === 'table' &&
                    !this.tableStack[this.tableStack.length - 1]._cellOpen
                ) {
                    this.flag(
                        'Found a \\target command outside table item in a table. Move the ' +
                            '\\target inside the \\li to resolve this warning.',
                        'warning',
                        { at: backslashAt, text: `\\${name} ${target}` }
                    );
                }
                // A name registered before warns and appends no atom
                // (`DocParser::insertTarget` returns early), so the duplicate is not
                // an anchor either. `relatedOffset` lets the diagnostic name the line
                // of the first occurrence.
                if (this.targetMap.has(target)) {
                    this.warn(
                        `Duplicate ${name} name '${target}'.`,
                        'warning',
                        backslashAt,
                        'duplicate-target',
                        { relatedOffset: this.targetMap.get(target) }
                    );
                    return true;
                }
                this.targetMap.set(target, this.toOriginalOffset(backslashAt));
                this.appendInline({ type: 'anchor', name: target, id: slugify(target) });
                return true;
            }

            // --- images --------------------------------------------------------
            case 'image':
            case 'inlineimage': {
                // `DocParser::cmd_image()`. A braced argument is the alt text.
                // `\image` also accepts the rest of the line as legacy caption
                // text; `\inlineimage` does not.
                const inline = name === 'inlineimage';
                if (inline) this.openPara();
                else this.closePara();

                const src = this.getArgument();
                let alt = '';
                let braced = false;
                if (this.isLeftBraceAhead()) {
                    braced = true;
                    alt = this.getArgument();
                } else if (!inline) {
                    alt = this.getRestOfLine();
                }
                if (alt.length > 1 && alt.startsWith('"') && alt.endsWith('"')) {
                    alt = alt.slice(1, -1);
                }

                const node = {
                    type: 'image',
                    src,
                    alt: alt || null,
                    // QDoc reports a missing description only when there was no
                    // braced argument and no text at all, so `{}` counts as a
                    // deliberate (if empty) description.
                    missingAltText: !braced && !alt,
                    inline,
                    offset: this.toOriginalOffset(backslashAt),
                };
                if (inline) this.appendInline(node);
                else this.currentContainer.push(node);
                return true;
            }

            // --- quoting -------------------------------------------------------
            // Each of the three takes an optional `[language]` before its file name,
            // which overrides the marker the file's extension would pick. It is what
            // lets a file QDoc cannot mark up — or one with an unconventional name —
            // be quoted as plain `[text]`.
            case 'snippet': {
                this.closePara();
                const lang = this.readLanguageArgument(name, backslashAt);
                const file = this.getArgument();
                const identifier = this.getRestOfLine();
                // Appends to the code block before it, if there is one — QDoc's
                // `appendToCode()`, which concatenates onto the last atom when that atom
                // is code. Two snippets in a row are one listing.
                this.appendCodePart({
                    kind: 'quote',
                    mode: 'snippet',
                    file,
                    identifier,
                    lang: lang || null,
                    offset: this.toOriginalOffset(backslashAt),
                });
                return true;
            }
            case 'quotefile': {
                this.closePara();
                const lang = this.readLanguageArgument(name, backslashAt);
                // `getArgument()`, as `CMD_QUOTEFILE` has it: the name may be
                // braced — `\quotefile{path}` — and the braces are not part of it.
                const file = this.getArgument();
                this.currentContainer.push({
                    type: 'quote',
                    mode: 'quotefile',
                    file,
                    lang: lang || null,
                    offset: this.toOriginalOffset(backslashAt),
                });
                return true;
            }
            case 'quotefromfile': {
                this.closePara();
                // The language sticks to the open quote, so the `\printline` and
                // `\print*` commands that follow inherit it — QDoc "remembers which
                // code language it is quoting from" until a new file is read.
                const lang = this.readLanguageArgument(name, backslashAt);
                // `getArgument()`, as `CMD_QUOTEFROMFILE` has it: the name may be
                // braced — `\quotefromfile{path}` — and the braces are not part of it.
                const file = this.getArgument();
                this.currentContainer.push({
                    type: 'quote',
                    mode: 'open',
                    file,
                    steps: [],
                    lang: lang || null,
                    offset: this.toOriginalOffset(backslashAt),
                });
                this.startQuoteSession(this.currentContainer[this.currentContainer.length - 1]);
                return true;
            }
            case 'printline':
            case 'printto':
            case 'printuntil':
            case 'skipline':
            case 'skipto':
            case 'skipuntil': {
                // `case CMD_PRINTUNTIL` leaves the paragraph first. That is what makes
                // prose separate two listings: an open paragraph lives in `this.para`,
                // not in the container, so until it is flushed the container's last node
                // is still the listing and the prose is invisible to the check.
                this.closePara();
                const pattern = this.getRestOfLine();
                if (this.quoteSession) {
                    this.quoteGroupForStep(backslashAt).push({ op: name, pattern });
                } else {
                    // Blame the command, not the cursor: the pattern has already been
                    // consumed by now, which put the mark on the following line.
                    this.flag(`'\\${name}' without a preceding '\\quotefromfile'`, 'warning', {
                        at: backslashAt,
                        text: `\\${name}`,
                    });
                }
                return true;
            }
            // `\dots` and `\codeline` mark a gap in the listing they follow. QDoc appends
            // both through `appendToCode()`, so they belong to whatever code block
            // precedes them — not, as here before, only to a `\quotefromfile`.
            case 'dots': {
                const arg = this.getOptionalArgument();
                const parsed = Number.parseInt(arg, 10);
                // `case CMD_DOTS` defaults the argument to "4" before `toInt()`.
                const indent = Number.isFinite(parsed) ? parsed : 4;
                this.appendGapToCode({ op: 'dots', pattern: String(indent) }, { kind: 'dots', indent });
                return true;
            }
            case 'codeline':
                this.appendGapToCode({ op: 'codeline' }, { kind: 'codeline' });
                return true;

            // --- file inclusion -----------------------------------------------
            case 'include':
            case 'input': {
                this.closePara();
                // `\include file {section} {arg1} … {arg9}` — the trailing braced
                // arguments replace `\1`..`\9` in the included text. Qt uses this
                // so a shared snippet can be parameterised, as in
                // `\include qdir.cpp {entrylist_memory_spike} {QString}`.
                const target = this.getArgument();
                let identifier = null;
                const parameters = [];
                if (this.isLeftBraceAhead()) {
                    identifier = this.getArgument();
                    while (this.isLeftBraceAhead() && parameters.length < 9) {
                        parameters.push(this.getArgument());
                    }
                } else {
                    identifier = this.getRestOfLine() || null;
                }
                this.handleInclude(target, identifier, parameters, backslashAt);
                return true;
            }

            // --- conditionals --------------------------------------------------
            case 'if': {
                const condition = this.getRestOfLine();
                this.conditionStack = this.conditionStack || [];
                const active = this.evaluateCondition(condition);
                this.conditionStack.push({ active, at: backslashAt });
                if (!active) this.skipToConditionBranch();
                return true;
            }
            case 'else': {
                // Reaching `\else` on an active branch means the rest is skipped.
                if (this.conditionStack && this.conditionStack.length) {
                    this.skipToEndif();
                    return true;
                }
                return this.strayEnd(name, backslashAt);
            }
            case 'endif':
                if (this.conditionStack && this.conditionStack.length) {
                    this.conditionStack.pop();
                    return true;
                }
                return this.strayEnd(name, backslashAt);

            // --- misc ----------------------------------------------------------
            case 'br':
                this.appendInline({ type: 'br' });
                return true;
            case 'hr':
                this.pushBlock({ type: 'hr' });
                return true;
            case 'unicode': {
                const arg = this.getArgument();
                const code = arg.startsWith('0x') ? parseInt(arg, 16) : parseInt(arg, 10);
                if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
                    this.appendText(String.fromCodePoint(code));
                } else {
                    this.flag(`Invalid Unicode character '${arg}' specified with '\\unicode'`,
                        'warning', { at: backslashAt, text: `\\unicode ${arg}` });
                }
                return true;
            }
            case 'span': {
                this.openPara();
                // Both verbatim, as with `\l`: QDoc reads the class with
                // `getArgument(Verbatim)` and leaves the text to the main loop, which
                // is what re-parsing it here stands in for.
                const cls = this.getArgument({ verbatim: true });
                const text = this.getArgument({ verbatim: true });
                this.appendInline({
                    type: 'format',
                    style: 'span',
                    cls,
                    children: this.parseInlineFragment(text),
                });
                return true;
            }
            case 'meta': {
                // Two braced arguments — `\meta {name} {value}`. Taking the value as
                // the rest of the line kept its braces, so `\meta {tags} {a b}`
                // recorded `{a b}`.
                const key = this.getArgument();
                const value = this.getArgument();
                this.addMeta('meta', `${key} ${value}`);
                return true;
            }
            case 'overload': {
                // `DocParser::cmd_overload()`. The argument is the rest of the line —
                // a function name to link to — and reading only a braced argument left
                // `\overload someFunction()` in the body as text. A bare `primary`
                // names this function the primary overload instead.
                const arg = (
                    this.isBlankLine()
                        ? this.getMetaCommandArgument('\\overload')
                        : this.getRestOfLine()
                ).trim();
                this.addMeta('overload', arg);
                return true;
            }
            case 'brief':
            case 'title':
                // QDoc does `enterPara(Atom::BriefLeft, ...)`, so the text runs to
                // the end of the paragraph and may span several lines. Reading only
                // the rest of the line silently truncated wrapped descriptions.
                this.closePara();
                this.captureInto = name;
                // `Atom::TitleLeft` puts QDoc in `InSingleLineParagraph`, where `\tm`
                // is ignored. `\brief` is an ordinary paragraph, so it is not.
                if (name === 'title') this.singleLineParagraph = true;
                if (name === 'brief') this.briefOffset = this.toOriginalOffset(backslashAt);
                return true;
            // --- table of contents ---------------------------------------------
            // `\toc`..`\endtoc` is not an in-page table of contents: it declares this
            // topic's sub-topics, and QDoc writes them to `<project>_toc.xml` for the
            // whole project. `HtmlGenerator` skips the block outright, so the preview
            // renders nothing — but the entries are still parsed, so their links and
            // any misplacement are reported.
            case 'toc': {
                this.closePara();
                if (this.hasOpen('toc')) {
                    this.flag("Cannot nest '\\toc' commands", 'warning', {
                        at: backslashAt,
                        text: '\\toc',
                    });
                }
                const node = { type: 'toc', children: [] };
                this.currentContainer.push(node);
                this.containers.push(node.children);
                this.openBlocks.push({ name: 'toc', at: backslashAt });
                return true;
            }
            case 'endtoc':
                this.closeContainer('toc', backslashAt);
                return true;
            case 'tocentry': {
                // Falls through to `CMD_L` in QDoc — a link command, taking an
                // optional `[criteria]`, a `{target}` and an optional `{text}`.
                if (!this.hasOpen('toc')) {
                    this.flag("Command '\\tocentry' outside of '\\toc'", 'warning', {
                        rule: 'misplaced-command',
                        at: backslashAt,
                        text: '\\tocentry',
                    });
                }
                return this.dispatch('l', backslashAt);
            }
            case 'tableofcontents': {
                // Deprecated, and has produced no output since Qt 4.x. The
                // deprecation notice is attached by the caller.
                this.closePara();
                if (this.isLeftBraceAhead()) this.getArgument();
                return true;
            }
            case 'compareswith': {
                this.closePara();
                if (this.hasOpen('compareswith')) {
                    this.flag("Cannot nest '\\compareswith' commands", 'warning', {
                        at: backslashAt,
                        text: '\\compareswith',
                    });
                }
                const kind = this.getRestOfLine();
                const [category, ...types] = kind.split(/\s+/).filter(Boolean);
                if (!category) {
                    this.flag(
                        'Missing argument to \\compareswith command. Provide at least one type ' +
                            'name, or a list of types separated by spaces.',
                        'warning',
                        { at: backslashAt, text: '\\compareswith' }
                    );
                } else if (!COMPARISON_CATEGORIES.has(category.toLowerCase())) {
                    this.flag(
                        `Invalid argument to \\compareswith command: \`${category}\` Valid ` +
                            'arguments are `strong`, `weak`, `partial`, or `equality`.',
                        'warning',
                        { at: backslashAt, text: category }
                    );
                } else if (!types.length) {
                    this.flag(
                        'Missing argument to \\compareswith command. Provide at least one type ' +
                            'name, or a list of types separated by spaces.',
                        'warning',
                        { at: backslashAt, text: `\\compareswith ${category}` }
                    );
                }
                const body = this.getUntilEnd('compareswith');
                this.currentContainer.push({ type: 'compares', kind, text: body.trim() });
                return true;
            }
            case 'endcompareswith':
                return this.strayEnd(name, backslashAt);
            case 'endmapref':
                return true;
            case 'index':
                return true;

            default:
                break;
        }

        if (UNSUPPORTED_COMMANDS.has(name)) {
            this.closePara();
            const arg = this.getRestOfLine();
            this.currentContainer.push({
                type: 'placeholder',
                command: name,
                args: arg,
                offset: this.toOriginalOffset(backslashAt),
            });
            return true;
        }

        return false;
    }

    // --------------------------------------------------------------- helpers

    closeContainer(kind, at) {
        this.closePara();
        if (this.topOpenName() === kind) {
            this.openBlocks.pop();
            this.popContainer();
        } else if (this.hasOpen(kind)) {
            // The block is open but not innermost. QDoc pops the skipped levels
            // with one warning each and leaves this block for the end-of-comment
            // report (docparser.cpp closeCommand()); the same messages come out
            // here, but recovery is untouched — the entry stays and the sweep in
            // reportUnclosed() still names this block.
            this.warnUnwind(kind);
        } else {
            this.flag(`Unexpected '\\end${kind}'`, 'warning', { at, text: `\\end${kind}` });
        }
    }

    /** The name of the innermost open block command, if any. */
    topOpenName() {
        const top = this.openBlocks[this.openBlocks.length - 1];
        return top ? top.name : undefined;
    }

    /** True while a `\name` block is open at any depth. */
    hasOpen(name) {
        return this.openBlocks.some((entry) => entry.name === name);
    }

    /**
     * Reports the blocks a mismatched `\end` command skips over: closing `\endY`
     * while `\X` is still open inside it means an `\endX` went missing earlier.
     * Mirrors the unwind warnings in QDoc's `closeCommand()`. Entries are marked
     * so reportUnclosed() does not name them a second time.
     */
    warnUnwind(endName) {
        for (let i = this.openBlocks.length - 1; i >= 0; i--) {
            const entry = this.openBlocks[i];
            if (entry.name === endName) break;
            if (entry.reported) continue;
            entry.reported = true;
            this.warn(
                `Missing '\\end${entry.name}' before '\\end${endName}'`,
                'error',
                entry.at
            );
        }
    }

    /**
     * Reports every block still open when the comment ends, innermost first,
     * each anchored on its opening command. QDoc names only the innermost one,
     * never faults `\legalese`, and drops a missing `\endif` whenever another
     * block is open (docparser.cpp, end of parse()) — deliberately a superset
     * here, since each of those hides a real problem.
     */
    reportUnclosed() {
        for (let i = this.openBlocks.length - 1; i >= 0; i--) {
            const entry = this.openBlocks[i];
            if (entry.reported) continue;
            this.flag(`Missing '\\end${entry.name}'`, 'error', {
                at: entry.at,
                text: `\\end${entry.name}`,
            });
        }
        const conditions = this.conditionStack || [];
        for (let i = conditions.length - 1; i >= 0; i--) {
            this.flag("Missing '\\endif'", 'error', { at: conditions[i].at, text: '\\endif' });
        }
    }

    /**
     * Reports an `\end` command with nothing to close. Suppressed in a fragment,
     * which may close a block its includer opened — the mirror image of
     * openImplicitList().
     */
    strayEnd(name, at) {
        if (!this.fragment) {
            this.flag(`Unexpected '\\${name}'`, 'warning', { at, text: `\\${name}` });
        }
        return true;
    }

    popOpen(kind) {
        for (let i = this.openBlocks.length - 1; i >= 0; i--) {
            if (this.openBlocks[i].name === kind) {
                this.openBlocks.splice(i, 1);
                return;
            }
        }
    }

    /**
     * Opens a list to hold items whose `\list` is in the including file.
     *
     * Only used for a fragment. The list is left on the stack; `parse()` closes what
     * is still open when the input ends, the same as for an unterminated one.
     */
    openImplicitList() {
        const list = { type: 'list', style: 'bullet', start: 1, items: [], implicit: true };
        this.currentContainer.push(list);
        this.openBlocks.push({ name: 'list', at: 0 });
        this.listStack = this.listStack || [];
        this.listStack.push(list);
    }

    handleListItem(at) {
        this.closePara();
        const inTable =
            this.tableStack && this.tableStack.length && this.topOpenName() === 'table';

        if (inTable) {
            const table = this.tableStack[this.tableStack.length - 1];
            let spans = '1,1';
            if (this.isLeftBraceAhead()) {
                spans = this.getArgument();
                if (this.isLeftBraceAhead()) this.getArgument();
            }
            if (!table.rows.length) {
                table.rows.push({ header: false, cells: [] });
            }
            const row = table.rows[table.rows.length - 1];
            if (table._cellOpen) this.popContainer();
            const cell = { children: [], span: parseSpan(spans) };
            row.cells.push(cell);
            this.containers.push(cell.children);
            table._cellOpen = true;
            return;
        }

        if (this.listStack && this.listStack.length) {
            const list = this.listStack[this.listStack.length - 1];
            let tag = null;
            if (list.style === 'tag' && this.isLeftBraceAhead()) tag = this.getArgument();
            if (list._itemOpen) this.popContainer();
            const item = { tag, children: [] };
            list.items.push(item);
            this.containers.push(item.children);
            list._itemOpen = true;
            this.skipSpacesOrOneEndl();
            return;
        }

        // A fragment may begin inside a list its caller opened: qtquick's
        // layout.qdocinc is nothing but `\li` lines, pulled into a `\list` by
        // `\input layout.qdocinc attached-properties`. There is no way to know the
        // enclosing markup from here, so the items are shown as a list rather than
        // faulted.
        if (this.fragment) {
            this.openImplicitList();
            this.handleListItem(at);
            return;
        }
        this.flag("Command '\\li' outside of '\\list' and '\\table'", 'warning', { at, text: '\\li' });
    }

    handleTableRow(isHeader, at) {
        this.closePara();
        if (!this.tableStack || !this.tableStack.length) {
            // QDoc words this differently depending on whether some other block is
            // open, which is the more useful hint of the two.
            const command = isHeader ? 'header' : 'row';
            const outer = this.topOpenName();
            const message = outer
                ? `Cannot use '\\${command}' within '\\${outer}'`
                : `Cannot use '\\${command}' outside of '\\table'`;
            this.flag(message, 'warning', { at, text: `\\${command}` });
            return;
        }
        const table = this.tableStack[this.tableStack.length - 1];
        // Close a cell that is still open before starting the new row.
        if (table._cellOpen) {
            this.popContainer();
            table._cellOpen = false;
        }
        table.rows.push({ header: isHeader, cells: [] });
        // `\header` may be followed directly by cell text on the same line in
        // some documents; QDoc requires `\li`, so nothing more to do here.
    }

    handleValue() {
        this.closePara();
        if (!this.valueList) {
            const node = { type: 'valuelist', items: [] };
            // A value list belongs at block level, not inside the previous item.
            this.currentContainer.push(node);
            this.valueList = node;
            this.containers.push([]);
        }
        let name = this.getArgument();
        let since = null;
        if (name.startsWith('[since ') && name.endsWith(']')) {
            since = name.slice(7, -1);
            name = this.getArgument();
        }
        // Close the previous item's container and start a fresh one.
        this.popContainer();
        const item = { name, since, children: [] };
        this.valueList.items.push(item);
        this.containers.push(item.children);
        this.skipSpacesOrOneEndl();
    }

    handleInclude(target, identifier, parameters = [], backslashAt = this.pos) {
        // A total count, not a depth: the spliced text is parsed later by the
        // main loop, so bracketing the splice with ++/-- never saw nesting at
        // all, and a section that includes itself expanded without bound.
        if (this.includeSplices >= MAX_INCLUDE_SPLICES) {
            this.currentContainer.push({
                type: 'placeholder',
                command: 'include',
                args: `${target} — too many nested includes`,
                offset: this.toOriginalOffset(backslashAt),
                problem: `Too many nested includes — does '${target}' include itself?`,
            });
            return;
        }
        const resolved = this.resolveInclude(target);
        if (!resolved) {
            this.currentContainer.push({
                type: 'placeholder',
                command: 'include',
                args: `${target}${identifier ? ` {${identifier}}` : ''} — file not found`,
                offset: this.toOriginalOffset(backslashAt),
                problem: `Cannot find qdoc include file '${target}'`,
            });
            return;
        }
        let text = resolved.text;
        if (identifier) {
            const extracted = extractIncludeSection(text, identifier);
            if (extracted === null) {
                this.currentContainer.push({
                    type: 'placeholder',
                    command: 'include',
                    args: `${target} {${identifier}} — section not found`,
                    offset: this.toOriginalOffset(backslashAt),
                    problem: `Cannot find '${identifier}' in '${target}'`,
                });
                return;
            }
            text = extracted;
        }
        // Spliced text is external content, so normalising its line endings cannot
        // disturb any offset that maps back to this document.
        text = expandArgumentsInString(text, parameters).replace(/\r\n?/g, '\n');
        // Splice the included markup into the input so it parses in context.
        this.includeSplices++;
        const spliced = '\n' + text + '\n';
        this.recordEdit(this.pos, 0, spliced.length);
        this.input = this.input.slice(0, this.pos) + spliced + this.input.slice(this.pos);
    }

    evaluateCondition(condition) {
        // QDoc evaluates against `defines` and `falsehoods`. Support the subset
        // that appears in practice: names, `defined(x)`, `!`, `&&`, `||`, parens.
        const expr = condition
            .replace(/\bdefined\s*\(\s*([A-Za-z0-9_]+)\s*\)/g, (_, n) => (this.defines.has(n) ? 'true' : 'false'))
            .replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g, (m) => {
                if (m === 'true' || m === 'false') return m;
                return this.defines.has(m) ? 'true' : 'false';
            });
        if (!/^[\s!&|()truefals]*$/.test(expr)) return true;
        try {
            // eslint-disable-next-line no-new-func
            return Boolean(Function(`"use strict";return (${expr || 'true'});`)());
        } catch {
            return true;
        }
    }

    skipToConditionBranch() {
        // Skip to the matching `\else` or `\endif`, honouring nesting.
        let depth = 0;
        while (!this.atEnd) {
            const next = this.input.indexOf('\\', this.pos);
            if (next === -1) {
                this.pos = this.input.length;
                return;
            }
            this.pos = next + 1;
            let name = '';
            while (this.pos < this.input.length && /[0-9A-Za-z]/.test(this.peek())) {
                name += this.input[this.pos++];
            }
            if (name === 'if') depth++;
            else if (name === 'endif') {
                if (depth === 0) {
                    if (this.conditionStack) this.conditionStack.pop();
                    return;
                }
                depth--;
            } else if (name === 'else' && depth === 0) return;
        }
    }

    skipToEndif() {
        let depth = 0;
        while (!this.atEnd) {
            const next = this.input.indexOf('\\', this.pos);
            if (next === -1) {
                this.pos = this.input.length;
                return;
            }
            this.pos = next + 1;
            let name = '';
            while (this.pos < this.input.length && /[0-9A-Za-z]/.test(this.peek())) {
                name += this.input[this.pos++];
            }
            if (name === 'if') depth++;
            else if (name === 'endif') {
                if (depth === 0) {
                    if (this.conditionStack) this.conditionStack.pop();
                    return;
                }
                depth--;
            }
        }
    }

    /**
     * Reads a topic command. QDoc handles topic and meta commands in one branch
     * (docparser.cpp, the `metaCommandSet.contains(cmdStr)` case): an optional
     * `[bracketed]` argument, then `getMetaCommandArgument()`, which takes the
     * whole rest of the line.
     *
     * Taking only the first word here used to split `\qmlproperty real
     * QtQuick::DragHandler::yAxis.minimum` into a type and a stray line of body
     * text.
     */
    readTopic(name) {
        let bracketed = null;
        if (this.isLeftBracketAhead()) bracketed = this.getBracketedArgument();
        const arg = this.getMetaCommandArgument(name);

        // Every one of these commands is also recorded as a meta command, which is
        // how `\qmlpropertygroup` stays reachable despite not being a topic.
        this.addMeta(name, arg || bracketed || '');

        // `\qmlpropertygroup` and `\qmlattachedpropertygroup` are accepted but
        // never become topics; the individual `\qmlproperty` commands do.
        if (!name.endsWith('propertygroup')) {
            this.topics.push({ command: name, arg, bracketed });
        }
    }

    /**
     * Meta commands annotate the documented entity. `\brief` and `\title` are not
     * handled here: they are markup commands with paragraph scope, so `dispatch()`
     * claims them first.
     */
    readMeta(name) {
        let bracketed = null;
        if (this.isLeftBracketAhead()) bracketed = this.getBracketedArgument();

        // `\deprecated` and `\obsolete` consume no argument: QDoc forces a line
        // break so any following prose stays body text, and the version is given in
        // brackets, as in `\deprecated [6.5]`.
        if (name === 'deprecated' || name === 'obsolete') {
            this.addMeta('deprecated', bracketed || '');
            this.checkDeprecationNote(name);
            return;
        }

        const arg = this.getMetaCommandArgument(name);
        if (name === 'subtitle') {
            this.subtitle = arg;
            return;
        }
        this.addMeta(name, arg || bracketed || '');
    }

    /**
     * Reports a deprecation note that does not end in a full stop.
     *
     * The note is the prose after `\deprecated [version]`, which QDoc leaves as body
     * text — it is a sentence, and Qt writes it as one, so it ends like one. QDoc
     * itself checks nothing here: it only checks a `\brief`, and only on the topics
     * whose page prints one, so nothing in a build ever says this.
     *
     * Nothing is consumed: the prose has to stay where it is to render as QDoc
     * renders it. The note is only judged when it plainly ends on its own line —
     * whatever comes next has to be a blank line, a command or the end of the
     * comment. A sentence carried onto the following line is left alone rather than
     * guessed at.
     */
    checkDeprecationNote(name) {
        const start = this.pos;
        let i = this.pos;
        while (i < this.input.length && this.input[i] !== '\n') i++;
        const note = this.input.slice(start, i).trim();
        if (!note || /[.!?]$/.test(note)) return;

        // What follows the line the note sits on.
        let j = i;
        while (j < this.input.length && /[ \t\r]/.test(this.input[j])) j++;
        if (this.input[j] === '\n') j++;
        while (j < this.input.length && /[ \t\r]/.test(this.input[j])) j++;
        const continues = j < this.input.length && this.input[j] !== '\n' && this.input[j] !== '\\';
        if (continues) return;

        this.warn(
            `'\\${name}' note does not end with a full stop.`,
            'info',
            start,
            'deprecated-punctuation'
        );
    }

    addMeta(name, value) {
        if (!this.metas.has(name)) this.metas.set(name, []);
        this.metas.get(name).push(value);
    }

    /**
     * Parses a short fragment (link text, `\brief`, a `\span` body) in isolation
     * and returns its inline nodes.
     */
    parseInlineFragment(text, { singleLineParagraph = false } = {}) {
        if (!text) return [];
        const sub = new Parser({
            macros: this.macros,
            defines: this.defines,
            resolveInclude: this.resolveInclude,
            tabSize: this.tabSize,
            codeLanguages: this.codeLanguages,
            singleLineParagraph,
        });
        const result = sub.parse(text);
        this.problems.push(...result.problems);
        const inline = [];
        for (const block of result.body) {
            if (block.type === 'para') inline.push(...block.children);
            else inline.push(block);
        }
        return inline;
    }
}

// -------------------------------------------------------------------- helpers

function defaultLanguage(command) {
    if (command === 'qml') return 'qml';
    if (command === 'cpp' || command === 'cpptext') return 'cpp';
    return null;
}

/**
 * Interprets a `\list` style hint, mirroring `OpenedList::OpenedList()` in
 * qdoc/src/qdoc/openedlist.cpp.
 *
 * The hint is a single token with optional non-word decoration, and the token
 * doubles as the starting value: `\list 5` numbers from 5, `\list iv` is lower
 * roman starting at 4, `\list c` is lower alpha starting at 3. Roman is preferred
 * over alpha, except for `c` and `d`, which would otherwise read as 100 and 500.
 */
function parseListHint(hint) {
    const bullet = { style: 'bullet', start: 1, prefix: '', suffix: '' };
    if (!hint) return bullet;

    const match = /^(\W*)([0-9]+|[A-Z]+|[a-z]+)(\W*)$/.exec(hint);
    if (!match) return Object.assign({}, bullet, { unrecognized: true });

    const [, prefix, token, suffix] = match;
    const lower = token === token.toLowerCase();

    // QDoc converts the whole hint, so any decoration makes it non-numeric.
    const numeric = /^\s*[0-9]+\s*$/.test(hint) ? Number.parseInt(hint, 10) : NaN;
    if (Number.isFinite(numeric)) {
        return { style: 'numeric', start: numeric, prefix, suffix };
    }

    const roman = fromRoman(token);
    if (roman > 0 && roman !== 100 && roman !== 500) {
        return { style: lower ? 'lower-roman' : 'upper-roman', start: roman, prefix, suffix };
    }

    const alpha = fromAlpha(token);
    return { style: lower ? 'lower-alpha' : 'upper-alpha', start: alpha || 1, prefix, suffix };
}

/** Letter position, so `a` is 1 and `aa` is 27 (`OpenedList::fromAlpha`). */
function fromAlpha(text) {
    let n = 0;
    for (const ch of text.toLowerCase()) {
        const code = ch.charCodeAt(0);
        if (code < 97 || code > 122) return 0;
        n = n * 26 + (code - 96);
    }
    return n;
}

const ROMAN_VALUES = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

const ROMAN_TABLE = [
    [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
    [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
];

/**
 * Roman numeral value, or 0 when `text` is not a canonical numeral. QDoc applies
 * the same round-trip check, which is what rejects forms such as `iiii`.
 */
function fromRoman(text) {
    let n = 0;
    let previous = 0;
    for (const ch of text.toLowerCase()) {
        const value = ROMAN_VALUES[ch];
        if (!value) return 0;
        if (previous !== 0 && value > previous) n -= 2 * previous;
        n += value;
        previous = value;
    }
    return toRoman(n) === text.toLowerCase() ? n : 0;
}

function toRoman(n) {
    let out = '';
    let rest = n;
    for (const [value, glyph] of ROMAN_TABLE) {
        while (rest >= value) {
            out += glyph;
            rest -= value;
        }
    }
    return out;
}

function parseSpan(text) {
    const m = /^(\d+)\s*,\s*(\d+)$/.exec((text || '').trim());
    if (!m) return { colspan: 1, rowspan: 1 };
    return { colspan: Number(m[1]) || 1, rowspan: Number(m[2]) || 1 };
}

/** Strips a URL scheme and unescapes `\#`, mirroring `cleanLink()`. */
function cleanLink(link) {
    const cleaned = link.replace(/\\#/g, '#');
    const colon = cleaned.indexOf(':');
    if (colon === -1 || (!cleaned.startsWith('file:') && !cleaned.startsWith('mailto:'))) {
        return cleaned;
    }
    return cleaned.slice(colon + 1).trim();
}

/**
 * Pulls a named section out of an included file, following `DocParser::include()`:
 * a marker is a line whose trimmed form starts with `//!` and carries the
 * identifier in brackets. The section is everything between the first such line
 * and the next one.
 *
 * Note this differs from `\snippet`, which varies the comment marker by file
 * extension; `\include` only ever looks for `//!`.
 */
function extractIncludeSection(text, identifier) {
    const isMarker = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('//!')) return false;
        const open = trimmed.indexOf('[');
        const close = trimmed.indexOf(']');
        if (open < 0 || close <= open) return false;
        return trimmed.slice(open + 1, close).trim() === identifier;
    };

    const lines = text.split('\n');
    let i = 0;
    for (; i < lines.length; i++) if (isMarker(lines[i])) break;
    if (i >= lines.length - 1) return null;
    i++;

    const out = [];
    for (; i < lines.length; i++) {
        if (isMarker(lines[i])) break;
        out.push(lines[i]);
    }
    return out.length ? out.join('\n') : null;
}

/**
 * Replaces `\1`..`\9` with the corresponding entry of `args`, mirroring
 * `DocParser::expandArgumentsInString()`.
 */
function expandArgumentsInString(text, args) {
    if (!args || !args.length) return text;
    let out = '';
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\\' && i + 1 < text.length) {
            const digit = Number(text[i + 1]);
            if (Number.isInteger(digit) && digit >= 1 && digit <= args.length) {
                out += args[digit - 1];
                i++;
                continue;
            }
        }
        out += text[i];
    }
    return out;
}

function untabify(text, tabSize) {
    if (!text.includes('\t')) return text;
    return text
        .split('\n')
        .map((line) => {
            let out = '';
            for (const ch of line) {
                if (ch === '\t') out += ' '.repeat(tabSize - (out.length % tabSize));
                else out += ch;
            }
            return out;
        })
        .join('\n');
}

/**
 * Removes the common leading indentation from a verbatim block.
 *
 * Line endings are normalised first: a CRLF source would otherwise leave a stray
 * carriage return on every line and an empty first line in the output.
 */
function dedent(text) {
    const lines = text
        .replace(/\r\n?/g, '\n')
        .replace(/^\n/, '')
        .replace(/\s+$/, '')
        .split('\n');
    let min = Infinity;
    for (const line of lines) {
        if (!line.trim()) continue;
        const indent = line.length - line.trimStart().length;
        min = Math.min(min, indent);
    }
    if (!Number.isFinite(min) || min === 0) return lines.join('\n');
    return lines.map((line) => line.slice(min)).join('\n');
}

/**
 * The code-group part a block node becomes when something is appended to it, or `null`
 * when the node is not code and so cannot be joined.
 *
 * Mirrors `DocParser::isCode()`, which covers `Atom::Code` and `Atom::Qml`. `\badcode`
 * is deliberately absent: it produces `Atom::CodeBad`, which `isCode()` excludes, so a
 * snippet after a `\badcode` starts a fresh listing.
 */
function codePartFor(node) {
    if (!node) return null;
    if (node.type === 'quote') {
        const { type, ...rest } = node;
        return { kind: 'quote', ...rest };
    }
    if (node.type === 'code' && !node.bad) {
        return { kind: 'text', text: node.text, lang: node.lang };
    }
    return null;
}

/**
 * The block node a part stands alone as — the inverse of `codePartFor()`. A quote keeps
 * the shape it has always had, so nothing downstream has to know about groups until a
 * group really exists. A gap has no standalone shape and becomes a group of one.
 */
function nodeForCodePart(part) {
    if (part.kind === 'quote') {
        const { kind, ...rest } = part;
        return { type: 'quote', ...rest };
    }
    if (part.kind === 'text') {
        return { type: 'code', text: part.text, lang: part.lang, bad: false };
    }
    return { type: 'codegroup', parts: [part] };
}

/**
 * Plain text of an inline run, used for `\title` where the renderer wants a
 * string. Markup in a title is unusual, so losing it is acceptable.
 */
function flattenText(nodes) {
    let out = '';
    for (const node of nodes || []) {
        if (node.type === 'text') out += node.value;
        else if (node.type === 'code') out += node.text;
        else if (node.children) out += flattenText(node.children);
    }
    return out.replace(/\s+/g, ' ').trim();
}

function trimInline(nodes) {
    const out = nodes.slice();
    while (out.length && out[0].type === 'text' && !out[0].value.trim()) out.shift();
    while (out.length && out[out.length - 1].type === 'text' && !out[out.length - 1].value.trim()) {
        out.pop();
    }
    if (out.length) {
        if (out[0].type === 'text') out[0] = { type: 'text', value: out[0].value.replace(/^\s+/, '') };
        const last = out[out.length - 1];
        if (last.type === 'text') {
            out[out.length - 1] = { type: 'text', value: last.value.replace(/\s+$/, '') };
        }
    }
    return out;
}

function slugify(text) {
    return String(text)
        .toLowerCase()
        .replace(/\\[a-z]+\s*/g, '')
        .replace(/[{}]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

/**
 * Parses one documentation comment body.
 *
 * @param {string} source
 * @param {object} [context]
 */
function parseDoc(source, context) {
    return new Parser(context).parse(source);
}

module.exports = {
    parseDoc,
    Parser,
    slugify,
    cleanLink,
    dedent,
    parseListHint,
    fromRoman,
    fromAlpha,
};
