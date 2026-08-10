'use strict';
/**
 * Drives the preview and the linter over a deliberately broken fixture project,
 * end to end.
 *
 *   node test/harness/lint.js
 *
 * Three things have to agree, and only a run through the real classes shows it:
 *
 *   1. the preview marks the bad markup where it occurs,
 *   2. the status bar summarises the configuration's own problems — its own, not
 *      those of the files it includes,
 *   3. the Problems panel gets the same complaints, on the right lines, at the
 *      levels the rules are configured for — including on the `.qdocconf` itself,
 *      which is a different file from the one being edited,
 *   4. an included configuration is reported only while it is the document being
 *      linted, and stops being reported when it closes.
 *
 * Everything here is a fixture, so it runs anywhere, with no Qt checkout.
 */

const path = require('path');

const { installStub, openDocument, fixtures, settingsFor, stubConfiguration } = require('./document');
installStub();
const { PreviewPanel } = require('../../src/preview/panel.js');
const { QDocLinter } = require('../../src/diagnostics.js');
const { ConfResolver } = require('../../src/config/confResolver.js');
const { ownConfigProblems } = require('../../src/extension-helpers.js');

const project = path.join(fixtures, 'broken-project');
const BROKEN_CONF = path.join(project, 'doc', 'broken.qdocconf');
const RULES_CONF = path.join(project, 'doc', 'rules.qdocconf');
const SHARED_CONF = path.join(project, 'doc', 'shared.qdocconf');
const THING = path.join(project, 'src', 'thing.cpp');
const RULES_SOURCE = path.join(project, 'src', 'rules.cpp');

const SEVERITY = ['error', 'warning', 'info', 'hint'];
const repoRoot = path.resolve(__dirname, '..', '..');

/** Collects what the linter publishes instead of handing it to VS Code. */
async function diagnosticsFor(document, conf, overrides) {
    stubConfiguration(overrides);
    const resolver = new ConfResolver({ configsFor: async () => [conf] });
    const linter = new QDocLinter(resolver);
    const published = new Map();
    linter.collection.set = (uri, list) => published.set(path.basename(uri.fsPath || String(uri)), list);
    linter.collection.delete = (uri) => published.delete(path.basename(uri.fsPath || String(uri)));
    await linter.lint(document);
    return published;
}

async function previewSection() {
    console.log('### the preview\n');
    const resolver = new ConfResolver({ configsFor: async () => [BROKEN_CONF] });
    const settings = settingsFor();
    const document = openDocument(THING);
    const { confPath, context } = await resolver.contextFor(document.uri, settings);
    const webview = {
        asWebviewUri: (uri) => ({ toString: () => `res://${uri.fsPath}` }),
        cspSource: 'res:',
    };
    const preview = new PreviewPanel({ extensionPath: repoRoot, subscriptions: [] }, resolver);
    const rendered = preview.renderContent(document, confPath, context, settings, webview);

    const own = ownConfigProblems(context.problems, confPath);
    console.log(`configuration   : ${confPath ? path.basename(confPath) : 'none found'}`);
    console.log(`config problems : ${own.length} of ${context.problems.length} are its own`);
    for (const problem of context.problems) {
        const mine = own.includes(problem);
        console.log(
            `  ${mine ? '-' : 'x'} ${path.basename(problem.file || '?')}: ${problem.message}` +
                `${mine ? '' : '   (included, not shown in the preview)'}`
        );
    }

    const inline = (rendered.body.match(/class="qdoc-bad /g) || []).length;
    const blocks = (rendered.body.match(/qdoc-bad-block/g) || []).length;
    const placeholders = (rendered.body.match(/class="qdoc-placeholder"/g) || []).length;
    console.log(`\nmarkup marked inline        : ${inline}`);
    console.log(`markup marked as a block    : ${blocks}`);
    console.log(`placeholders for missing files: ${placeholders}`);
    for (const match of rendered.body.matchAll(/class="qdoc-bad[^"]*" title="([^"]*)"/g)) {
        console.log(`  marker      : ${match[1]}`);
    }
    for (const match of rendered.body.matchAll(/qdoc-placeholder-note">([^<]*)/g)) {
        console.log(`  placeholder : ${match[1].trim()}`);
    }

    console.log('\nstatus bar');
    console.log(`  mentions the configuration : ${/configuration (issue|problem)/.test(rendered.status)}`);
    console.log(`  mentions markup warnings   : ${/markup warning/.test(rendered.status)}`);
    // `shared.qdocconf` is included, not the configuration in effect, so its planted
    // problem belongs to the Problems panel and not here.
    const namesInclude = rendered.status.includes('sharedtypo');
    console.log(`  names an included file's problem : ${namesInclude}`);
    console.log(`  text: ${rendered.status.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()}`);

    // The lines it names have to be the lines the warnings are on. They were all
    // reported as line 1 until the comment's own offset was added in.
    const lines = [...rendered.status.matchAll(/Line (\d+):/g)].map((m) => Number(m[1]));
    console.log(`  lines named for markup warnings: ${lines.join(', ') || 'none'}`);
    return {
        inline,
        blocks,
        placeholders,
        lines,
        configProblems: own.length,
        namesInclude,
    };
}

async function panelSection() {
    console.log('\n### the Problems panel\n');
    const published = await diagnosticsFor(openDocument(THING), BROKEN_CONF, {});
    for (const [file, list] of published) {
        console.log(`${file} (${list.length})`);
        for (const diagnostic of list) {
            console.log(
                `  ${SEVERITY[diagnostic.severity].padEnd(7)} line ${String(
                    diagnostic.range.start.line + 1
                ).padStart(3)}  [${String(diagnostic.code || '').padEnd(20)}] ${diagnostic.message}`
            );
        }
    }
    return published;
}

async function rulesSection() {
    console.log('\n### rule levels and suppression\n');
    const document = openDocument(RULES_SOURCE);
    const cases = [
        ['defaults', {}],
        [
            'brief-punctuation raised to error, deprecated-command off',
            { 'diagnostics.rules': { 'brief-punctuation': 'error', 'deprecated-command': 'off' } },
        ],
        // rules.qdocconf lists "Missing comma" and "Redundant link to self" as
        // spurious; `hide` is the only setting that honours that silence.
        ['suppressedByConfig = show', { 'diagnostics.suppressedByConfig': 'show' }],
        ['suppressedByConfig = hide', { 'diagnostics.suppressedByConfig': 'hide' }],
        ['diagnostics disabled', { 'diagnostics.enabled': false }],
    ];
    for (const [label, overrides] of cases) {
        const published = await diagnosticsFor(document, RULES_CONF, overrides);
        const all = [...published.values()].flat();
        console.log(`${label}`);
        if (!all.length) console.log('  (nothing reported)');
        for (const diagnostic of all) {
            console.log(
                `  ${SEVERITY[diagnostic.severity].padEnd(7)} [${String(diagnostic.code || '').padEnd(
                    20
                )}] ${diagnostic.message.slice(0, 72)}`
            );
        }
    }
}

/**
 * Both configurations include shared.qdocconf. Editing a page that one of them
 * governs says nothing about it — it is not the configuration in effect, and its
 * problems are not that page's to answer for. Opening the file itself is what
 * reports them, once however many includers there are, and closing it again takes
 * them away.
 */
async function includedConfigSection() {
    console.log('\n### a shared include, reported only while it is open\n');
    stubConfiguration({});
    const resolver = new ConfResolver({
        configsFor: async (uri) => [uri.fsPath.endsWith('rules.cpp') ? RULES_CONF : BROKEN_CONF],
    });
    const linter = new QDocLinter(resolver);
    const published = new Map();
    linter.collection.set = (uri, list) =>
        published.set(path.basename(uri.fsPath || String(uri)), list);
    linter.collection.delete = (uri) =>
        published.delete(path.basename(uri.fsPath || String(uri)));
    const sharedNow = () => published.get('shared.qdocconf') || [];

    await linter.lint(openDocument(THING));
    await linter.lint(openDocument(RULES_SOURCE));
    const whileEditingPages = sharedNow().length;
    console.log(`  while two pages that include it are linted : ${whileEditingPages}`);

    await linter.lint(openDocument(SHARED_CONF));
    const shared = sharedNow();
    console.log(`  while the file itself is open               : ${shared.length}`);
    for (const diagnostic of shared) {
        console.log(
            `    line ${diagnostic.range.start.line + 1} [${diagnostic.code}] ${diagnostic.message}`
        );
    }
    const signatures = shared.map((d) => `${d.range.start.line}|${d.code}|${d.message}`);

    linter.clear(openDocument(SHARED_CONF));
    const afterClosing = sharedNow().length;
    console.log(`  after closing it                           : ${afterClosing}`);

    // The configuration each page is governed by stays reported, closing the shared
    // include or not: that is the writer's own file.
    const immediate = (published.get('broken.qdocconf') || []).length;
    console.log(`  broken.qdocconf, its own problems          : ${immediate}`);

    return {
        whileEditingPages,
        count: shared.length,
        duplicated: signatures.length !== new Set(signatures).size,
        afterClosing,
        immediate,
    };
}

async function main() {
    const preview = await previewSection();
    const published = await panelSection();
    await rulesSection();
    const shared = await includedConfigSection();

    // The fixture is broken on purpose: silence would mean the harness stopped
    // exercising anything.
    const complaints = [...published.values()].flat().length;
    const failures = [];
    if (!preview.configProblems) failures.push('no configuration problems found in broken.qdocconf');
    if (preview.namesInclude) {
        failures.push("the preview named an included configuration's problem");
    }
    if (!preview.inline && !preview.blocks) failures.push('no markup marked in the preview');
    if (!preview.placeholders) failures.push('no placeholders for the missing image and snippet');
    if (!complaints) failures.push('the Problems panel got nothing');
    if (published.size < 2) failures.push('nothing was reported against the .qdocconf itself');
    if (shared.whileEditingPages) {
        failures.push('the shared include was reported against pages that only include it');
    }
    if (!shared.count) failures.push('nothing was reported against the shared include when opened');
    if (shared.duplicated) {
        failures.push("the shared include's diagnostics were published more than once");
    }
    if (shared.afterClosing) failures.push('the shared include stayed reported after closing');
    if (!shared.immediate) {
        failures.push("closing the shared include took the pages' own configuration with it");
    }

    // The status bar and the Problems panel describe the same file; they must agree
    // about where each warning is.
    const panelLines = new Set(
        (published.get(path.basename(THING)) || []).map((d) => d.range.start.line + 1)
    );
    const disagreeing = preview.lines.filter((line) => !panelLines.has(line));
    if (disagreeing.length) {
        failures.push(
            `the status bar names line(s) ${disagreeing.join(', ')}, which the Problems ` +
                `panel does not (it has ${[...panelLines].join(', ')})`
        );
    }

    console.log('');
    for (const failure of failures) console.log(`FAIL ${failure}`);
    console.log(failures.length ? `${failures.length} failure(s)` : 'all checks passed');
    return failures.length;
}

if (require.main === module) {
    main()
        .then((failures) => {
            process.exitCode = failures ? 1 : 0;
        })
        .catch((error) => {
            console.error(`FAILED: ${error.stack.split('\n').slice(0, 6).join('\n')}`);
            process.exitCode = 1;
        });
}
