'use strict';
/**
 * Renders every documentation comment in several Qt modules, and reports crashes
 * and the commonest warnings.
 *
 *   node test/harness/corpus.js            # the pinned slice in test/fixtures/qt
 *   node test/harness/corpus.js ~/src/qt6  # a real checkout, for volume
 *   node test/harness/corpus.js --update   # re-record the baseline
 *
 * The unit tests say the parser handles what it was written for; this says whether
 * it survives Qt. It is also the only honest way to judge a new lint rule: a check
 * that fires two thousand times over corelib is not a check, it is noise. Every
 * rule narrowed so far was narrowed because of a number this produced.
 *
 * Over the fixtures it is a test: the counts are recorded in `baseline.json` and a
 * difference fails. Over a checkout it is a measurement, because the numbers move
 * whenever Qt does — which is why the fixtures exist.
 *
 * Whichever tree it reads, it is read only — nothing is written to it.
 */

const fs = require('fs');
const path = require('path');

const { qtRoot, qtInstallDocs, isFixtureRoot, walk } = require('./document');
const { MODULES } = require('./modules');
const { main: render } = require('../render-cli.js');
const { parseConfig } = require('../../src/config/confParser');

const baselineFile = path.join(__dirname, 'baseline.json');

function main(argv) {
    const update = argv.includes('--update');
    const root = qtRoot(argv.slice(2).find((a) => !a.startsWith('--')));
    const fixtures = isFixtureRoot(root);
    // Qt's global configuration carries the macro set, so the sweep sets it from the
    // tree it is reading rather than trusting the environment.
    process.env.QT_INSTALL_DOCS = qtInstallDocs(root);
    console.log(`Qt tree: ${root}${fixtures ? ' (pinned fixtures)' : ''}\n`);

    const counts = new Map();
    const modules = {};
    let files = 0;
    let crashes = 0;
    const started = Date.now();

    for (const [directory, conf] of MODULES) {
        const confPath = path.join(root, conf);
        if (!fs.existsSync(confPath)) {
            console.log(`${path.basename(conf).padEnd(22)} skipped, no such configuration`);
            continue;
        }
        let seen = 0;
        let failed = 0;
        let documented = 0;
        let warnings = 0;
        for (const file of walk(path.join(root, directory))) {
            seen++;
            files++;
            try {
                const result = render(['', '', file, confPath, '--quiet']);
                if (result.blocks) documented++;
                warnings += result.problems.length;
                for (const problem of result.problems) {
                    const key = problem.replace(/^line \d+: /, '');
                    counts.set(key, (counts.get(key) || 0) + 1);
                }
            } catch (error) {
                failed++;
                crashes++;
                console.log(`  CRASH ${path.relative(root, file)}: ${error.message}`);
            }
        }
        // Two entries share qtcore.qdocconf, so accumulate rather than assign.
        const totals = modules[directory] || { files: 0, documented: 0, warnings: 0 };
        modules[directory] = {
            files: totals.files + seen,
            documented: totals.documented + documented,
            warnings: totals.warnings + warnings,
        };
        console.log(
            `${path.basename(conf).padEnd(22)} files=${String(seen).padStart(5)}` +
                ` documented=${String(documented).padStart(4)} crashes=${failed}` +
                ` warnings=${warnings}`
        );
    }

    // The configurations get their own tally: render-cli counts only doc
    // problems, so without this a new config rule would never move the
    // baseline — and the sweep is the honest false-positive test for any rule.
    // Problems are deduplicated by file, line and message because the module
    // configurations share qtbase's global includes; messages have the tree's
    // own path folded away so the baseline reads the same on any machine.
    const configCounts = new Map();
    const seenConfigProblems = new Set();
    const confs = new Set(
        MODULES.map(([, conf]) => path.join(root, conf)).filter((p) => fs.existsSync(p))
    );
    for (const confPath of confs) {
        const config = parseConfig(confPath, {
            variables: { QT_INSTALL_DOCS: process.env.QT_INSTALL_DOCS },
        });
        for (const problem of config.problems) {
            const key = `${problem.file}:${problem.line}:${problem.message}`;
            if (seenConfigProblems.has(key)) continue;
            seenConfigProblems.add(key);
            const message = problem.message.split(root).join('<root>');
            configCounts.set(message, (configCounts.get(message) || 0) + 1);
        }
    }

    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`\n${files} files in ${seconds}s, ${crashes} crash(es)`);
    console.log(`${counts.size} distinct warnings; the 20 commonest:\n`);
    for (const [message, count] of sortedCounts(counts).slice(0, 20)) {
        console.log(`  ${String(count).padStart(5)}  ${message}`);
    }
    console.log(`\n${confs.size} configurations, ${seenConfigProblems.size} problem(s):\n`);
    for (const [message, count] of sortedCounts(configCounts)) {
        console.log(`  ${String(count).padStart(5)}  ${message}`);
    }
    if (crashes) console.log('\nA crash is always a bug in the extension, never in Qt.');

    const measured = {
        modules,
        warnings: Object.fromEntries(sortedCounts(counts)),
        configWarnings: Object.fromEntries(sortedCounts(configCounts)),
    };

    if (update) {
        if (!fixtures) {
            console.log('\nRefusing to record a baseline from a live checkout: its numbers move');
            console.log('with Qt. Re-run without a checkout argument.');
            return 1;
        }
        fs.writeFileSync(baselineFile, JSON.stringify(measured, null, 2) + '\n');
        console.log(`\nBaseline recorded in ${path.relative(process.cwd(), baselineFile)}.`);
        return crashes ? 1 : 0;
    }

    if (!fixtures) {
        console.log('\nA checkout is a measurement, not a test: compare a before and an after');
        console.log('from the same checkout. Run without an argument for the pinned sweep.');
        return crashes ? 1 : 0;
    }

    const differences = compare(measured);
    if (!differences.length) {
        console.log('\nMatches the recorded baseline.');
        return crashes ? 1 : 0;
    }
    console.log(`\n${differences.length} difference(s) from the baseline:\n`);
    for (const line of differences) console.log(`  ${line}`);
    console.log('\nA parser change explains these, or it does not. If it does, re-record with');
    console.log('  node test/harness/corpus.js --update');
    return 1;
}

function sortedCounts(counts) {
    return [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

/** Per-module totals and per-message counts, against `baseline.json`. */
function compare(measured) {
    let baseline;
    try {
        baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    } catch {
        return ['no baseline recorded yet; run with --update'];
    }
    const differences = [];

    for (const directory of new Set([
        ...Object.keys(baseline.modules || {}),
        ...Object.keys(measured.modules),
    ])) {
        const was = (baseline.modules || {})[directory];
        const now = measured.modules[directory];
        if (!was) {
            differences.push(`${directory}: not in the baseline`);
            continue;
        }
        if (!now) {
            differences.push(`${directory}: swept in the baseline, missing now`);
            continue;
        }
        for (const key of ['files', 'documented', 'warnings']) {
            if (was[key] !== now[key]) {
                differences.push(`${directory}: ${key} ${was[key]} -> ${now[key]}`);
            }
        }
    }

    for (const section of ['warnings', 'configWarnings']) {
        for (const message of new Set([
            ...Object.keys(baseline[section] || {}),
            ...Object.keys(measured[section]),
        ])) {
            const was = (baseline[section] || {})[message] || 0;
            const now = measured[section][message] || 0;
            if (was !== now) differences.push(`"${message}": ${was} -> ${now}`);
        }
    }

    return differences;
}

if (require.main === module) process.exitCode = main(process.argv) ? 1 : 0;
module.exports = { main, MODULES };
