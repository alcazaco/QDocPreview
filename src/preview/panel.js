'use strict';
/**
 * The preview webview: builds an HTML document from a source file and keeps it in
 * step with the editor.
 *
 * One panel is shared across documents, the way the built-in Markdown preview
 * behaves. `localResourceRoots` covers the workspace folders so `\image` can load
 * pictures straight out of the repository.
 */

const path = require('path');
const vscode = require('vscode');
const { extractDocBlocks, documentKind } = require('../doc/comments');
const { parseDoc } = require('../doc/parser');
const { Renderer, escapeHtml, escapeAttr } = require('../render/html');
const { resolveLinks } = require('../render/anchors');
const { Rules } = require('../doc/rules');
const { isSuppressedWarning } = require('../doc/commands');
const { findQuoteFile, findImageFile, findRawImageFile } = require('../doc/quoter');
const { ownConfigProblems } = require('../extension-helpers');

const VIEW_TYPE = 'qdocPreview.preview';

class PreviewPanel {
    /**
     * @param {vscode.ExtensionContext} context
     * @param {import('../config/confResolver').ConfResolver} resolver
     */
    constructor(context, resolver) {
        this.context = context;
        this.resolver = resolver;
        /** @type {vscode.WebviewPanel|undefined} */
        this.panel = undefined;
        /** @type {vscode.Uri|undefined} */
        this.currentUri = undefined;
        this.timer = undefined;
        this.lastConfPath = null;
        // Document whose shell is currently loaded in the webview.
        this.loadedUri = undefined;
    }

    /**
     * @param {vscode.TextDocument} document
     * @param {vscode.ViewColumn} column
     */
    show(document, column) {
        if (!this.panel) {
            this.panel = vscode.window.createWebviewPanel(
                VIEW_TYPE,
                'QDoc Preview',
                { viewColumn: column, preserveFocus: true },
                {
                    enableScripts: true,
                    retainContextWhenHidden: true,
                    localResourceRoots: this.resourceRoots(),
                }
            );
            this.panel.onDidDispose(() => {
                this.panel = undefined;
                this.currentUri = undefined;
                this.loadedUri = undefined;
            });
            this.panel.webview.onDidReceiveMessage((message) => this.onMessage(message));
        } else {
            this.panel.reveal(column, true);
        }
        this.currentUri = document.uri;
        void this.update(document);
    }

    resourceRoots() {
        const roots = [vscode.Uri.file(path.join(this.context.extensionPath, 'media'))];
        for (const folder of vscode.workspace.workspaceFolders || []) roots.push(folder.uri);
        const settings = vscode.workspace.getConfiguration('qdocPreview');
        const qtDocs = settings.get('qtInstallDocs');
        if (qtDocs) roots.push(vscode.Uri.file(qtDocs));
        return roots;
    }

    get isVisible() {
        return Boolean(this.panel);
    }

    /** Debounced refresh, used while typing. */
    scheduleUpdate(document) {
        if (!this.panel || !this.currentUri) return;
        if (document.uri.toString() !== this.currentUri.toString()) return;
        const delay = vscode.workspace.getConfiguration('qdocPreview').get('updateDelay') || 300;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.update(document);
        }, delay);
    }

    onMessage(message) {
        if (!message) return;
        if (message.type === 'revealLine' && this.currentUri) {
            const editor = vscode.window.visibleTextEditors.find(
                (e) => e.document.uri.toString() === this.currentUri.toString()
            );
            if (editor) {
                const line = Math.max(0, Math.min(message.line, editor.document.lineCount - 1));
                const position = new vscode.Position(line, 0);
                editor.selection = new vscode.Selection(position, position);
                editor.revealRange(
                    new vscode.Range(position, position),
                    vscode.TextEditorRevealType.InCenterIfOutsideViewport
                );
            }
        }
    }

    /** Scrolls the preview to the block containing `line`. */
    syncCursor(line) {
        if (!this.panel) return;
        if (!vscode.workspace.getConfiguration('qdocPreview').get('scrollSync')) return;
        void this.panel.webview.postMessage({ type: 'cursor', line });
    }

    /**
     * Re-renders the preview.
     *
     * Assigning `webview.html` reloads the document and discards the scroll
     * position, which made the preview jump to the top on every keystroke. The shell
     * is therefore written once per file, and later updates are posted as a message
     * for the page to swap in, leaving the scroll offset untouched.
     *
     * @param {vscode.TextDocument} document
     */
    async update(document) {
        if (!this.panel) return;
        this.currentUri = document.uri;
        this.panel.title = `QDoc Preview: ${path.basename(document.fileName)}`;

        // `show()` and the listeners discard this promise, so a throw anywhere
        // below would leave a webview that never receives HTML — a blank panel
        // indistinguishable from a hang. Whatever goes wrong, the panel says so.
        let rendered;
        try {
            const settings = readSettings(document.uri);
            const { confPath, context } = await this.resolver.contextFor(document.uri, settings);
            this.lastConfPath = confPath;
            rendered = this.renderContent(document, confPath, context, settings, this.panel.webview);
        } catch (err) {
            rendered = {
                body:
                    `<div class="qdoc-error">QDocPreview failed to render ` +
                    `<code>${escapeHtml(path.basename(document.fileName))}</code>: ` +
                    `<pre>${escapeHtml(String((err && err.stack) || err))}</pre>` +
                    `Please report this at ` +
                    `https://github.com/alcazaco/QDocPreview/issues.</div>`,
                status: '',
            };
        }
        if (!this.panel) return;

        const webview = this.panel.webview;
        if (this.loadedUri === document.uri.toString()) {
            void webview.postMessage({
                type: 'render',
                body: rendered.body,
                status: rendered.status,
            });
            return;
        }

        webview.html = this.buildShell(rendered, webview, document.uri.toString());
        this.loadedUri = document.uri.toString();
    }

    /**
     * The level a problem should appear at in the preview, or null when its rule is
     * off. Mirrors what the linter does, so the two never disagree.
     */
    resolveProblem(problem, settings, context) {
        if (!settings.diagnosticsEnabled) return null;
        const suppressed = isSuppressedWarning(problem.message, context.spurious);
        const rule = problem.synthetic ? 'expanded-text' : problem.rule;
        return settings.rules.resolve({ rule, suppressed });
    }

    /** Wraps rendered content in the page shell, for the first load of a file. */
    buildShell(rendered, webview, documentUri) {
        const cssUri = webview.asWebviewUri(
            vscode.Uri.file(path.join(this.context.extensionPath, 'media', 'preview.css'))
        );
        const jsUri = webview.asWebviewUri(
            vscode.Uri.file(path.join(this.context.extensionPath, 'media', 'preview.js'))
        );
        const nonce = makeNonce();
        const csp =
            `default-src 'none'; ` +
            `img-src ${webview.cspSource} https: data:; ` +
            `style-src ${webview.cspSource} 'unsafe-inline'; ` +
            // `macro.youtube.HTML` is an `<iframe>` in an online configuration, and
            // `default-src 'none'` refuses one outright. Named rather than opened up
            // to all of `https:`, since this is the only embed Qt's macros produce.
            `frame-src https://www.youtube.com https://www.youtube-nocookie.com; ` +
            `script-src 'nonce-${nonce}';`;

        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${cssUri}">
<title>QDoc Preview</title>
</head>
<body data-qdoc-uri="${escapeAttr(documentUri || '')}">
<div class="qdoc-root">
<div id="qdoc-status-host">${rendered.status}</div>
<main class="qdoc-content" id="qdoc-content-host">
${rendered.body}
</main>
</div>
<script nonce="${nonce}" src="${jsUri}"></script>
</body>
</html>`;
    }

    /**
     * Renders a document to the two fragments the page is made of.
     *
     * @param {vscode.TextDocument} document
     * @param {string|null} confPath
     * @param {object} context
     * @param {object} settings
     * @param {vscode.Webview} webview
     * @returns {{body: string, status: string}}
     */
    renderContent(document, confPath, context, settings, webview) {
        const text = document.getText();
        const kind = documentKind(document.fileName, text);
        const blocks = extractDocBlocks(text, { wholeFileIsDoc: kind.wholeFileIsDoc });

        const renderer = new Renderer({
            resolveImage: (src) => resolveImageUri(src, context.imageSearchDirs, webview),
            resolveRawImage: (src) =>
                resolveRawImageUri(
                    src,
                    context.imageSearchDirs,
                    context.extraImageFiles,
                    webview
                ),
            exampleDirs: context.exampleDirs,
            fileSearchCache: context.fileSearchCache,
            showUnsupported: settings.showUnsupported,
            showTopicHeaders: settings.showTopicHeaders,
            altTextDisplay: settings.altTextDisplay,
            reportMissingAltText:
                settings.diagnosticsEnabled && settings.rules.enabled('missing-alt-text'),
            showProblem: (node) => Boolean(this.resolveProblem(node, settings, context)),
        });

        const rendered = [];
        let shown = 0;
        const allProblems = [];

        for (let i = 0; i < blocks.length; i++) {
            const block = blocks[i];
            let doc;
            try {
                doc = parseDoc(block.text, {
                    macros: context.macros,
                    defines: context.defines,
                    tabSize: context.tabSize,
                    codeLanguages: context.codeLanguages,
                    fragment: kind.fragment,
                    quoted: kind.quoted,
                    resolveInclude: (name) => resolveIncludeFile(name, context, document),
                });
            } catch (err) {
                rendered.push(
                    `<section class="qdoc-block"><div class="qdoc-error">Failed to parse the comment at line ${
                        block.line + 1
                    }: ${escapeHtml(String(err && err.message ? err.message : err))}</div></section>`
                );
                continue;
            }
            if (doc.isInternal && !settings.includeInternal) continue;
            doc.line = block.line;
            // Lets the renderer show the declaration a topicless comment documents.
            doc.followingDeclaration = block.followingDeclaration;
            // One comment's render fault must not blank the rest of the page;
            // the linter already guards its renderBlock the same way.
            try {
                rendered.push(renderer.renderBlock(doc, i));
            } catch (err) {
                rendered.push(
                    `<section class="qdoc-block"><div class="qdoc-error">Failed to render the comment at line ${
                        block.line + 1
                    }: ${escapeHtml(String(err && err.message ? err.message : err))}</div></section>`
                );
            }
            shown++;
            for (const problem of doc.problems) {
                const resolved = this.resolveProblem(problem, settings, context);
                if (!resolved) continue;
                allProblems.push({
                    line: lineOfProblem(document, block, problem),
                    message: problem.message,
                    level: resolved.level,
                    suppressed: resolved.suppressed,
                });
            }
        }

        const body = rendered.length
            ? rendered.join('\n<hr class="qdoc-block-separator">\n')
            : `<p class="qdoc-empty">No QDoc comments found in this file.</p>`;

        // Links are emitted before later comments in the file have been seen, so
        // they are resolved here, once every anchor on the page is known.
        const linked = resolveLinks(body, renderer.anchors).html;

        const status = this.buildStatusBar(confPath, context, shown, blocks.length, allProblems, kind);
        return { body: linked, status };
    }

    buildStatusBar(confPath, context, shown, total, problems, kind = {}) {
        const parts = [];
        if (confPath) {
            // No configuration declares this file, so the one in effect was picked by
            // proximity. Its macros and tab width are the best guess available, but
            // saying so matters: its snippet and image directories are another
            // module's, and a build would not read this file at all.
            const guessed = context.confClaimsFile === false;
            const note = guessed
                ? ' <span class="qdoc-status-note" title="No configuration lists this ' +
                  'file; the nearest one supplies macros and tab width.">' +
                  '(nearest match)</span>'
                : '';
            parts.push(
                `<span class="qdoc-status-item" title="${escapeAttr(confPath)}">` +
                    `Config: <code>${escapeHtml(path.basename(confPath))}</code>${note}</span>`
            );
            if (context.project) {
                parts.push(`<span class="qdoc-status-item">Project: ${escapeHtml(context.project)}</span>`);
            }
        } else {
            parts.push(
                '<span class="qdoc-status-item qdoc-status-warn">No .qdocconf found — ' +
                    'images, snippets and macros cannot be resolved</span>'
            );
        }
        parts.push(
            `<span class="qdoc-status-item">${shown} of ${total} comment${total === 1 ? '' : 's'}</span>`
        );
        // A fragment has no title, no topic and often no beginning: say so, or its
        // preview just looks like a page that failed to render its header.
        if (kind.quoted) {
            parts.push(
                '<span class="qdoc-status-item" title="A file under a snippets directory ' +
                    'with no topic command. \\snippet lifts it verbatim into another page, so ' +
                    'it is not checked as markup.">Quoted by <code>\\snippet</code></span>'
            );
        } else if (kind.fragment) {
            parts.push(
                '<span class="qdoc-status-item" title="Another file pulls this in with ' +
                    '\\include or \\input. \\1..\\9 stand for arguments the caller passes, and ' +
                    'the dashed rules mark the sections it can ask for by name.">' +
                    'Fragment for <code>\\include</code></span>'
            );
        }

        // Every problem this `.qdocconf` holds, not a whitelisted couple: a bad
        // `include(`, a missing `=`, an unterminated string are exactly what a preview
        // should be complaining about, and those were previously dropped here.
        //
        // Only this file's own, though. The include chain reaches Qt's installed
        // globals, and previewing a page in qtdoc listed seven problems from those
        // against four of qtdoc's own — noise nobody editing the page can act on. The
        // rest are reported against the files that hold them, in the Problems panel,
        // when one of those files is open.
        const configProblems = ownConfigProblems(context.problems, confPath);
        let detail = '';
        if (configProblems.length) {
            const items = configProblems
                .slice(0, 12)
                .map((p) => {
                    const where = p.file
                        ? `<span class="qdoc-status-where">${escapeHtml(path.basename(p.file))}` +
                          `${p.line ? `:${p.line}` : ''}</span> `
                        : '';
                    return `<li>${where}${escapeHtml(p.message)}</li>`;
                })
                .join('');
            const more =
                configProblems.length > 12
                    ? `<li>… ${configProblems.length - 12} more</li>`
                    : '';
            detail +=
                `<details class="qdoc-status-detail" open><summary>${configProblems.length} ` +
                `configuration problem${configProblems.length === 1 ? '' : 's'}</summary>` +
                `<ul>${items}${more}</ul></details>`;
        }
        if (problems.length) {
            const items = problems
                .slice(0, 20)
                .map((p) => {
                    const note = p.suppressed
                        ? ' <span class="qdoc-status-where">(silenced by the .qdocconf)</span>'
                        : '';
                    return `<li>Line ${p.line}: ${escapeHtml(p.message)}${note}</li>`;
                })
                .join('');
            detail += `<details class="qdoc-status-detail"><summary>${problems.length} markup warning${
                problems.length === 1 ? '' : 's'
            }</summary><ul>${items}</ul></details>`;
        }

        return `<header class="qdoc-status">${parts.join('')}${detail}</header>`;
    }

    dispose() {
        if (this.timer) clearTimeout(this.timer);
        if (this.panel) this.panel.dispose();
    }
}

/**
 * The document line a problem sits on, 1-based.
 *
 * The problem's offset is relative to the comment, so it has to be added to where
 * the comment starts; using the comment's own line reports every warning in a file
 * against the first one, which is no help at all in a long `.qdoc` page.
 */
function lineOfProblem(document, block, problem) {
    if (typeof problem.offset !== 'number' || block.fromLineComment) return block.line + 1;
    return document.positionAt(Math.max(0, block.offset + problem.offset)).line + 1;
}

/** Reads and normalises the extension's settings for `uri`. */
function readSettings(uri) {
    const config = vscode.workspace.getConfiguration('qdocPreview', uri);
    return {
        roots: config.get('roots') || [],
        qtInstallDocs: config.get('qtInstallDocs') || '',
        configVars: config.get('configVars') || {},
        showUnsupported: config.get('showUnsupported') !== false,
        showTopicHeaders: config.get('showTopicHeaders') !== false,
        includeInternal: config.get('includeInternal') !== false,
        altTextDisplay: config.get('altText.display') || 'caption',
        diagnosticsEnabled: config.get('diagnostics.enabled') !== false,
        rules: new Rules(config.get('diagnostics.rules') || {}, {
            suppressedByConfig: config.get('diagnostics.suppressedByConfig') || 'downgrade',
        }),
    };
}

/**
 * Resolves an image against the configured search directories and converts it to a
 * URI the webview may load.
 */
function resolveImageUri(src, searchDirs, webview) {
    const found = findImageFile(src, searchDirs);
    return found ? webview.asWebviewUri(vscode.Uri.file(found)).toString() : null;
}

/**
 * The same, for an image named from inside raw HTML, whose path is relative to
 * QDoc's output directory rather than to an `imagedirs` root.
 */
function resolveRawImageUri(src, searchDirs, extraImageFiles, webview) {
    const found = findRawImageFile(src, searchDirs, extraImageFiles);
    return found ? webview.asWebviewUri(vscode.Uri.file(found)).toString() : null;
}

/**
 * Resolves `\include` against the document's own directory, `sourcedirs` and
 * `exampledirs` — the directories `Config::getIncludeFilePath` searches.
 *
 * The search has to recurse: Qt writes `\include qdir.cpp {section}` while
 * `sourcedirs` points at the module root, so the file sits several levels down.
 */
function resolveIncludeFile(name, context, document) {
    const fs = require('fs');
    const dirs = [
        path.dirname(document.fileName),
        ...(context.sourceDirs || []),
        ...(context.exampleDirs || []),
    ];
    const resolved = findQuoteFile(name, dirs, context.fileSearchCache);
    if (!resolved) return null;
    try {
        return { text: fs.readFileSync(resolved, 'utf8'), path: resolved };
    } catch {
        return null;
    }
}

function makeNonce() {
    let out = '';
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
}

module.exports = { PreviewPanel, VIEW_TYPE, readSettings };
