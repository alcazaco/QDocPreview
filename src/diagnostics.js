'use strict';
/**
 * QDoc linter.
 *
 * Reports markup problems in the Problems panel and as squiggles in the editor.
 * There is no standalone QDoc linter, and running `qdoc` over a whole module just
 * to check one file is far too slow, so the checks here come from parsing the
 * comment directly.
 *
 * What is reported:
 *
 *   - Unknown commands, which catch real mistakes such as `\p` (Doxygen syntax),
 *     `\macOS` instead of `\macos`, or `\removeLast` where `\a removeLast` was
 *     meant.
 *   - Unterminated constructs: a missing `}`, `\endlist`, `\endcode` and so on.
 *   - `\li` outside a `\list` or `\table`, and stray `\end...` commands.
 *   - Files QDoc would fail to find: images outside `imagedirs`, snippets whose
 *     file or marker is absent, `\include` targets that do not exist.
 *   - Comments with no topic command, which QDoc itself warns about.
 *   - Problems in the `.qdocconf` itself, reported against the configuration file
 *     on the offending line rather than against the source file being previewed.
 *
 * What is deliberately NOT reported: `\generatelist`, `\annotatedlist` and
 * `\sincelist`. Those are unsupported by the preview rather than wrong, so they
 * stay inline placeholders and produce no diagnostic.
 */

const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const { extractDocBlocks, documentKind } = require('./doc/comments');
const { samePath, ownConfigProblems } = require('./extension-helpers');
const { parseDoc } = require('./doc/parser');
const { Renderer } = require('./render/html');
const { findQuoteFile, findImageFile } = require('./doc/quoter');
const { TOPIC_COMMANDS, isSuppressedWarning } = require('./doc/commands');
const { Rules, ruleForMessage } = require('./doc/rules');

const SOURCE = 'qdoc';

const SEVERITY = {
    error: vscode.DiagnosticSeverity.Error,
    warning: vscode.DiagnosticSeverity.Warning,
    info: vscode.DiagnosticSeverity.Information,
    hint: vscode.DiagnosticSeverity.Hint,
};

/**
 * Maps a level onto a VS Code severity.
 *
 * Not `SEVERITY[level] || fallback`: `DiagnosticSeverity.Error` is 0, so a falsy
 * check turned every error into a warning.
 */
function severityOf(level) {
    const severity = SEVERITY[level];
    return severity === undefined ? vscode.DiagnosticSeverity.Warning : severity;
}

/**
 * Builds the rule set from settings, honouring the settings this replaced so an
 * existing configuration keeps working.
 */
function rulesFor(config) {
    const overrides = Object.assign({}, config.get('diagnostics.rules') || {});

    // `qdocPreview.diagnostics` used to be off | warnings | all.
    const legacy = config.get('diagnostics');
    if (legacy === 'all' && overrides['expanded-text'] === undefined) {
        overrides['expanded-text'] = 'warning';
    }
    // `qdocPreview.altText.reportMissing` used to be always | auto | never.
    const legacyAltText = config.get('altText.reportMissing');
    if (legacyAltText === 'never' && overrides['missing-alt-text'] === undefined) {
        overrides['missing-alt-text'] = 'off';
    }

    return new Rules(overrides, {
        suppressedByConfig: config.get('diagnostics.suppressedByConfig') || 'downgrade',
    });
}

class QDocLinter {
    /**
     * @param {import('./config/confResolver').ConfResolver} resolver
     */
    constructor(resolver) {
        this.resolver = resolver;
        this.collection = vscode.languages.createDiagnosticCollection(SOURCE);
        this.timers = new Map();
        /**
         * Problems belonging to `.qdocconf` files, kept per *owner* — the document
         * whose lint found them — so that one owner's problems never erase another's,
         * and so closing a document takes only its own away.
         *
         * An owner key is `src:<uri>` for a source file, whose immediate
         * configuration is reported alongside it, or `conf:<path>` for a `.qdocconf`
         * open in the editor. The same file can have both: a configuration stays
         * reported while a page it governs is open, even after the configuration
         * itself is closed.
         * @type {Map<string, Map<string, {uri: any, diagnostics: vscode.Diagnostic[]}>>}
         */
        this.configProblems = new Map();
        /**
         * URIs currently carrying configuration diagnostics, keyed by
         * `uri.toString()`. The Uri objects are kept so a file can be cleared after
         * the owner that reported it is gone.
         * @type {Map<string, any>}
         */
        this.configUris = new Map();
    }

    /**
     * Publishes the problems found while reading a `.qdocconf`, on the file that
     * contains them. The parser records a file and line for each, so an unresolved
     * `$QT_INSTALL_DOCS`, a bad `include(`, a missing `=` or an unterminated string
     * lands on the offending line and is navigable from the Problems panel.
     *
     * Only what `confPath` itself holds: the files it includes are reported when one
     * of them is the document being linted, so Qt's installed globals no longer
     * arrive attached to every page in every module. A failed `include()` is
     * recorded against the line that names the file, so the includer still hears
     * about it.
     *
     * @param {string} owner see `configProblems`
     */
    publishConfigProblems(owner, confPath, problems, rules, spurious) {
        if (!confPath) return;

        const byUri = new Map();
        for (const problem of ownConfigProblems(problems, confPath)) {
            const rule = problem.rule || ruleForMessage(problem.message);
            const resolved = rules.resolve({
                rule,
                suppressed: isSuppressedWarning(problem.message, spurious),
            });
            if (!resolved) continue;
            const uri = vscode.Uri.file(problem.file || confPath);
            const key = uri.toString();
            if (!byUri.has(key)) byUri.set(key, { uri, diagnostics: [] });
            const line = Math.max(0, (problem.line || 1) - 1);
            const diagnostic = new vscode.Diagnostic(
                new vscode.Range(line, 0, line, 4096),
                problem.message,
                severityOf(resolved.level)
            );
            diagnostic.source = SOURCE;
            diagnostic.code = rule;
            byUri.get(key).diagnostics.push(diagnostic);
        }

        this.configProblems.set(owner, byUri);
        this.flushConfigProblems();
    }

    /** The owner key for a document's own configuration problems. */
    static ownerFor(document) {
        return path.extname(document.fileName).toLowerCase() === '.qdocconf'
            ? `conf:${document.uri.fsPath}`
            : `src:${document.uri.toString()}`;
    }

    /**
     * Re-publishes the union across every owner seen so far.
     *
     * Deduplicated: a `.qdocconf` open in the editor is often the immediate
     * configuration of an open page too, so its problems arrive under both owners.
     * The first occurrence wins, severity included — per-resource rule settings
     * could differ, but one entry per problem beats two copies at slightly
     * different levels.
     */
    flushConfigProblems() {
        const union = new Map();
        const seen = new Map();
        for (const byUri of this.configProblems.values()) {
            for (const [key, entry] of byUri) {
                if (!union.has(key)) {
                    union.set(key, { uri: entry.uri, diagnostics: [] });
                    seen.set(key, new Set());
                }
                for (const diagnostic of entry.diagnostics) {
                    const signature =
                        `${diagnostic.range.start.line}|${diagnostic.code}|` + diagnostic.message;
                    if (seen.get(key).has(signature)) continue;
                    seen.get(key).add(signature);
                    union.get(key).diagnostics.push(diagnostic);
                }
            }
        }
        // Drop configuration files nothing reports any more: fixed, or belonging to an
        // owner that has gone away. The Uri is kept alongside the key because the
        // owner that carried it may already have been deleted, and a diagnostic
        // collection is cleared by Uri, not by string.
        for (const [key, uri] of this.configUris) {
            if (!union.has(key)) this.collection.delete(uri);
        }
        this.configUris = new Map([...union].map(([key, entry]) => [key, entry.uri]));
        for (const entry of union.values()) {
            this.collection.set(entry.uri, entry.diagnostics);
        }
    }

    /**
     * Lints an open `.qdocconf` in its own right, so the configuration's
     * problems appear without a source file having to trigger a parse. The
     * parse never enters the resolver's cache: an unsaved buffer stored under
     * this path would carry disk-matching mtime stamps and silently feed every
     * source-file lint until save.
     */
    async lintConfig(document, settings) {
        const config = vscode.workspace.getConfiguration('qdocPreview', document.uri);
        const confPath = document.uri.fsPath;
        const owner = QDocLinter.ownerFor(document);
        if (config.get('diagnostics.enabled') === false || config.get('diagnostics') === 'off') {
            this.configProblems.delete(owner);
            this.flushConfigProblems();
            return;
        }
        const rules = rulesFor(config);
        const resolved = settings || {
            qtInstallDocs: config.get('qtInstallDocs') || '',
            configVars: config.get('configVars') || {},
        };
        // Lint what the editor shows: the buffer stands in for the root file,
        // included files still come from disk.
        const readFile = document.isDirty
            ? (p) => (samePath(p, confPath) ? document.getText() : fs.readFileSync(p, 'utf8'))
            : undefined;
        const parsed = this.resolver.parseStandalone(confPath, resolved, readFile);
        const problems = [
            ...parsed.problems,
            ...parsed.missingPaths(['imagedirs', 'exampledirs', 'sourcedirs', 'headerdirs']),
        ];
        this.publishConfigProblems(owner, confPath, problems, rules, parsed.spuriousPattern());
    }

    /** Debounced lint, for use while typing. */
    schedule(document, delay = 500) {
        const key = document.uri.toString();
        const existing = this.timers.get(key);
        if (existing) clearTimeout(existing);
        this.timers.set(
            key,
            setTimeout(() => {
                this.timers.delete(key);
                void this.lint(document);
            }, delay)
        );
    }

    /**
     * Forgets what a closed document reported.
     *
     * A `.qdocconf`'s problems are shown while it is open — that is what keeps
     * another module's globals out of the way the rest of the time — so closing it
     * takes them away, unless a page it governs is still open and reporting them
     * under its own owner. `flushConfigProblems()` works that out; nothing else may
     * delete a configuration's Uri, or an owner that still holds it would go quiet.
     */
    clear(document) {
        this.configProblems.delete(QDocLinter.ownerFor(document));
        this.flushConfigProblems();
        if (this.configUris.has(document.uri.toString())) return;
        this.collection.delete(document.uri);
    }

    /**
     * Parses `document` and publishes diagnostics.
     * @param {vscode.TextDocument} document
     * @param {object} settings
     */
    async lint(document, settings) {
        // A `.qdocconf` is linted as a configuration, not as a source file:
        // resolving it against a neighbouring configuration and then clearing
        // its diagnostics is exactly the wrong thing on both counts.
        if (path.extname(document.fileName).toLowerCase() === '.qdocconf') {
            return this.lintConfig(document, settings);
        }
        const config = vscode.workspace.getConfiguration('qdocPreview', document.uri);
        const owner = QDocLinter.ownerFor(document);
        if (config.get('diagnostics.enabled') === false || config.get('diagnostics') === 'off') {
            this.collection.delete(document.uri);
            // The configuration this page reported goes with it; leaving it published
            // would outlive the setting that asked for it.
            this.configProblems.delete(owner);
            this.flushConfigProblems();
            return;
        }
        const rules = rulesFor(config);

        const resolved = settings || {
            qtInstallDocs: config.get('qtInstallDocs') || '',
            configVars: config.get('configVars') || {},
        };

        let context;
        let confPath;
        try {
            ({ confPath, context } = await this.resolver.contextFor(document.uri, resolved));
        } catch {
            return;
        }

        const text = document.getText();
        const kind = documentKind(document.fileName, text);
        const blocks = extractDocBlocks(text, { wholeFileIsDoc: kind.wholeFileIsDoc });

        // Problems in the `.qdocconf` itself belong to the configuration file, not
        // to whatever source file happened to trigger the parse. Only the immediate
        // one: the globals it includes are somebody else's, and they are reported
        // when one of them is the file being edited.
        this.publishConfigProblems(owner, confPath, context.problems, rules, context.spurious);

        /** @type {vscode.Diagnostic[]} */
        const diagnostics = [];
        /** Adds a problem at the level its rule is configured for. */
        const add = (block, problem) => {
            const marked = {
                ...problem,
                suppressed: isSuppressedWarning(problem.message, context.spurious),
            };
            // Text pulled in by a macro or `\include` is governed by its own rule,
            // since it is not what the author wrote in this file.
            const id = marked.synthetic ? 'expanded-text' : marked.rule;
            const resolved = rules.resolve({ ...marked, rule: id });
            if (!resolved) return;
            diagnostics.push(this.makeDiagnostic(document, block, marked, resolved));
        };

        for (const block of blocks) {
            let doc;
            try {
                doc = parseDoc(block.text, {
                    macros: context.macros,
                    defines: context.defines,
                    tabSize: context.tabSize,
                    codeLanguages: context.codeLanguages,
                    fragment: kind.fragment,
                    quoted: kind.quoted,
                    resolveInclude: (name) => {
                        const found = findQuoteFile(
                            name,
                            [path.dirname(document.fileName), ...(context.sourceDirs || [])],
                            context.fileSearchCache
                        );
                        if (!found) return null;
                        try {
                            return { text: require('fs').readFileSync(found, 'utf8'), path: found };
                        } catch {
                            return null;
                        }
                    },
                });
            } catch (err) {
                diagnostics.push(
                    new vscode.Diagnostic(
                        new vscode.Range(block.line, 0, block.line, 3),
                        `QDocPreview could not parse this comment: ${err && err.message}`,
                        vscode.DiagnosticSeverity.Error
                    )
                );
                continue;
            }

            for (const problem of doc.problems) add(block, problem);

            // Only PureDocParser warns about this, and it handles `.qdoc` files.
            // In a C++ source the comment attaches to the next declaration, so a
            // missing topic command is perfectly normal there — as it is in a
            // `.qdocinc`, which is a fragment of somebody else's topic.
            if (kind.wholeFileIsDoc && !kind.fragment && !doc.topics.length && hasBodyContent(doc)) {
                const known = [...TOPIC_COMMANDS].slice(0, 2).join("', '\\");
                add(block, {
                    message: `This qdoc comment contains no topic command (for example '\\${known}').`,
                    rule: 'missing-topic-command',
                    severity: 'info',
                    offset: 0,
                });
            }

            // Rendering is what resolves files, so it doubles as the file check.
            const renderer = new Renderer({
                resolveImage: (src) => findImageFile(src, context.imageSearchDirs) && 'ok',
                exampleDirs: context.exampleDirs,
                fileSearchCache: context.fileSearchCache,
                showUnsupported: false,
                showTopicHeaders: false,
                altTextDisplay: 'caption',
                reportMissingAltText: rules.enabled('missing-alt-text'),
            });
            try {
                renderer.renderBlock(doc, 0);
            } catch {
                // A render failure is not worth a diagnostic of its own.
            }
            for (const problem of renderer.problems) add(block, problem);
        }

        this.collection.set(document.uri, diagnostics);
    }

    makeDiagnostic(document, block, problem, resolved) {
        const range = this.rangeForOffset(document, block, problem.offset);
        const notes = [];
        if (problem.synthetic) notes.push('in text pulled in by a macro or \\include');
        // Say when the build itself would stay quiet, so the reader knows this will
        // not fail their documentation run.
        if (resolved.suppressed) notes.push('silenced by spurious in the .qdocconf');
        const message = notes.length ? `${problem.message} (${notes.join('; ')})` : problem.message;

        const diagnostic = new vscode.Diagnostic(
            range,
            message,
            severityOf(resolved.level)
        );
        diagnostic.source = SOURCE;
        // Shown in the Problems panel, and lets a rule be found and turned off.
        if (problem.rule) diagnostic.code = problem.rule;
        return diagnostic;
    }

    /**
     * Converts an offset within a comment body into a document range.
     *
     * `extractDocBlocks` records where each body starts in the file, and
     * `demargin()` preserves length, so a body offset maps onto a file offset by
     * simple addition. The exception is a `//!` block, whose prefixes are stripped
     * when the lines are joined; there the block's first line is used instead.
     */
    rangeForOffset(document, block, offset, length) {
        if (typeof offset !== 'number' || block.fromLineComment) {
            const line = Math.min(block.line, Math.max(0, document.lineCount - 1));
            return document.lineAt(line).range;
        }
        const absolute = block.offset + offset;
        const start = document.positionAt(Math.max(0, absolute));
        if (typeof length === 'number') {
            return new vscode.Range(start, document.positionAt(absolute + length));
        }
        // Highlight the command word the problem points at.
        const lineText = document.lineAt(start.line).text;
        const match = /\\[A-Za-z0-9]+|\S+/.exec(lineText.slice(start.character));
        const width = match ? match[0].length : 1;
        return new vscode.Range(start, start.translate(0, width));
    }

    dispose() {
        for (const timer of this.timers.values()) clearTimeout(timer);
        this.timers.clear();
        this.collection.dispose();
    }
}

/** True when the comment has something other than annotations in it. */
function hasBodyContent(doc) {
    if (doc.body && doc.body.length) return true;
    return Boolean(doc.brief && doc.brief.length);
}

module.exports = { QDocLinter };
