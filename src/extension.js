'use strict';
/**
 * QDocPreview — live preview for QDoc documentation.
 *
 * Activation is deliberately narrow. The extension only does work for files that
 * live under a configured root (`qdocPreview.roots`) or, when that setting is
 * empty, inside a workspace folder that contains at least one `.qdocconf`.
 */

const path = require('path');
const vscode = require('vscode');
const { ConfIndex } = require('./config/confIndex');
const { ConfResolver } = require('./config/confResolver');
const { rootConfigs, collectDocumentationFiles } = require('./config/docFiles');
const { PreviewPanel, readSettings } = require('./preview/panel');
const { looksLikeQDoc, documentKind } = require('./doc/comments');
const { QDocLinter } = require('./diagnostics');
const {
    matchesAnyRoot,
    globMatches,
    extensionCanHoldDoc,
    PREVIEWABLE_EXTENSIONS,
    HEADER_EXTENSIONS,
} = require('./extension-helpers');

/** @param {vscode.ExtensionContext} context */
function activate(context) {
    const index = new ConfIndex(context);
    const resolver = new ConfResolver(index);
    const preview = new PreviewPanel(context, resolver);
    const linter = new QDocLinter(resolver);
    context.subscriptions.push({ dispose: () => linter.dispose() });

    /** Lints `document` when it is one we handle. */
    const lintIfRelevant = async (document, debounce) => {
        if (!document) return;
        // A `.qdocconf` is linted as a configuration in its own right. It is
        // not previewable, so it must not go through canPreview — and the file
        // being a QDoc configuration is itself the Qt-related evidence the
        // content gates exist to establish.
        if (!isConfigFile(document) && !(await canPreview(document, index, resolver))) return;
        if (debounce) linter.schedule(document);
        else await linter.lint(document);
    };

    index.load();
    index.startWatching();
    context.subscriptions.push(
        index.onDidChange.event(() => {
            resolver.clearCaches();
            const editor = vscode.window.activeTextEditor;
            if (editor && preview.isVisible) void preview.update(editor.document);
        })
    );

    const updateContextKey = async () => {
        const editor = vscode.window.activeTextEditor;
        const can = editor ? await canPreview(editor.document, index, resolver) : false;
        void vscode.commands.executeCommand('setContext', 'qdocPreview.canPreview', can);
    };

    // ------------------------------------------------------------- commands

    context.subscriptions.push(
        vscode.commands.registerCommand('qdocPreview.showPreviewToSide', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('QDocPreview: open a file first.');
                return;
            }
            if (!(await requirePreviewable(editor.document, index, resolver))) return;
            preview.show(editor.document, vscode.ViewColumn.Beside);
        }),

        vscode.commands.registerCommand('qdocPreview.showPreview', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            if (!(await requirePreviewable(editor.document, index, resolver))) return;
            preview.show(editor.document, editor.viewColumn || vscode.ViewColumn.One);
        }),

        vscode.commands.registerCommand('qdocPreview.refresh', async () => {
            resolver.clearCaches();
            const editor = vscode.window.activeTextEditor;
            if (editor && preview.isVisible) await preview.update(editor.document);
            if (editor) await lintIfRelevant(editor.document, false);
        }),

        vscode.commands.registerCommand('qdocPreview.rescanConfigurations', async () => {
            const total = await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Window, title: 'QDocPreview: scanning .qdocconf files…' },
                () => index.rescanAll()
            );
            resolver.clearCaches();
            vscode.window.showInformationMessage(
                `QDocPreview: found ${total} .qdocconf file${total === 1 ? '' : 's'}.`
            );
        }),

        vscode.commands.registerCommand('qdocPreview.lintWorkspaceFolder', async () => {
            const editor = vscode.window.activeTextEditor;
            const folder = editor
                ? vscode.workspace.getWorkspaceFolder(editor.document.uri)
                : (vscode.workspace.workspaceFolders || [])[0];
            if (!folder) {
                vscode.window.showInformationMessage('QDocPreview: no workspace folder to lint.');
                return;
            }
            const settings = readSettings(folder.uri);
            const excludeGlobs =
                vscode.workspace.getConfiguration('qdocPreview', folder.uri).get('excludeGlobs') ||
                [];
            const confPaths = await index.configsFor(folder.uri);
            if (!confPaths.length) {
                vscode.window.showInformationMessage(
                    `QDocPreview: no .qdocconf in "${folder.name}". A documentation build reads ` +
                        'only the files a .qdocconf declares, so there is nothing to lint here.'
                );
                return;
            }

            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: 'QDocPreview: linting QDoc comments',
                    cancellable: true,
                },
                async (progress, token) => {
                    // What a build would read, rather than every file in the folder:
                    // the configurations name their own source, header and example
                    // directories, and nothing outside those is ever parsed.
                    progress.report({ message: `reading ${confPaths.length} .qdocconf file(s)` });
                    const configs = [];
                    for (const confPath of confPaths) {
                        if (token.isCancellationRequested) return;
                        try {
                            // The same cache the lint below will use, so this warms it
                            // rather than duplicating the work.
                            configs.push(resolver.parseCached(confPath, settings).config);
                        } catch {
                            // A configuration too broken to parse declares nothing.
                        }
                    }

                    const skipped = [];
                    const files = [];
                    let scannedDirs = 0;
                    for (const { file } of collectDocumentationFiles(rootConfigs(configs), {
                        within: folder.uri.fsPath,
                        excludeGlobs,
                        skipped,
                        cancelled: () => token.isCancellationRequested,
                        onDirectory: () => {
                            scannedDirs++;
                        },
                    })) {
                        files.push(vscode.Uri.file(file));
                        if (files.length % 500 === 0) {
                            progress.report({
                                message: `${files.length} declared file(s) in ${scannedDirs} directories`,
                            });
                            await new Promise((resolve) => setTimeout(resolve, 0));
                        }
                    }
                    if (token.isCancellationRequested) return;

                    const outside = skipped.length
                        ? ` ${skipped.length} declared location(s) lie outside this folder and were not scanned.`
                        : '';
                    if (!files.length) {
                        vscode.window.showInformationMessage(
                            `QDocPreview: the ${confPaths.length} .qdocconf file(s) in ` +
                                `"${folder.name}" declare no file a build would parse. This can ` +
                                'happen when a sourcedirs uses an unset $VAR (see ' +
                                '"qdocPreview.configVars") or when "qdocPreview.excludeGlobs" ' +
                                `excludes everything.${outside}`
                        );
                        return;
                    }

                    // A narrower run must not leave a wider one's findings behind.
                    linter.forgetScanned();

                    let done = 0;
                    let withComments = 0;
                    let flagged = 0;
                    for (const uri of files) {
                        if (token.isCancellationRequested) break;
                        done++;
                        if (done % 25 === 0) {
                            progress.report({
                                message: `${done} of ${files.length} files`,
                                increment: (25 / files.length) * 100,
                            });
                            // Yield so the UI stays responsive on a large checkout.
                            await new Promise((resolve) => setTimeout(resolve, 0));
                        }
                        try {
                            const document = await vscode.workspace.openTextDocument(uri);
                            // Still worth asking: a declared file may hold no comment
                            // at all, and `qdocPreview.roots` still applies.
                            if (!(await canPreview(document, index, resolver))) continue;
                            withComments++;
                            // Not `lint()`: VS Code disposes a document opened this way
                            // and never shown, and the close listener would take the
                            // result with it. `lintForScan` publishes to stay.
                            if (await linter.lintForScan(document)) flagged++;
                        } catch {
                            // Unreadable or binary file: skip it.
                        }
                    }
                    const cancelled = token.isCancellationRequested ? ' (cancelled)' : '';
                    vscode.window.showInformationMessage(
                        `QDocPreview: ${files.length} file(s) declared by ${confPaths.length} ` +
                            `.qdocconf file(s), ${withComments} with QDoc comments, ${flagged} ` +
                            `with problems. See the Problems panel.${cancelled}${outside}`
                    );
                }
            );
        }),

        vscode.commands.registerCommand('qdocPreview.showActiveConfiguration', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            const settings = readSettings(editor.document.uri);
            const { confPath, context: resolved } = await resolver.contextFor(
                editor.document.uri,
                settings
            );
            if (!confPath) {
                const count = index.all().length;
                vscode.window.showWarningMessage(
                    `QDocPreview: no .qdocconf associated with this file (${count} known in the workspace).`
                );
                return;
            }
            const choice = await vscode.window.showInformationMessage(
                `QDocPreview uses ${path.basename(confPath)} — ` +
                    `${resolved.imageDirs.length} image dir(s), ` +
                    `${resolved.exampleDirs.length} example dir(s), ` +
                    `${resolved.macros.size} macro(s).`,
                'Open Configuration'
            );
            if (choice === 'Open Configuration') {
                const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(confPath));
                await vscode.window.showTextDocument(doc);
            }
        })
    );

    // -------------------------------------------------------------- listeners

    context.subscriptions.push(
        vscode.workspace.onDidChangeTextDocument((event) => {
            if (preview.isVisible) preview.scheduleUpdate(event.document);
            void lintIfRelevant(event.document, true);
        }),

        vscode.workspace.onDidOpenTextDocument((document) => {
            void lintIfRelevant(document, false);
        }),

        vscode.workspace.onDidCloseTextDocument((document) => {
            linter.clear(document);
        }),

        // A folder lint's results outlive the documents it read, so they need a way
        // out: nothing else would remove a problem reported against a file that has
        // since been deleted or moved.
        vscode.workspace.onDidDeleteFiles((event) => {
            for (const file of event.files) linter.forget(file);
        }),

        vscode.workspace.onDidRenameFiles((event) => {
            for (const { oldUri } of event.files) linter.forget(oldUri);
        }),

        vscode.window.onDidChangeActiveTextEditor(async (editor) => {
            await updateContextKey();
            if (!editor) return;
            void lintIfRelevant(editor.document, false);
            if (!preview.isVisible) return;
            if (await canPreview(editor.document, index, resolver)) {
                await preview.update(editor.document);
            }
        }),

        vscode.window.onDidChangeTextEditorSelection((event) => {
            if (!preview.isVisible) return;
            if (!preview.currentUri) return;
            if (event.textEditor.document.uri.toString() !== preview.currentUri.toString()) return;
            preview.syncCursor(event.selections[0].active.line);
        }),

        vscode.workspace.onDidChangeConfiguration((event) => {
            if (!event.affectsConfiguration('qdocPreview')) return;
            resolver.clearCaches();
            if (event.affectsConfiguration('qdocPreview.excludeGlobs')) {
                void index.rescanAll();
            }
            const editor = vscode.window.activeTextEditor;
            if (editor && preview.isVisible) void preview.update(editor.document);
            if (editor) void lintIfRelevant(editor.document, false);
            void updateContextKey();
        })
    );

    context.subscriptions.push({ dispose: () => preview.dispose() });
    context.subscriptions.push({ dispose: () => index.dispose() });

    void updateContextKey();
    for (const document of vscode.workspace.textDocuments) {
        void lintIfRelevant(document, false);
    }
}

/**
 * True when the document is a file QDocPreview should handle: a previewable
 * extension, inside a configured root, containing QDoc markup.
 *
 * @param {vscode.TextDocument} document
 * @param {ConfIndex} index
 * @param {ConfResolver} [resolver] needed only to settle a header, whose documentation
 *   counts only when the configuration asks for it
 */
async function canPreview(document, index, resolver) {
    if (document.uri.scheme !== 'file') return false;
    const ext = path.extname(document.fileName).toLowerCase();
    const isHeader = HEADER_EXTENSIONS.has(ext);
    if (!PREVIEWABLE_EXTENSIONS.has(ext) && !isHeader) return false;
    if (!isUnderConfiguredRoot(document.uri)) return false;
    // A file that is documentation all the way through needs no `/*!` to prove it:
    // most `.qdocinc` fragments have none.
    if (!documentKind(document.fileName).wholeFileIsDoc && !looksLikeQDoc(document.getText())) {
        return false;
    }

    // Only now, for a header that does hold a comment, is it worth reading a
    // configuration to find out whether QDoc would read it too.
    if (isHeader) {
        if (!resolver) return false;
        const { context } = await resolver.contextFor(document.uri, readSettings(document.uri));
        if (!extensionCanHoldDoc(ext, context.documentationInHeaders)) return false;
    }

    const settings = vscode.workspace.getConfiguration('qdocPreview', document.uri);
    const roots = settings.get('roots') || [];
    if (roots.length) return true;

    // Without explicit roots, require the workspace folder to look Qt-related.
    const configs = await index.configsFor(document.uri);
    return configs.length > 0;
}

/** Whether `document` is a `.qdocconf` the linter should treat as its own subject. */
function isConfigFile(document) {
    return (
        document.uri.scheme === 'file' &&
        path.extname(document.fileName).toLowerCase() === '.qdocconf' &&
        isUnderConfiguredRoot(document.uri)
    );
}

/**
 * Checks `qdocPreview.roots` for `uri`. Entries may be absolute paths, paths
 * relative to a workspace folder, or globs.
 *
 * @param {vscode.Uri} uri
 */
function isUnderConfiguredRoot(uri) {
    const settings = vscode.workspace.getConfiguration('qdocPreview', uri);
    const roots = settings.get('roots') || [];
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return matchesAnyRoot(roots, uri.fsPath, folder && folder.uri.fsPath);
}

async function requirePreviewable(document, index, resolver) {
    if (await canPreview(document, index, resolver)) return true;
    const ext = path.extname(document.fileName).toLowerCase();
    if (!PREVIEWABLE_EXTENSIONS.has(ext) && !HEADER_EXTENSIONS.has(ext)) {
        vscode.window.showInformationMessage(
            'QDocPreview: this file type cannot contain QDoc markup.'
        );
        return false;
    }
    if (!isUnderConfiguredRoot(document.uri)) {
        vscode.window.showInformationMessage(
            'QDocPreview is inactive here. Add this folder to "qdocPreview.roots" to enable it.'
        );
        return false;
    }
    // A header can hold documentation; the difference is that QDoc only reads it when
    // told to, so name the variable that turns it on rather than claiming it cannot.
    // Only when the variable really is off, or a header that opts in would be told the
    // wrong thing about why its empty comment produced nothing.
    if (HEADER_EXTENSIONS.has(ext)) {
        const context = resolver
            ? (await resolver.contextFor(document.uri, readSettings(document.uri))).context
            : {};
        if (!context.documentationInHeaders) {
            vscode.window.showInformationMessage(
                'QDocPreview: QDoc reads documentation from headers only where the .qdocconf ' +
                    'sets "documentationinheaders". Without it this documentation is not ' +
                    'generated, so there is nothing to preview.'
            );
            return false;
        }
    }
    const configs = await index.configsFor(document.uri);
    if (!configs.length) {
        vscode.window.showInformationMessage(
            'QDocPreview: no .qdocconf found in this workspace, so the folder does not look Qt-related. ' +
                'Set "qdocPreview.roots" to enable the preview anyway.'
        );
        return false;
    }
    vscode.window.showInformationMessage('QDocPreview: no QDoc comments found in this file.');
    return false;
}

function deactivate() {}

module.exports = { activate, deactivate, canPreview, globMatches, isUnderConfiguredRoot };
