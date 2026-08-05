'use strict';
/**
 * Measures how many images in Qt's `\example` documentation the preview can find.
 *
 *   node test/harness/examples.js            # the pinned slice in test/fixtures/qt
 *   node test/harness/examples.js ~/src/qt6  # a real checkout, for volume
 *
 * Example documentation lives beside the example itself, and its screenshots are in
 * a `doc/images` directory that no `imagedirs` entry mentions — QDoc finds them
 * because it searches relative to the example. Before that was handled, every
 * screenshot in every example rendered as a placeholder. The harness reports the
 * narrow search and the widened one side by side so the difference stays visible.
 *
 * Every image must resolve under the widened search; one that does not fails the
 * harness. The fixture slice keeps examples whose images `imagedirs` alone cannot
 * find, so the two columns stay far apart and a regression that quietly narrowed the
 * search would show up rather than passing.
 *
 * Whichever tree it reads, it is read only — nothing is written to it.
 */

const fs = require('fs');
const path = require('path');

const { installStub, qtRoot, qtInstallDocs, isFixtureRoot, walk } = require('./document');
const stub = installStub();
const { ConfResolver } = require('../../src/config/confResolver');
const { extractDocBlocks } = require('../../src/doc/comments');
const { parseDoc } = require('../../src/doc/parser');
const { findImageFile } = require('../../src/doc/quoter');

async function main(argv) {
    const root = qtRoot(argv[2]);
    console.log(`Qt tree: ${root}${isFixtureRoot(root) ? ' (pinned fixtures)' : ''}\n`);

    const settings = {
        // Taken from the tree being read, not the environment: an installed Qt has an
        // older macro set, and a sweep that picked one up invented warnings.
        qtInstallDocs: qtInstallDocs(root),
        configVars: { QT_VERSION: '6.12.0' },
    };
    let unresolved = 0;

    for (const repo of ['qtdeclarative', 'qtbase']) {
        const examples = path.join(root, repo, 'examples');
        if (!fs.existsSync(examples)) {
            console.log(`${repo.padEnd(15)} skipped, no examples`);
            continue;
        }
        const confs = walk(path.join(root, repo), /\.qdocconf$/);
        const resolver = new ConfResolver({ configsFor: async () => confs });

        let docs = 0;
        let images = 0;
        let narrow = 0;
        let wide = 0;
        let unconfigured = 0;
        const started = Date.now();

        for (const file of walk(examples, /\.qdoc$/)) {
            const { confPath, context } = await resolver.contextFor(stub.Uri.file(file), settings);
            if (!confPath) {
                unconfigured++;
                continue;
            }
            for (const block of extractDocBlocks(fs.readFileSync(file, 'utf8'), { wholeFileIsDoc: true })) {
                const parsed = parseDoc(block.text, { macros: context.macros });
                if (!parsed.topics.some((topic) => topic.command === 'example')) continue;
                docs++;
                const collect = (nodes) => {
                    for (const node of nodes) {
                        if (node.type === 'image') {
                            images++;
                            if (findImageFile(node.src, context.imageDirs)) narrow++;
                            if (findImageFile(node.src, context.imageSearchDirs)) wide++;
                        }
                        if (node.children) collect(node.children);
                    }
                };
                collect(parsed.body);
            }
        }

        unresolved += images - wide;
        console.log(
            `${repo.padEnd(15)} \\example docs=${docs} images=${images}` +
                `  found via imagedirs alone=${narrow}  including example dirs=${wide}` +
                `  (${unconfigured} files with no configuration)  ${Date.now() - started}ms`
        );
    }

    if (unresolved) console.log(`\n${unresolved} image(s) still unresolved.`);
    return unresolved;
}

if (require.main === module) {
    main(process.argv)
        .then((unresolved) => {
            process.exitCode = unresolved ? 1 : 0;
        })
        .catch((error) => {
            console.error(`FAILED: ${error.stack.split('\n').slice(0, 4).join('\n')}`);
            process.exitCode = 1;
        });
}
module.exports = { main };
