'use strict';
/**
 * Helpers shared by the harnesses: the stubbed `vscode` module, a fake
 * `TextDocument`, and locating a Qt checkout to measure against.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');

const stub = require('./vscode-stub');

/** Where the extension's sources are, however deep the harness lives. */
const repoRoot = path.resolve(__dirname, '..', '..');

/**
 * Makes `require('vscode')` resolve to the stub.
 *
 * The extension is ordinary CommonJS, so intercepting the loader is enough — no
 * bundler, no module registry, nothing to configure.
 */
let installed = false;
function installStub() {
    if (installed) return stub;
    const load = Module._load;
    Module._load = (request, parent, isMain) =>
        request === 'vscode' ? stub : load(request, parent, isMain);
    installed = true;
    return stub;
}

/**
 * A `TextDocument` over a real file, with the parts the extension uses.
 *
 * `positionAt` counts newlines properly rather than returning the origin: the
 * linter's ranges come from it, so a lazy version silently reports everything on
 * line 1 and makes the harness useless for checking offsets.
 *
 * `contents` stands in for what the file holds, for an editor buffer that differs
 * from the disk; every line- and offset-based part reads it rather than the file, as
 * VS Code's would.
 */
function openDocument(file, contents) {
    const text = contents === undefined ? fs.readFileSync(file, 'utf8') : contents;
    const lines = text.split('\n');
    return {
        uri: stub.Uri.file(file),
        fileName: file,
        languageId: /\.qdoc$/.test(file) ? 'qdoc' : 'cpp',
        getText: () => text,
        lineCount: lines.length,
        lineAt: (n) => ({
            text: lines[n] || '',
            range: new stub.Range(new stub.Position(n, 0), new stub.Position(n, (lines[n] || '').length)),
        }),
        positionAt: (offset) => {
            let line = 0;
            let column = 0;
            for (let i = 0; i < offset && i < text.length; i++) {
                if (text[i] === '\n') {
                    line++;
                    column = 0;
                } else column++;
            }
            return new stub.Position(line, column);
        },
    };
}

/**
 * The same document as an unsaved editor buffer holding `contents`.
 *
 * `lintConfig()` reads a dirty `.qdocconf` through the editor rather than from
 * disk, which is the whole point of linting one as you type — and was the one path
 * no harness covered.
 */
function dirtyDocument(file, contents) {
    return { ...openDocument(file, contents), isDirty: true };
}

/**
 * The pinned slice of Qt the sweeps measure against. Mirrors a checkout's layout,
 * because the paths inside the `.qdocconf` files are relative. See its README for
 * what is in it and why.
 */
const qtFixtures = path.join(repoRoot, 'test', 'fixtures', 'qt');

/**
 * `QT_INSTALL_DOCS` for a given checkout: Qt's global configuration carries the
 * macro set, so its absence changes what renders. Harnesses set this themselves
 * rather than relying on the environment — an installed Qt has an older macro set
 * and invents warnings, and a sweep that silently picked one up was how a
 * "regression" in macro handling turned out to be a mis-set variable.
 */
function qtInstallDocs(root) {
    return path.join(root, 'qtbase', 'doc');
}

/**
 * The Qt tree to measure against: the fixture slice, unless a checkout is named by
 * the first argument or `QT_SRC`.
 *
 * The fixture default is what makes the sweeps runnable anywhere, and pins them to
 * markup that only changes when this repository changes. Pointing them at a real
 * checkout is still worth doing — volume finds things 136 files cannot — so it stays
 * one argument away.
 *
 * Whichever it is, it is **read only**. Harnesses render and lint out of it; nothing
 * writes there.
 */
function qtRoot(argument) {
    const named = [argument, process.env.QT_SRC].filter(Boolean);
    for (const candidate of named) {
        if (fs.existsSync(path.join(candidate, 'qtbase'))) return path.resolve(candidate);
    }
    return qtFixtures;
}

/** Whether `qtRoot()` returned the fixtures rather than a checkout. */
function isFixtureRoot(root) {
    return path.resolve(root) === qtFixtures;
}


/** Every file under `dir` whose name matches, ignoring dot directories. */
function walk(dir, pattern = /\.(qdoc|qdocinc|cpp|h|qml)$/, out = []) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (!entry.name.startsWith('.')) walk(full, pattern, out);
        } else if (pattern.test(entry.name)) out.push(full);
    }
    return out;
}

/** The fixture project used by the linting harnesses. */
const fixtures = path.join(repoRoot, 'test', 'fixtures');

/** The declared default of every setting, read from `package.json`. */
function declaredDefaults() {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const properties = manifest.contributes.configuration.properties || {};
    const defaults = {};
    for (const [key, schema] of Object.entries(properties)) {
        defaults[key.replace(/^qdocPreview\./, '')] = schema.default;
    }
    return defaults;
}

/**
 * Makes `vscode.workspace.getConfiguration` answer with the extension's declared
 * defaults, overridden by `overrides`.
 *
 * Taking the defaults from `package.json` rather than restating them keeps a
 * harness from quietly testing settings the extension does not actually ship —
 * which is how the first version of the lint harness came to report no markers at
 * all: it invented a settings object that left `diagnostics.enabled` unset.
 */
function stubConfiguration(overrides = {}) {
    const defaults = declaredDefaults();
    const values = { ...defaults, ...overrides };
    stub.workspace.getConfiguration = () => ({
        get: (key) => values[key],
    });
    return values;
}

/**
 * The settings object the preview works from, built by the extension's own reader
 * so it cannot drift from what VS Code would produce.
 */
function settingsFor(overrides = {}) {
    stubConfiguration(overrides);
    // Required late: it pulls in `vscode`, which must be stubbed first.
    const { readSettings } = require('../../src/preview/panel.js');
    return readSettings(stub.Uri.file(repoRoot));
}

module.exports = {
    stub,
    installStub,
    openDocument,
    dirtyDocument,
    qtRoot,
    qtFixtures,
    qtInstallDocs,
    isFixtureRoot,
    walk,
    repoRoot,
    fixtures,
    declaredDefaults,
    stubConfiguration,
    settingsFor,
};
