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

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    installStub,
    openDocument,
    dirtyDocument,
    fixtures,
    settingsFor,
    stubConfiguration,
} = require('./document');
const stub = installStub();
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
        // rules.cpp documents an `\internal` class whose brief also lacks a full
        // stop. By default only its markup is reported; turning the setting off
        // brings the generate-time checks back for it.
        ['skipInternal off', { 'diagnostics.skipInternal': false }],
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

/**
 * What `QDocPreview: Lint All QDoc Comments in Folder` produces has to survive the
 * documents it read. It opens each file with `openTextDocument()` and never shows
 * it, and VS Code disposes such a document and fires `onDidCloseTextDocument` for
 * it — so the close listener used to delete every result the scan had just
 * published, leaving the Problems panel empty behind the notification's tally.
 */
async function folderScanSection() {
    console.log('\n### a folder lint outlives the documents it read\n');
    stubConfiguration({});
    const resolver = new ConfResolver({ configsFor: async () => [BROKEN_CONF] });
    const linter = new QDocLinter(resolver);
    const published = collecting(linter);
    linter.collection.get = (uri) => published.get(path.basename(uri.fsPath || String(uri)));
    const page = () => (published.get(path.basename(THING)) || []).length;
    const conf = () => (published.get('broken.qdocconf') || []).length;

    const document = openDocument(THING);
    const counted = await linter.lintForScan(document);
    console.log(`  reported by the scan                    : ${counted}`);

    // What VS Code does to a document it opened for us and nobody is holding.
    linter.clear(document);
    const afterDisposal = page();
    console.log(`  still reported once it is disposed      : ${afterDisposal}`);
    const confAfterDisposal = conf();
    console.log(`  its configuration, still reported       : ${confAfterDisposal}`);

    // Deleting the file is the way out, and the only one.
    linter.forget(document.uri);
    const afterForgetting = page();
    console.log(`  after the file is deleted               : ${afterForgetting}`);

    // A document the user opened is still forgotten when it closes, as before.
    await linter.lint(openDocument(THING));
    const reopened = page();
    linter.clear(openDocument(THING));
    const afterClosing = page();
    console.log(`  an ordinary document, open then closed  : ${reopened} then ${afterClosing}`);

    return { counted, afterDisposal, confAfterDisposal, afterForgetting, reopened, afterClosing };
}

const COMMENT_OUT = ['imagedirs += no-such-dir', '#imagedirs += no-such-dir'];

/** Collects what the linter publishes, keyed by basename. */
function collecting(linter) {
    const published = new Map();
    linter.collection.set = (uri, list) =>
        published.set(path.basename(uri.fsPath || String(uri)), list);
    linter.collection.delete = (uri) =>
        published.delete(path.basename(uri.fsPath || String(uri)));
    return published;
}

/**
 * Fixing a problem in a configuration has to take it out of the Problems panel,
 * including while a page that configuration governs is open. The page published its
 * own copy of those problems when it was last linted, from the file on disk; the
 * configuration's own lint reads the editor's buffer. Merged, the page's older copy
 * put back the line the user had just commented out.
 */
async function configEditSection() {
    console.log('\n### commenting out a problem line\n');
    stubConfiguration({});
    const resolver = new ConfResolver({ configsFor: async () => [RULES_CONF] });
    const linter = new QDocLinter(resolver);
    const published = collecting(linter);
    const missingPath = () =>
        (published.get('rules.qdocconf') || []).filter((d) => /no-such-dir/.test(d.message)).length;

    // The page has to be among the open documents, or nothing can refresh its copy.
    const page = openDocument(RULES_SOURCE);
    stub.workspace.textDocuments = [page];
    await linter.lint(page);
    const withPageOpen = missingPath();
    console.log(`  reported while the page is linted        : ${withPageOpen}`);

    const commented = fs.readFileSync(RULES_CONF, 'utf8').replace(...COMMENT_OUT);
    await linter.lint(dirtyDocument(RULES_CONF, commented));
    const afterCommenting = missingPath();
    console.log(`  after commenting the line out           : ${afterCommenting}`);

    // Nothing else about the configuration was lost along the way.
    const others = (published.get('rules.qdocconf') || []).length;
    console.log(`  its other problems, still reported      : ${others}`);

    // Closing the file without saving hands the question back to the disk, which
    // still has the line: reporting it again is right, and is not the bug above.
    linter.clear(dirtyDocument(RULES_CONF, commented));
    const afterClosingUnsaved = missingPath();
    console.log(`  after closing it unsaved                : ${afterClosingUnsaved}`);

    stub.workspace.textDocuments = [];
    return { withPageOpen, afterCommenting, others, afterClosingUnsaved };
}

/**
 * The same edit, saved. Now the page's own copy has to be refreshed rather than
 * merely outvoted, or closing the configuration brings the fixed problem back.
 */
async function savedConfigEditSection() {
    console.log('\n### saving the fix, then closing the configuration\n');
    stubConfiguration({});
    // A writable copy, so the fixture the other sections measure stays untouched.
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'qdocpreview-edit-'));
    fs.cpSync(project, path.join(temporary, 'broken-project'), { recursive: true });
    const conf = path.join(temporary, 'broken-project', 'doc', 'rules.qdocconf');
    const source = path.join(temporary, 'broken-project', 'src', 'rules.cpp');

    const resolver = new ConfResolver({ configsFor: async () => [conf] });
    const linter = new QDocLinter(resolver);
    const published = collecting(linter);
    const missingPath = () =>
        (published.get('rules.qdocconf') || []).filter((d) => /no-such-dir/.test(d.message)).length;

    const page = openDocument(source);
    stub.workspace.textDocuments = [page];
    await linter.lint(page);
    const before = missingPath();
    console.log(`  reported while the page is linted       : ${before}`);

    fs.writeFileSync(conf, fs.readFileSync(conf, 'utf8').replace(...COMMENT_OUT));
    // An explicit mtime rather than a wait: the parse cache keys on mtimeMs, and two
    // writes inside the same millisecond would look unchanged to it.
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(conf, later, later);

    await linter.lint(openDocument(conf));
    const afterSaving = missingPath();
    console.log(`  after saving and linting it             : ${afterSaving}`);

    linter.clear(openDocument(conf));
    const afterClosing = missingPath();
    console.log(`  after closing it                        : ${afterClosing}`);

    stub.workspace.textDocuments = [];
    fs.rmSync(temporary, { recursive: true, force: true });
    return { before, afterSaving, afterClosing };
}

async function main() {
    const preview = await previewSection();
    const published = await panelSection();
    await rulesSection();
    const shared = await includedConfigSection();
    const edited = await configEditSection();
    const saved = await savedConfigEditSection();
    const scan = await folderScanSection();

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
    if (!edited.withPageOpen) failures.push('the missing imagedirs entry was never reported');
    if (edited.afterCommenting) {
        failures.push('commenting the line out left the problem in the Problems panel');
    }
    if (!edited.others) {
        failures.push("editing one line dropped the configuration's other problems");
    }
    if (!edited.afterClosingUnsaved) {
        failures.push('an unsaved fix outlived the buffer it was made in');
    }
    if (!saved.before) failures.push('the missing imagedirs entry was never reported (saved case)');
    if (saved.afterSaving) failures.push('saving the fix left the problem in the Problems panel');
    if (saved.afterClosing) {
        failures.push('closing the saved configuration brought the fixed problem back');
    }
    if (!scan.counted) failures.push('the folder lint reported nothing to count');
    if (scan.afterDisposal !== scan.counted) {
        failures.push(
            `the folder lint's ${scan.counted} problem(s) became ${scan.afterDisposal} once the ` +
                'document was disposed'
        );
    }
    if (!scan.confAfterDisposal) {
        failures.push("disposing a scanned page took its configuration's problems with it");
    }
    if (scan.afterForgetting) failures.push('a deleted file kept its problems');
    if (!scan.reopened) failures.push('an ordinary lint reported nothing');
    if (scan.afterClosing) failures.push('closing an ordinary document no longer clears it');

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
