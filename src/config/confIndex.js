'use strict';
/**
 * Discovery and caching of `.qdocconf` files in the workspace.
 *
 * Scanning a Qt checkout is expensive and `.qdocconf` files almost never move,
 * so the list of paths is persisted in the workspace state and reused on the next
 * session. A rescan happens only when the cache is empty, when a `.qdocconf` is
 * created, deleted or renamed, or when the user asks for one.
 */

const vscode = require('vscode');

const CACHE_KEY = 'qdocPreview.confIndex.v1';

class ConfIndex {
    /** @param {vscode.ExtensionContext} context */
    constructor(context) {
        this.context = context;
        /** @type {Map<string, string[]>} workspace folder fsPath -> conf paths */
        this.byFolder = new Map();
        this.loaded = false;
        /** @type {vscode.FileSystemWatcher|undefined} */
        this.watcher = undefined;
        this.onDidChange = new vscode.EventEmitter();
    }

    /** Restores the persisted index, if any. */
    load() {
        if (this.loaded) return;
        const stored = this.context.workspaceState.get(CACHE_KEY);
        if (stored && stored.folders) {
            for (const [folder, files] of Object.entries(stored.folders)) {
                if (Array.isArray(files)) this.byFolder.set(folder, files);
            }
        }
        this.loaded = true;
    }

    persist() {
        /** @type {Record<string, string[]>} */
        const folders = {};
        for (const [folder, files] of this.byFolder) folders[folder] = files;
        return this.context.workspaceState.update(CACHE_KEY, { folders, stamp: Date.now() });
    }

    /**
     * Conf paths for the workspace folder containing `uri`, scanning on first use.
     * @param {vscode.Uri} uri
     * @returns {Promise<string[]>}
     */
    async configsFor(uri) {
        this.load();
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (!folder) return [];
        const key = folder.uri.fsPath;
        if (!this.byFolder.has(key)) {
            await this.scanFolder(folder);
        }
        return this.byFolder.get(key) || [];
    }

    /** Every known conf path across all folders. */
    all() {
        this.load();
        const out = [];
        for (const files of this.byFolder.values()) out.push(...files);
        return out;
    }

    /**
     * Scans one workspace folder for `.qdocconf` files.
     * @param {vscode.WorkspaceFolder} folder
     */
    async scanFolder(folder) {
        const settings = vscode.workspace.getConfiguration('qdocPreview', folder.uri);
        const excludes = settings.get('excludeGlobs') || [];
        const limit = settings.get('maxConfigFiles') || 4000;

        const include = new vscode.RelativePattern(folder, '**/*.qdocconf');
        const exclude = excludes.length ? `{${excludes.join(',')}}` : undefined;

        const found = await vscode.workspace.findFiles(include, exclude, limit);
        const paths = found.map((u) => u.fsPath).sort();
        this.byFolder.set(folder.uri.fsPath, paths);
        await this.persist();
        return paths;
    }

    /** Rescans every open workspace folder. */
    async rescanAll() {
        this.byFolder.clear();
        const folders = vscode.workspace.workspaceFolders || [];
        let total = 0;
        for (const folder of folders) {
            const paths = await this.scanFolder(folder);
            total += paths.length;
        }
        this.onDidChange.fire();
        return total;
    }

    /**
     * Watches for `.qdocconf` files appearing or disappearing. Content changes do
     * not invalidate the index — only the resolver's parsed-config cache, which
     * keys on modification time.
     */
    startWatching() {
        if (this.watcher) return;
        this.watcher = vscode.workspace.createFileSystemWatcher('**/*.qdocconf');
        const invalidate = (uri) => {
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            if (folder) this.byFolder.delete(folder.uri.fsPath);
            else this.byFolder.clear();
            void this.persist();
            this.onDidChange.fire();
        };
        this.watcher.onDidCreate(invalidate);
        this.watcher.onDidDelete(invalidate);
        this.context.subscriptions.push(this.watcher);
    }

    dispose() {
        this.onDidChange.dispose();
        if (this.watcher) this.watcher.dispose();
    }
}

module.exports = { ConfIndex, CACHE_KEY };
