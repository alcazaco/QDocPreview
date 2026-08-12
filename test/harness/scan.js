'use strict';
/**
 * Measures what the folder lint reads, before and after the change that made it
 * follow the `.qdocconf` files.
 *
 *   node test/harness/scan.js [path-to-qt-checkout] [--module <name>]
 *
 * "Before" is what the command used to do: every `**\/*.{qdoc,cpp,h,qml,mm}` under
 * the folder. "After" is what a build would read — `collectDocumentationFiles`.
 * The gap is the point of the change, and the buckets say whether it is the right
 * gap: each dropped file is filed under `tests`, `doc/snippets`, `examples`,
 * `plugins`, or `no sourcedirs` — shapes a documentation build never parses, or
 * (for examples) parses only the `*.qdoc` pages of.
 *
 * A checkout run is a measurement, not a test. Compare a before and an after from
 * the same tree, and read the buckets rather than the totals.
 */

const fs = require('fs');
const path = require('path');

const { qtRoot, qtInstallDocs, isFixtureRoot, walk } = require('./document');
const { parseConfig, BUILD_VARIABLES } = require('../../src/config/confParser');
const { rootConfigs, collectDocumentationFiles } = require('../../src/config/docFiles');

/** What the command's glob used to collect. */
const OLD_PATTERN = /\.(qdoc|cpp|h|qml|mm)$/;

/** Why a file the old sweep read is not read now. */
function bucket(relative) {
    const unix = relative.split(path.sep).join('/');
    if (/(^|\/)tests?\//.test(unix) || unix.includes('/testdata/')) return 'tests';
    if (unix.includes('doc/snippets')) return 'doc/snippets';
    if (unix.startsWith('examples/') || unix.includes('/examples/')) return 'examples';
    if (unix.includes('/plugins/') || unix.includes('/platformsupport/')) return 'plugins';
    return 'no sourcedirs';
}

function scanFolder(folder, variables) {
    const before = walk(folder, OLD_PATTERN).sort();

    const configs = [];
    for (const confFile of walk(folder, /\.qdocconf$/)) {
        try {
            configs.push(parseConfig(confFile, { variables }));
        } catch {
            // A configuration too broken to parse declares nothing.
        }
    }

    const started = Date.now();
    let directories = 0;
    const skipped = [];
    const after = [
        ...collectDocumentationFiles(rootConfigs(configs), {
            within: folder,
            skipped,
            onDirectory: () => {
                directories++;
            },
        }),
    ]
        .map((entry) => entry.file)
        .sort();

    return {
        configs: configs.length,
        roots: rootConfigs(configs).length,
        before,
        after,
        directories,
        skipped,
        ms: Date.now() - started,
    };
}

function report(label, folder, result) {
    const kept = new Set(result.after);
    const lost = result.before.filter((file) => !kept.has(file));
    const gained = result.after.filter((file) => !result.before.includes(file));

    console.log(
        `${label.padEnd(22)} confs=${String(result.configs).padStart(4)} ` +
            `roots=${String(result.roots).padStart(4)} ` +
            `read ${String(result.before.length).padStart(6)} -> ${String(
                result.after.length
            ).padStart(5)}  ` +
            `dirs=${String(result.directories).padStart(5)} ${result.ms}ms`
    );

    if (lost.length) {
        const buckets = new Map();
        for (const file of lost) {
            const key = bucket(path.relative(folder, file));
            buckets.set(key, (buckets.get(key) || 0) + 1);
        }
        const summary = [...buckets.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([key, count]) => `${key} ${count}`)
            .join(', ');
        console.log(`  no longer read: ${lost.length}  (${summary})`);
    }
    if (gained.length) {
        // Files a build reads that the old glob missed — `.qdocinc`, `.cc`, `.js`.
        const extensions = new Map();
        for (const file of gained) {
            const ext = path.extname(file) || '(none)';
            extensions.set(ext, (extensions.get(ext) || 0) + 1);
        }
        const summary = [...extensions.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([ext, count]) => `${ext} ${count}`)
            .join(', ');
        console.log(`  newly read:     ${gained.length}  (${summary})`);
    }
    if (result.skipped.length) {
        console.log(`  outside folder: ${result.skipped.length} declared location(s)`);
    }
}

function main(argv) {
    const args = argv.slice(2);
    const only = args.includes('--module') ? args[args.indexOf('--module') + 1] : null;
    const root = qtRoot(args.find((a) => !a.startsWith('--') && a !== only));
    console.log(`Qt tree: ${root}${isFixtureRoot(root) ? ' (pinned fixtures)' : ''}\n`);

    const variables = { QT_INSTALL_DOCS: qtInstallDocs(root), ...BUILD_VARIABLES };

    // Each repository is its own workspace folder in practice, which is the scope
    // the command works at.
    let folders = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => path.join(root, entry.name));
    if (only) folders = folders.filter((folder) => path.basename(folder) === only);

    for (const folder of folders) {
        const result = scanFolder(folder, variables);
        if (!result.configs && !result.before.length) continue;
        report(path.basename(folder), folder, result);
    }

    console.log('\nRead the buckets, not the totals: a file under tests/ or doc/snippets,');
    console.log('or in no sourcedirs, is one no documentation build has ever parsed.');
}

if (require.main === module) main(process.argv);
module.exports = { scanFolder, bucket };
