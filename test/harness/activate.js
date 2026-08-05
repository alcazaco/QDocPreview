'use strict';
/**
 * Activates the extension outside VS Code and checks it comes up and goes down
 * cleanly.
 *
 *   node test/harness/activate.js              # from this source tree
 *   node test/harness/activate.js --vsix       # from a freshly built .vsix
 *   node test/harness/activate.js --vsix <dir> # from an already-extracted .vsix
 *
 * The `--vsix` form is the one that catches packaging mistakes: a file left out of
 * the archive, a `contributes` entry pointing at something that was never shipped,
 * or a command declared in `package.json` that nothing registers. Loading from the
 * source tree cannot see any of those, because every file is present.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { installStub, repoRoot } = require('./document');
const stub = installStub();

/** Builds and unpacks a .vsix into a temporary directory, returning its root. */
function unpackFreshVsix() {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'qdocpreview-vsix-'));
    const runner = process.execPath;
    execFileSync(runner, [path.join(repoRoot, 'tools', 'package-vsix.js')], {
        cwd: repoRoot,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: 'inherit',
    });
    const vsix = fs
        .readdirSync(repoRoot)
        .filter((f) => f.endsWith('.vsix'))
        .map((f) => ({ f, m: fs.statSync(path.join(repoRoot, f)).mtimeMs }))
        .sort((a, b) => b.m - a.m)[0];
    if (!vsix) throw new Error('no .vsix was produced');
    execFileSync('unzip', ['-q', path.join(repoRoot, vsix.f), '-d', out]);
    return path.join(out, 'extension');
}

function main(argv) {
    const wantsVsix = argv.includes('--vsix');
    const given = wantsVsix ? argv[argv.indexOf('--vsix') + 1] : null;
    const base =
        !wantsVsix ? repoRoot : given && !given.startsWith('--') ? given : unpackFreshVsix();

    const manifest = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
    const entry = path.join(base, manifest.main.replace(/^\.\//, ''));
    console.log(`loading ${wantsVsix ? 'packaged extension' : 'source tree'}: ${base}`);

    const extension = require(entry);
    const subscriptions = [];
    extension.activate({
        subscriptions,
        extensionPath: base,
        workspaceState: {
            _data: {},
            get(key) {
                return this._data[key];
            },
            update(key, value) {
                this._data[key] = value;
                return Promise.resolve();
            },
        },
    });

    let failures = 0;
    const check = (label, ok, detail = '') => {
        console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
        if (!ok) failures++;
    };

    console.log('\nactivation');
    check('activate() completed', true);
    check('registered subscriptions', subscriptions.length > 0, `${subscriptions.length}`);

    console.log('\ncommands');
    const declared = (manifest.contributes.commands || []).map((c) => c.command).sort();
    const registered = [...stub.commands.registered].sort();
    const missing = declared.filter((c) => !registered.includes(c));
    const undeclared = registered.filter((c) => !declared.includes(c));
    check('every declared command is registered', missing.length === 0, missing.join(', '));
    check('no command registered undeclared', undeclared.length === 0, undeclared.join(', '));

    console.log('\ncontributed files');
    const shipped = (relative) => fs.existsSync(path.join(base, relative.replace(/^\.\//, '')));
    for (const grammar of manifest.contributes.grammars || []) {
        check(`grammar ${grammar.path}`, shipped(grammar.path));
    }
    for (const language of manifest.contributes.languages || []) {
        if (language.configuration) {
            check(`language config ${language.configuration}`, shipped(language.configuration));
        }
    }
    for (const asset of ['media/preview.css', 'media/preview.js']) {
        check(`webview asset ${asset}`, shipped(asset));
    }
    if (manifest.icon) check(`icon ${manifest.icon}`, shipped(manifest.icon));

    console.log('\nshutdown');
    for (const subscription of subscriptions) {
        if (subscription && typeof subscription.dispose === 'function') subscription.dispose();
    }
    extension.deactivate();
    check('disposed without throwing', true);

    console.log(`\n${failures ? `${failures} failure(s)` : 'all checks passed'}`);
    return failures;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv) ? 1 : 0;
    } catch (error) {
        console.error(`FAILED: ${error.message}`);
        process.exitCode = 1;
    }
}
