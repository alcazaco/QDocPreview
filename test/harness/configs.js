'use strict';
/**
 * Measures the configuration checks over every `.qdocconf` in a tree.
 *
 *   node test/harness/configs.js [path-to-qt-checkout]
 *
 * Every file parses, but only parses rooted at a file nothing else includes are
 * judged: an include fragment lacks its includer's context — quickcontrols sets
 * `manifestmeta.highlighted.names` while `manifestmeta.filters` lives in the
 * qtbase file the real root also includes — so judging fragments alone invents
 * problems no build would have. A hit inside a fragment still surfaces through
 * each root that includes it, attributed to the fragment's own file and line,
 * deduplicated by (file, line, message). Hits under a `tests/` or `testdata/`
 * directory are listed separately: QDoc's own test configurations contain
 * deliberate oddities that say nothing about false positives in real
 * documentation.
 *
 * Like the corpus sweep, a checkout run is a measurement, not a test: compare a
 * before and an after from the same tree when changing the key inventory.
 */

const path = require('path');

const { qtRoot, qtInstallDocs, isFixtureRoot, walk } = require('./document');
const { parseConfig, BUILD_VARIABLES } = require('../../src/config/confParser');

const CONFIG_RULES = new Set([
    'config-unknown-variable',
    'config-unknown-output-format',
    'config-invalid-regex',
]);

function main(argv) {
    const root = qtRoot(argv.slice(2).find((a) => !a.startsWith('--')));
    console.log(`Qt tree: ${root}${isFixtureRoot(root) ? ' (pinned fixtures)' : ''}\n`);

    const variables = { QT_INSTALL_DOCS: qtInstallDocs(root), ...BUILD_VARIABLES };
    const files = walk(root, /\.qdocconf$/);

    const configs = [];
    const included = new Set();
    let parsed = 0;
    for (const file of files) {
        let config;
        try {
            config = parseConfig(file, { variables });
        } catch (error) {
            console.log(`CRASH ${file}: ${error.message}`);
            continue;
        }
        parsed++;
        configs.push(config);
        for (const read of config.files) {
            if (path.resolve(read) !== path.resolve(file)) included.add(path.resolve(read));
        }
    }

    const seen = new Set();
    const hits = [];
    for (const config of configs) {
        if (included.has(path.resolve(config.rootFile))) continue;
        for (const problem of config.problems) {
            if (!CONFIG_RULES.has(problem.rule)) continue;
            const key = `${problem.file}:${problem.line}:${problem.message}`;
            if (seen.has(key)) continue;
            seen.add(key);
            hits.push(problem);
        }
    }

    const inTests = (p) => /[\\/](tests|testdata)[\\/]/.test(p.file || '');
    const verdict = hits.filter((p) => !inTests(p));
    const testOnly = hits.filter(inTests);

    const show = (list) => {
        const byRule = new Map();
        for (const p of list) byRule.set(p.rule, [...(byRule.get(p.rule) || []), p]);
        for (const [rule, problems] of byRule) {
            console.log(`${rule} (${problems.length})`);
            for (const p of problems) {
                console.log(`  ${path.relative(root, p.file || '?')}:${p.line}: ${p.message}`);
            }
        }
    };

    console.log(`${parsed} configurations parsed, ${hits.length} distinct hit(s)\n`);
    console.log(`### documentation configurations (${verdict.length})\n`);
    show(verdict);
    if (testOnly.length) {
        console.log(`\n### under tests/ or testdata/ (${testOnly.length})\n`);
        show(testOnly);
    }
    return 0;
}

if (require.main === module) {
    process.exitCode = main(process.argv);
}

module.exports = { main };
