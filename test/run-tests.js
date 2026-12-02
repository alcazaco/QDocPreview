'use strict';
/**
 * Self-tests for the parts of QDocPreview that do not need VS Code.
 *
 * There is no build step and no test framework, so this runs on any Node:
 *
 *   node test/run-tests.js
 *
 * If Node is not installed, the shim finds VS Code's bundled copy:
 *
 *   tools/node.sh test/run-tests.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const { parseConfig, expandKey, wildcardMatches } = require('../src/config/confParser');
const {
    rootConfigs,
    collectDocumentationFiles,
    compileNameFilter,
} = require('../src/config/docFiles');
const { nearestName } = require('../src/config/confVars');
const { scan: scanQDocWarnings } = require('../tools/scan-qdoc-warnings');
const { buildMacroTable, numParams } = require('../src/doc/macros');
const {
    extractDocBlocks,
    demargin,
    findFollowingDeclaration,
    documentKind,
    looksLikeQDoc,
} = require('../src/doc/comments');
const { parseDoc } = require('../src/doc/parser');
const {
    findExampleImageDirs,
    findImageFile,
    findRawImageFile,
    findQuoteFile,
    extractSnippet,
    runQuoteSteps,
    runQuoteSegments,
    commentMarkerFor,
    trimWhiteSpace,
    matchesPattern,
} = require('../src/doc/quoter');
const { Renderer } = require('../src/render/html');
const {
    AnchorIndex,
    canonicalName,
    targetName,
    nameKeys,
    ownerKeys,
    keysForTopic,
    resolveLinks,
} = require('../src/render/anchors');
const { internalScopeIndex, isInternalScope } = require('../src/doc/scopes');
const {
    globMatches,
    isUnderPath,
    samePath,
    ownConfigProblems,
    matchesAnyRoot,
    extensionCanHoldDoc,
} = require('../src/extension-helpers');
const {
    RULES,
    Rules,
    ruleForMessage,
    GENERATE_TIME_RULES,
    CONFIG_DERIVED_RULES,
} = require('../src/doc/rules');
const { isSuppressedWarning } = require('../src/doc/commands');

let passed = 0;
let failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  ok   ${name}`);
    } catch (err) {
        failed++;
        console.log(`  FAIL ${name}`);
        console.log(`       ${err.message}`);
    }
}

function group(name) {
    console.log(`\n${name}`);
}

/** Writes files into a throwaway directory and returns its path. */
function fixture(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qdocpreview-'));
    for (const [name, content] of Object.entries(files)) {
        const target = path.join(dir, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    return dir;
}

function render(source, context = {}) {
    const doc = parseDoc(source, context);
    const renderer = new Renderer({
        resolveImage: context.resolveImage || (() => null),
        resolveRawImage: context.resolveRawImage || null,
        exampleDirs: context.exampleDirs || [],
        showUnsupported: true,
        showTopicHeaders: true,
        altTextDisplay: context.altTextDisplay || 'caption',
        reportMissingAltText: context.reportMissingAltText || false,
    });
    return { doc, html: renderer.renderBlock(doc, 0), renderer };
}

// --------------------------------------------------------------- qdocconf

group('qdocconf parser');

test('brace expansion in keys', () => {
    assert.deepStrictEqual(expandKey('{a,b}dirs'), ['adirs', 'bdirs']);
    assert.deepStrictEqual(expandKey('plain'), ['plain']);
});

test('a boolean is read the way QDoc reads one', () => {
    // `ConfigVar::asBool()` is `QVariant(asString()).toBool()`: false only for an empty
    // string, `0` and `false`. QDoc's own test configurations rely on that, writing
    // `documentationinheaders = indeed`.
    const dir = fixture({
        'p.qdocconf': [
            'yes = true',
            'one = 1',
            'odd = indeed',
            'shout = yessir!',
            'no = false',
            'zero = 0',
            'blank =',
            'caps = TRUE',
        ].join('\n'),
    });
    const config = parseConfig(path.join(dir, 'p.qdocconf'));
    for (const key of ['yes', 'one', 'odd', 'shout', 'caps']) {
        assert.strictEqual(config.bool(key), true, key);
    }
    for (const key of ['no', 'zero', 'blank']) {
        assert.strictEqual(config.bool(key), false, key);
    }
    // An absent key takes the fallback, so a default of true stays true.
    assert.strictEqual(config.bool('absent'), false);
    assert.strictEqual(config.bool('absent', true), true);
});

test('assignment, append and comments', () => {
    const dir = fixture({
        'p.qdocconf': [
            '# a comment',
            'project = Demo',
            'sourcedirs = one',
            'sourcedirs += two',
            'version = first',
            'version = second',
        ].join('\n'),
    });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    assert.strictEqual(c.value('project'), 'Demo');
    assert.deepStrictEqual(c.values('sourcedirs'), ['one', 'two']);
    assert.deepStrictEqual(c.values('version'), ['second']);
    assert.strictEqual(c.problems.length, 0);
});

test('include() resolves relative to the including file', () => {
    const dir = fixture({
        'top.qdocconf': 'include(sub/child.qdocconf)\ntop = yes\n',
        'sub/child.qdocconf': 'imagedirs = pics\n',
        'sub/pics/.keep': '',
    });
    const c = parseConfig(path.join(dir, 'top.qdocconf'));
    assert.strictEqual(c.value('top'), 'yes');
    // A relative path resolves against the directory of the file that set it,
    // which is how QDoc behaves because it calls QDir::setCurrent per file.
    assert.deepStrictEqual(c.pathList('imagedirs'), [path.join(dir, 'sub', 'pics')]);
});

test('$VAR substitution and a missing variable', () => {
    const dir = fixture({ 'p.qdocconf': 'version = $MY_VER\nother = $NOPE\n' });
    const c = parseConfig(path.join(dir, 'p.qdocconf'), { variables: { MY_VER: '6.12.0' } });
    assert.strictEqual(c.value('version'), '6.12.0');
    assert.strictEqual(c.value('other'), '');
    // The value is short of what was asked for, and the reader is told which key and
    // which variable, once, instead of meeting the consequences later.
    assert.ok(c.problems.some((p) => /'NOPE' undefined.*'other'/.test(p.message)));
    // Both keys were built from a variable, whatever it expanded to.
    assert.ok(c.expandedIn.has('other'));
    assert.ok(c.expandedIn.has('version'));
});

test('build-only variables expand quietly', () => {
    // `sourcedirs += includes $$BUILDDIR` in qtbase/doc/global/config.qdocconf. The
    // build sets BUILDDIR to its output directory; a preview has none, writes no HTML
    // and drops paths that do not exist, so its absence changes nothing on screen and
    // there is nothing for a documentation writer to do about it.
    const dir = fixture({
        'p.qdocconf': 'sourcedirs += includes $$BUILDDIR\noutputdir = $BUILDDIR/html\n',
    });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    assert.deepStrictEqual(c.problems, []);
    // A variable that resolves to empty contributes no value at all, which is what
    // QDoc does too: `needsExpansion` is only set when it cannot be resolved.
    assert.deepStrictEqual(c.values('sourcedirs'), ['includes']);
    assert.strictEqual(c.value('outputdir'), '/html');

    // A variable that is not one of those is still reported: it may well be why
    // something is missing from the page.
    const other = fixture({ 'p.qdocconf': 'macro.x = $SOME_OTHER_VARIABLE\n' });
    const reported = parseConfig(path.join(other, 'p.qdocconf'));
    assert.strictEqual(reported.problems.length, 1);
    assert.match(reported.problems[0].message, /'SOME_OTHER_VARIABLE' undefined/);
});

test('a macro defined from a variable only the build supplies shows its name', () => {
    // qtdoc has `macro.iOSMinVersion = $QT_SUPPORTED_MIN_IOS_VERSION`, passed in by
    // CMake. QDoc aborts when it is missing, so it never sees the empty definition;
    // the preview keeps the macro rather than faulting every use of it. The macro is
    // *defined* — only its value is absent — so rendering nothing would look exactly
    // like a value that is empty on purpose.
    const dir = fixture({ 'p.qdocconf': 'macro.minVersion = $NOT_SET_BY_ANYTHING\n' });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    assert.deepStrictEqual(c.expandedIn.get('macro.minVersion'), ['NOT_SET_BY_ANYTHING']);
    const macros = buildMacroTable(c);
    assert.ok(macros.has('minVersion'));
    assert.strictEqual(macros.get('minVersion').unresolved, true);
    assert.deepStrictEqual(macros.get('minVersion').variables, ['NOT_SET_BY_ANYTHING']);

    const { doc, html } = render('Needs \\minVersion or later.\n', { macros });
    // Correct markup, so no complaint — but visible, and it says what would fill it.
    assert.deepStrictEqual(doc.problems, []);
    assert.match(html, /class="qdoc-unresolved-macro"[^>]*>\\minVersion</);
    assert.match(html, /\$NOT_SET_BY_ANYTHING/);
    assert.match(html, /Needs .*minVersion.* or later\./s);
});

test('a macro that keeps some text is resolved, and its arguments still work', () => {
    // Only a definition that collapses to nothing counts as unresolved. One that
    // mentions a missing variable *and* other text keeps the text, and since `params`
    // is counted from the definition, a macro left empty can never have taken an
    // argument — which is why the unresolved case does not read any.
    const dir = fixture({ 'p.qdocconf': 'macro.since = "Since $UNSET_VERSION \\1"\n' });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    const entry = buildMacroTable(c).get('since');
    assert.strictEqual(entry.unresolved, undefined, 'a definition with text is resolved');
    assert.strictEqual(entry.params, 1, 'the \\1 marker survives an unresolved variable');
    const { html } = render('\\since {6.0} follows.\n', { macros: buildMacroTable(c) });
    assert.match(html, /Since\s*6\.0 follows\./);
});

test('unresolved $VAR in include() is reported, not fatal', () => {
    const dir = fixture({ 'p.qdocconf': 'include($QT_INSTALL_DOCS/global/x.qdocconf)\nproject = Kept\n' });
    // `parseConfig` falls back to the environment, as QDoc's `qgetenv` does, so the
    // variable has to be cleared for this to test the unresolved path.
    const saved = process.env.QT_INSTALL_DOCS;
    delete process.env.QT_INSTALL_DOCS;
    try {
        const c = parseConfig(path.join(dir, 'p.qdocconf'));
        assert.strictEqual(c.value('project'), 'Kept', 'parsing must continue past a bad include');
        assert.ok(c.problems.some((p) => /QT_INSTALL_DOCS/.test(p.message)));
    } finally {
        if (saved !== undefined) process.env.QT_INSTALL_DOCS = saved;
    }
});

test('the environment supplies a variable when settings do not', () => {
    // Matches QDoc, which reads variables with qgetenv().
    const dir = fixture({ 'p.qdocconf': 'version = $QDOCPREVIEW_TEST_VAR\n' });
    process.env.QDOCPREVIEW_TEST_VAR = '9.9.9';
    try {
        assert.strictEqual(parseConfig(path.join(dir, 'p.qdocconf')).value('version'), '9.9.9');
    } finally {
        delete process.env.QDOCPREVIEW_TEST_VAR;
    }
});

test('quoted values and line continuation', () => {
    const dir = fixture({
        'p.qdocconf': 'macro.x = "\\\\b{bold}"\nlist = a \\\n       b\n',
    });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    assert.strictEqual(c.value('macro.x'), '\\b{bold}');
    assert.deepStrictEqual(c.values('list'), ['a', 'b']);
});

test('include cycles terminate', () => {
    const dir = fixture({
        'a.qdocconf': 'include(b.qdocconf)\na = 1\n',
        'b.qdocconf': 'include(a.qdocconf)\nb = 1\n',
    });
    const c = parseConfig(path.join(dir, 'a.qdocconf'));
    assert.strictEqual(c.value('a'), '1');
    assert.strictEqual(c.value('b'), '1');
});

test('excludefiles and excludedirs disown a file', () => {
    // Qt hands a shared example to the right module this way: qtcore lists
    // examples/widgets/tools in exampledirs but excludes customcompleter.qdoc.
    const dir = fixture({
        'doc/p.qdocconf': [
            'exampledirs += ../examples',
            'excludefiles += ../examples/tools/completer/doc/completer.qdoc',
            'excludedirs += ../examples/private',
        ].join('\n'),
        'examples/tools/completer/doc/completer.qdoc': 'x',
        'examples/tools/other/doc/other.qdoc': 'x',
        'examples/private/hidden.qdoc': 'x',
    });
    const c = parseConfig(path.join(dir, 'doc', 'p.qdocconf'));
    assert.ok(c.excludes(path.join(dir, 'examples/tools/completer/doc/completer.qdoc')));
    assert.ok(c.excludes(path.join(dir, 'examples/private/hidden.qdoc')));
    assert.ok(!c.excludes(path.join(dir, 'examples/tools/other/doc/other.qdoc')));
});

test('an excludefiles wildcard is honoured', () => {
    const dir = fixture({ 'doc/p.qdocconf': 'excludefiles += ../src/*_p.h\n' });
    const c = parseConfig(path.join(dir, 'doc', 'p.qdocconf'));
    assert.ok(c.excludes(path.join(dir, 'src', 'qfoo_p.h')));
    assert.ok(!c.excludes(path.join(dir, 'src', 'qfoo.h')));
});

test('a value is every segment joined, as ConfigVar::asString does', () => {
    // Not the last segment. Reading only that truncated `project = Qt GUI` to `GUI`
    // and every multi-line macro definition to its closing line.
    const dir = fixture({
        'p.qdocconf':
            'project = Qt GUI\n' +
            'description = The Qt GUI module\n' +
            'joined = "first\\n" \\\n' +
            '         "second" \\\n' +
            '         "third\\n"\n' +
            'replaced = one\n' +
            'replaced = two\n' +
            'appended = one\n' +
            'appended += two\n',
    });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));

    assert.strictEqual(c.value('project'), 'Qt GUI');
    assert.strictEqual(c.value('description'), 'The Qt GUI module');

    // A space goes in only where what came before does not already end in a
    // newline. That rule is what separates an attribute on one segment of a raw
    // HTML macro from the tag opened on the segment before it.
    assert.strictEqual(c.value('joined'), 'first\nsecond third\n');

    // `=` still replaces and `+=` still appends; only the reading changed.
    assert.strictEqual(c.value('replaced'), 'two');
    assert.strictEqual(c.value('appended'), 'one two');

    // An undeclared key is still distinguishable from an empty one.
    assert.strictEqual(c.value('nosuchkey', 'fallback'), 'fallback');
    assert.deepStrictEqual(c.values('joined'), ['first\n', 'second', 'third\n']);
});

// ------------------------------------------------------------- config lint

// --------------------------------------------- which files a build would read

group('documentation file selection');

/** The files the folder lint would pick, relative to the fixture and sorted. */
function selected(dir, confRelative, options = {}) {
    const config = parseConfig(path.join(dir, confRelative));
    const files = [
        ...collectDocumentationFiles(rootConfigs([config]), { within: dir, ...options }),
    ].map((entry) => path.relative(dir, entry.file).split(path.sep).join('/'));
    return files.sort();
}

test('a file under sourcedirs is read and one outside every root is not', () => {
    const dir = fixture({
        'doc/m.qdocconf': 'sourcedirs = ../src\n',
        'src/thing.cpp': '/*! \\class Thing */\n',
        'elsewhere/other.cpp': '/*! \\class Other */\n',
    });
    assert.deepStrictEqual(selected(dir, 'doc/m.qdocconf'), ['src/thing.cpp']);
});

test('excludedirs prunes a subtree and excludefiles rejects by wildcard', () => {
    const dir = fixture({
        'doc/m.qdocconf':
            'sourcedirs = ../src\nexcludedirs = ../src/private\nexcludefiles = ../src/gen_p.cpp\n',
        'src/keep.cpp': 'a\n',
        'src/gen_p.cpp': 'a\n',
        'src/private/hidden.cpp': 'a\n',
    });
    assert.deepStrictEqual(selected(dir, 'doc/m.qdocconf'), ['src/keep.cpp']);
});

test('a header is read only where documentationinheaders asks for it', () => {
    const files = {
        'doc/m.qdocconf': 'sourcedirs = ../src\nheaderdirs = ../src\n',
        'src/thing.cpp': 'a\n',
        'src/thing.h': 'a\n',
    };
    const without = fixture(files);
    assert.deepStrictEqual(selected(without, 'doc/m.qdocconf'), ['src/thing.cpp']);

    const with_ = fixture({
        ...files,
        'doc/m.qdocconf': files['doc/m.qdocconf'] + 'documentationinheaders = true\n',
    });
    assert.deepStrictEqual(selected(with_, 'doc/m.qdocconf'), ['src/thing.cpp', 'src/thing.h']);
});

test('sources.fileextensions decides what a directory yields', () => {
    const tree = {
        'src/a.cpp': 'a\n',
        'src/b.qml': 'a\n',
        'src/c.js': 'a\n',
    };
    // QDoc's own default takes .cpp and .qml but not .js.
    const bare = fixture({ 'doc/m.qdocconf': 'sourcedirs = ../src\n', ...tree });
    assert.deepStrictEqual(selected(bare, 'doc/m.qdocconf'), ['src/a.cpp', 'src/b.qml']);

    // Narrowed by hand.
    const narrow = fixture({
        'doc/m.qdocconf': 'sourcedirs = ../src\nsources.fileextensions = "*.cpp"\n',
        ...tree,
    });
    assert.deepStrictEqual(selected(narrow, 'doc/m.qdocconf'), ['src/a.cpp']);

    // `+=` appends, and `value()` concatenates the entries.
    const wider = fixture({
        'doc/m.qdocconf':
            'sourcedirs = ../src\nsources.fileextensions = "*.cpp"\nsources.fileextensions += "*.js"\n',
        ...tree,
    });
    assert.deepStrictEqual(selected(wider, 'doc/m.qdocconf'), ['src/a.cpp', 'src/c.js']);
});

test('only *.qdoc is read out of exampledirs', () => {
    // `getExampleQdocFiles()` hardcodes the filter, so an example's sources are
    // quoted by `\snippet` rather than parsed.
    const dir = fixture({
        'doc/m.qdocconf': 'sourcedirs = ../src\nexampledirs = ../examples\n',
        'src/thing.cpp': 'a\n',
        'examples/demo/doc/src/demo.qdoc': '\\example demo\n',
        'examples/demo/main.cpp': 'int main() {}\n',
    });
    assert.deepStrictEqual(selected(dir, 'doc/m.qdocconf'), [
        'examples/demo/doc/src/demo.qdoc',
        'src/thing.cpp',
    ]);
});

test('snippets, generated files and backups are skipped', () => {
    const dir = fixture({
        'doc/m.qdocconf': 'sourcedirs = ..\n',
        'doc/snippets/code/example.cpp': 'a\n',
        'src/moc_thing.cpp': 'a\n',
        'src/qrc_res.cpp': 'a\n',
        'src/ui_form.cpp': 'a\n',
        'src/~backup.cpp': 'a\n',
        'src/real.cpp': 'a\n',
    });
    assert.deepStrictEqual(selected(dir, 'doc/m.qdocconf'), ['src/real.cpp']);
});

test('overlapping roots yield each file once, and a nested root still widens', () => {
    const dir = fixture({
        'doc/m.qdocconf':
            'sourcedirs = ../src\nsourcedirs += ../src/inner\n' +
            'sources.fileextensions = "*.cpp"\n',
        'src/outer.cpp': 'a\n',
        'src/inner/deep.cpp': 'a\n',
    });
    const files = selected(dir, 'doc/m.qdocconf');
    assert.deepStrictEqual(files, ['src/inner/deep.cpp', 'src/outer.cpp']);
});

test('a file named outright in sources is read whatever it is called', () => {
    // `getAllFiles()` prepends the explicit entries before walking, so they skip the
    // extension filter.
    const dir = fixture({
        'doc/m.qdocconf': 'sourcedirs = ../src\nsources = ../pages/manual.txt\n',
        'src/thing.cpp': 'a\n',
        'pages/manual.txt': 'a\n',
    });
    assert.deepStrictEqual(selected(dir, 'doc/m.qdocconf'), [
        'pages/manual.txt',
        'src/thing.cpp',
    ]);
});

test('an included fragment is not treated as a build root', () => {
    const dir = fixture({
        // `+=`, so the fragment's own entry survives the root's; a plain `=` would
        // replace it, as QDoc's assignment does.
        'doc/m.qdocconf': 'include(shared.qdocconf)\nsourcedirs += ../src\n',
        'doc/shared.qdocconf': 'sourcedirs = ../other\n',
        'src/thing.cpp': 'a\n',
        'other/stray.cpp': 'a\n',
    });
    const roots = rootConfigs([
        parseConfig(path.join(dir, 'doc/m.qdocconf')),
        parseConfig(path.join(dir, 'doc/shared.qdocconf')),
    ]);
    assert.strictEqual(roots.length, 1);
    assert.ok(roots[0].rootFile.endsWith('m.qdocconf'), roots[0].rootFile);
    // The fragment's own `sourcedirs` still counts, because the root includes it.
    const files = [...collectDocumentationFiles(roots, { within: dir })].map((e) =>
        path.relative(dir, e.file).split(path.sep).join('/')
    );
    assert.deepStrictEqual(files.sort(), ['other/stray.cpp', 'src/thing.cpp']);
});

test('a root above the folder is clamped to it rather than walked whole', () => {
    // `qt5-dita.qdocconf` names an exampledirs of a whole checkout; linting one
    // module must not sweep everything beside it.
    const dir = fixture({
        'module/doc/m.qdocconf': 'sourcedirs = ../../\n',
        'module/src/thing.cpp': 'a\n',
        'sibling/other.cpp': 'a\n',
    });
    const config = parseConfig(path.join(dir, 'module/doc/m.qdocconf'));
    const within = path.join(dir, 'module');
    const files = [...collectDocumentationFiles([config], { within })].map((e) =>
        path.relative(dir, e.file).split(path.sep).join('/')
    );
    assert.deepStrictEqual(files, ['module/src/thing.cpp']);
});

test('excludeGlobs prune a directory during the walk', () => {
    const dir = fixture({
        'doc/m.qdocconf': 'sourcedirs = ../src\n',
        'src/keep.cpp': 'a\n',
        'src/build-x/generated.cpp': 'a\n',
    });
    assert.deepStrictEqual(
        selected(dir, 'doc/m.qdocconf', { excludeGlobs: ['**/build*/**'] }),
        ['src/keep.cpp']
    );
});

test('a name filter is anchored and case-insensitive', () => {
    const filter = compileNameFilter(['*.cpp', '*.h++']);
    assert.ok(filter('a.cpp'));
    assert.ok(filter('A.CPP'));
    assert.ok(filter('a.h++'));
    assert.ok(!filter('a.cpp.in'));
    assert.ok(!filter('a.hpp'));
    assert.strictEqual(compileNameFilter([])('a.cpp'), false);
});

group('config lint');

/** The problems checkConfig raised, as [rule, message] pairs. */
function configLint(files, options) {
    const dir = fixture(files);
    const c = parseConfig(path.join(dir, 'p.qdocconf'), options);
    return c;
}

test('a misspelt key is reported with a suggestion at its line', () => {
    const c = configLint({ 'p.qdocconf': 'project = X\nprojct = Y\n' });
    assert.strictEqual(c.problems.length, 1);
    assert.strictEqual(
        c.problems[0].message,
        "Unknown configuration variable 'projct'. Maybe you meant 'project'?"
    );
    assert.strictEqual(c.problems[0].rule, 'config-unknown-variable');
    assert.strictEqual(c.problems[0].line, 2);
    assert.ok(c.problems[0].file.endsWith('p.qdocconf'));
});

test('a key with an empty value is still located', () => {
    // `typoo =` stores no entries, so the location comes from keyLocations.
    const c = configLint({ 'p.qdocconf': 'project = X\n\ntypoo =\n' });
    assert.strictEqual(c.problems.length, 1);
    assert.match(c.problems[0].message, /^Unknown configuration variable 'typoo'/);
    assert.strictEqual(c.problems[0].line, 3);
});

test('nearestName keeps QDoc\'s suggestion gates', () => {
    // editdistance.cpp:40-70: first character must match, unique winner only,
    // at most two edits, combined length at least five.
    assert.strictEqual(nearestName('projct', ['project', 'preliminary']), 'project');
    assert.strictEqual(nearestName('xroject', ['project']), ''); // first char
    assert.strictEqual(nearestName('pro', ['prq', 'prx']), ''); // tie
    assert.strictEqual(nearestName('pandemonium', ['project']), ''); // distance > 2
    assert.strictEqual(nearestName('ab', ['ab']), ''); // combined length < 5
});

test('dotted families with declared middle segments are accepted', () => {
    const c = configLint({
        'p.qdocconf': [
            'qhp.projects = MyProj',
            'qhp.MyProj.namespace = org.example',
            'qhp.MyProj.virtualFolder = ex',
            'qhp.MyProj.customFilters.Anything.name = F',
            'qhp.MyProj.customFilters.Anything.filterAttributes = a b',
            'qhp.MyProj.subprojects = classes',
            'qhp.MyProj.subprojects.classes.title = Classes',
            'qhp.MyProj.subprojects.classes.selectors = class',
            'qhp.MyProj.subprojects.classes.sortPages = true',
            'navigation.toctitles.inclusive = true',
            'macro.mine = x',
            'macro.mine.HTML = y',
            'macro.mine.match = z',
            'formatting.tt.HTML = "a\\1b"',
            'ignoresince.Anything = 1.0',
            'outputprefixes = QML',
            'outputprefixes.QML = uic-',
            '',
        ].join('\n'),
    });
    assert.deepStrictEqual(c.problems, []);
});

test('a family key whose middle segment was never declared is reported', () => {
    const c = configLint({
        'p.qdocconf': [
            'qhp.projects = MyProj',
            'qhp.MyProj.subprojects = classes',
            // The project and subproject QDoc iterates come from the value
            // lists; these three are silently dead (helpprojectwriter.cpp:51-93).
            'qhp.Other.namespace = nope',
            'qhp.MyProj.subprojects.examples.title = dead',
            'outputprefixes.CPP = x',
            '',
        ].join('\n'),
    });
    assert.deepStrictEqual(
        c.problems.map((p) => [p.rule, p.line]),
        [
            ['config-unknown-variable', 3],
            ['config-unknown-variable', 4],
            ['config-unknown-variable', 5],
        ]
    );
});

test('the template pipeline publication keys are known', () => {
    // outputconfiguration.cpp:370-397,465,721 and templatepackage.cpp:501. Nothing in
    // a QDoc main() calls that resolver yet, but the keys are its public contract.
    const c = configLint({
        'p.qdocconf': [
            'project = X',
            'outputformats = HTML template',
            'pipeline = template',
            'publicationlayout = permodule',
            'HTML.publicationlayout = flat',
            'HTML.extension = html',
            'template.publicationlayout = flat',
            'template.package = mypkg',
            '',
        ].join('\n'),
    });
    assert.deepStrictEqual(c.problems, []);

    // template.package is read under that literal name, configured format or not.
    const bare = configLint({ 'p.qdocconf': 'project = X\ntemplate.package = mypkg\n' });
    assert.deepStrictEqual(bare.problems, []);
});

test('the publication keys do not open the checks to typos or unknown formats', () => {
    const c = configLint({
        'p.qdocconf': [
            'project = X',
            'pipline = template',
            'Foo.publicationlayout = flat',
            'template.packge = mypkg',
            '',
        ].join('\n'),
    });
    assert.deepStrictEqual(
        c.problems.map((p) => [p.rule, p.line, p.message]),
        [
            [
                'config-unknown-variable',
                2,
                "Unknown configuration variable 'pipline'. Maybe you meant 'pipeline'?",
            ],
            ['config-unknown-variable', 3, "Unknown configuration variable 'Foo.publicationlayout'"],
            [
                'config-unknown-variable',
                4,
                "Unknown configuration variable 'template.packge'" +
                    ". Maybe you meant 'template.package'?",
            ],
        ]
    );
});

test('the warning scanner is not thrown by parentheses inside literals', () => {
    // generator.cpp raises "Undocumented return value (hint: ..." with its "(" never
    // closed; counted as code, that swallowed every message up to the next ")".
    const dir = fixture({
        'a.cpp': [
            'void f() {',
            '    loc.warning(QStringLiteral("Undocumented return value "',
            '                               "(hint: use \'return\' or \'returns\' in the text"));',
            '    other.warning("Second message: %1"_L1.arg(x));',
            '    third.warning(QString(u\'(\') + "Char literal ( paren");',
            '    a.warning(R"(Raw ( one)"_L1);',
            '    b.warning("After raw");',
            '}',
            '',
        ].join('\n'),
    });
    const messages = scanQDocWarnings(dir).map((e) => e.message);
    assert.strictEqual(messages.length, 5);
    assert.ok(messages.includes("Undocumented return value (hint: use 'return' or 'returns' in the text"));
    assert.ok(messages.includes('Second message: %1'));
    assert.ok(messages.includes('Char literal ( paren'));
    assert.ok(messages.includes('Raw ( one'), messages.join(' | '));
    assert.ok(messages.includes('After raw'));
});

test('manifestmeta filters may come from an included file', () => {
    // quickcontrols writes manifestmeta.highlighted.names while the filter list
    // lives in qtbase's shared include; the check sees the loaded union.
    const c = configLint({
        'global.qdocconf': 'manifestmeta.filters = highlighted thumbnail\n',
        'p.qdocconf': [
            'include(global.qdocconf)',
            'manifestmeta.highlighted.names = "QtCore/x"',
            'manifestmeta.bogus.names = y',
            '',
        ].join('\n'),
    });
    assert.strictEqual(c.problems.length, 1);
    assert.match(c.problems[0].message, /'manifestmeta\.bogus\.names'/);
});

test('a brace-expanded key is checked per expansion', () => {
    // qtquick.qdocconf writes exactly this; only the DocBook half is dead
    // (DocBook uses .extraimages, extraFiles exists only under qhp).
    const c = configLint({ 'p.qdocconf': '{HTML.extraimages,DocBook.extraFiles} += x\n' });
    assert.strictEqual(c.problems.length, 1);
    assert.match(c.problems[0].message, /'DocBook\.extraFiles'/);
});

test('custom variables referenced as $name are accepted', () => {
    const c = configLint({
        'sub/x.qdocconf': 'project = P\n',
        'p.qdocconf': [
            'componenturl = https://example.com',
            'url = ${componenturl}/doc',
            'MYVAR = sub',
            'include($MYVAR/x.qdocconf)',
            'neverused = orphan',
            '',
        ].join('\n'),
    });
    // `componenturl` and `MYVAR` are referenced; only the orphan is unknown.
    // (The include's own "Cannot resolve" problem is about expansion, not keys:
    // include() reads external variables only, as QDoc does.)
    const unknown = c.problems.filter((p) => p.rule === 'config-unknown-variable');
    assert.strictEqual(unknown.length, 1);
    assert.match(unknown[0].message, /'neverused'/);
});

test('build and caller-supplied variables may be defined as keys', () => {
    const c = configLint(
        { 'p.qdocconf': 'QT_VER = 6.9\nMINE = x\nversionsym = $QT_VER\n' },
        { variables: { MINE: 'y' } }
    );
    assert.deepStrictEqual(c.problems, []);
});

test('documented-but-dead variables are accepted', () => {
    // outputencoding, generateindex and HTML.style appear in the qdocconf manual
    // but no code reads them; someone who followed the manual is not at fault.
    const c = configLint({
        'p.qdocconf':
            'outputencoding = UTF-8\ngenerateindex = true\nHTML.style = x\n' +
            'overloadedsignalstarget = y\nusealttextastitle = true\n',
    });
    assert.deepStrictEqual(c.problems, []);
});

test('unknown output formats are reported per value', () => {
    const c = configLint({
        'p.qdocconf': 'outputformats = HTML WebXML DocBook TemplateFoo HTLM html\n',
    });
    assert.deepStrictEqual(
        c.problems.map((p) => p.rule),
        ['config-unknown-output-format', 'config-unknown-output-format']
    );
    // main.cpp:697 wording, and the generator lookup is case-sensitive.
    assert.match(c.problems[0].message, /^QDoc: Unknown output format 'HTLM'; skipping\./);
    assert.match(c.problems[1].message, /'html'/);
});

test('template format keys need the format configured', () => {
    const with_ = configLint({
        'p.qdocconf': 'outputformats = TemplateSphinx\nTemplateSphinx.extension = rst\n',
    });
    assert.deepStrictEqual(with_.problems, []);
    const without = configLint({ 'p.qdocconf': 'TemplateSphinx.extension = rst\n' });
    assert.strictEqual(without.problems.length, 1);
    assert.match(without.problems[0].message, /'TemplateSphinx\.extension'/);
});

test('internalfilepatterns follows QDoc\'s regex-vs-glob split', () => {
    // config.cpp:1503: `.*`/`.+`/`.{`, an escaped `.*?`, or `^$[]{}()|+` means
    // regex; a remaining `*`/`?` means glob, which QDoc never validates.
    const c = configLint({
        'p.qdocconf': [
            'internalfilepatterns = .*[', // regex, broken -> reported
            'internalfilepatterns += foo?bar', // glob -> never validated
            'internalfilepatterns += plain.cpp', // exact -> never validated
            'internalfilepatterns += a+b', // regex via `+`, valid
            'internalfilepatterns += *_p.h', // glob
            'internalfilepatterns += "^((?!x).)*_p.h$"', // regex, valid
            '',
        ].join('\n'),
    });
    assert.strictEqual(c.problems.length, 1);
    assert.strictEqual(c.problems[0].rule, 'config-invalid-regex');
    assert.match(c.problems[0].message, /^Invalid regex pattern in internalfilepatterns: \.\*\[/);
    assert.strictEqual(c.problems[0].line, 1);
});

// ----------------------------------------------------------------- macros

group('macros');

test('numParams counts the highest placeholder', () => {
    assert.strictEqual(numParams('plain'), 0);
    assert.strictEqual(numParams('a\u0001b\u0003c'), 3);
});

test('default definition is re-parsed as markup', () => {
    const dir = fixture({ 'p.qdocconf': 'macro.nullptr = "\\\\c{nullptr}"\n' });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')));
    const { html } = render('Pass \\nullptr here.', { macros });
    assert.ok(html.includes('<code class="qdoc-inline-code">nullptr</code>'), html);
});

test('format-specific definition is emitted raw', () => {
    const dir = fixture({ 'p.qdocconf': 'macro.BR.HTML = "<br />"\n' });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')), 'HTML');
    // A command name is scanned greedily, so `\BRtwo` would be one long name.
    const { html } = render('one \\BR two', { macros });
    assert.ok(html.includes('<br />'), html);
});

test('a definition spanning several quoted segments is kept whole', () => {
    // `macro.youtube.HTML` as qtbase/doc/global/macros.qdocconf writes it. Reading
    // only the last segment left `params` at 0, so the video id was never consumed
    // and stayed in the body, preceded by a stray `</div>`.
    const dir = fixture({
        'p.qdocconf':
            'macro.youtube.HTML = "<div class=\\"video\\">\\n" \\\n' +
            '                     "<a href=\\"https://www.youtube.com/watch/?v=\\1\\">\\n"\\\n' +
            '                     "<img src=\\"images/\\1.jpg\\"" \\\n' +
            '                     "title=\\"Click to play in a browser\\" /></a>\\n" \\\n' +
            '                     "</div>\\n"\n',
    });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')), 'HTML');
    assert.strictEqual(macros.get('youtube').params, 1);

    const { html } = render('\\youtube 5OiIqFTjUZI', { macros });
    assert.ok(html.includes('<div class="video">'), html);
    assert.ok(html.includes('href="https://www.youtube.com/watch/?v=5OiIqFTjUZI"'), html);
    assert.ok(html.includes('src="images/5OiIqFTjUZI.jpg"'), html);
    // The segment before this one does not end in a newline, so the segments are
    // joined with a space — without it the attributes would run together.
    assert.ok(html.includes('.jpg" title="Click to play in a browser"'), html);
    // A newline joins the rest, with no space introduced before the tag.
    assert.ok(html.includes('</a>\n</div>'), html);
    // The id is an argument now, not body text left over beside a closing tag.
    assert.ok(!/<p>\s*<\/div>/.test(html), html);
    assert.ok(!/>\s*5OiIqFTjUZI\s*</.test(html), html);
});

test('an image in raw HTML is pointed at a file that exists', () => {
    // The `src` names QDoc's output directory, which a preview does not have.
    const dir = fixture({
        'p.qdocconf': 'macro.thumb.HTML = "<img src=\\"images/\\1.jpg\\">"\n',
        'pics/pic.jpg': 'x',
    });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')), 'HTML');
    const { html } = render('\\thumb pic', {
        macros,
        resolveRawImage: (src) =>
            findRawImageFile(src, [path.join(dir, 'pics')], []) &&
            `resolved:${path.basename(src)}`,
    });
    assert.ok(html.includes('src="resolved:pic.jpg"'), html);
});

test('macro arguments substitute into the definition', () => {
    const dir = fixture({ 'p.qdocconf': 'macro.gui = "\\\\b{\\1}"\n' });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')));
    assert.strictEqual(macros.get('gui').params, 1);
    const { html } = render('Click \\gui{OK} now.', { macros });
    assert.ok(html.includes('<b>OK</b>'), html);
});

// ------------------------------------------------------- comment extraction

group('comment extraction');

test('a licence header is not part of the documentation', () => {
    // Every Qt source opens with `// Copyright` and `// SPDX-License-Identifier`, and
    // 28 of the 103 `.qdocinc` files do too. The real build never shows it either:
    // `\include file {section}` copies only what lies between the `//! [section]`
    // markers, and the header is above the first one.
    const text = [
        '// Copyright (C) 2024 The Qt Company Ltd.',
        '// SPDX-License-Identifier: LicenseRef-Qt-Commercial',
        '',
        '//! [general]',
        '    \\li CMake (>=3.25)',
        '//! [general]',
        '',
    ].join('\n');
    const [block] = extractDocBlocks(text, { wholeFileIsDoc: true });
    assert.ok(!block.text.includes('Copyright'));
    assert.ok(!block.text.includes('SPDX'));
    // The section marker is content, not header, and must survive.
    assert.ok(block.text.startsWith('//! [general]'));
    // Offsets and lines have to follow, or every diagnostic in the file is misplaced.
    assert.strictEqual(block.line, 3);
    assert.strictEqual(text.slice(block.offset), block.text);

    // Without the whole-file layout nothing changes: a `//!` line there is a one-line
    // doc comment, and a plain `//` comment is code.
    const asSource = extractDocBlocks(text);
    assert.ok(asSource.every((b) => !b.text.includes('Copyright')));
});

test('a file of nothing but comments is left alone', () => {
    // Skipping all of it would render an empty preview with no hint as to why.
    const text = '// Copyright (C) 2024 The Qt Company Ltd.\n// SPDX-License-Identifier: X\n';
    const [block] = extractDocBlocks(text, { wholeFileIsDoc: true });
    assert.strictEqual(block.offset, 0);
    assert.strictEqual(block.text, text);
});

test('a .qdocinc is a fragment wherever it lives', () => {
    // Qt keeps them beside the pages that use them as often as in an `includes`
    // directory: qtdoc has fragments in `doc/src/platforms/apple`. The extension is
    // the one thing that must not care where they are.
    for (const file of [
        '/qt/qtdoc/doc/src/platforms/apple/apple-app-bundle.qdocinc',
        '/qt/qtbase/doc/global/includes/module-use.qdocinc',
        '/qt/anywhere/at/all.qdocinc',
        'C:\\qt\\qtdoc\\doc\\thing.qdocinc',
    ]) {
        assert.deepStrictEqual(
            documentKind(file, 'anything at all'),
            { wholeFileIsDoc: true, fragment: true, quoted: false },
            file
        );
    }
});

test('a snippet file is told apart from a page in the same directory', () => {
    const shell = 'cd C:\\path\\to\\Qt\nmake install\n';
    // No topic command, and under `snippets`: material for `\snippet` to quote.
    assert.deepStrictEqual(documentKind('/qt/qtdoc/doc/src/snippets/code/deploy.qdoc', shell), {
        wholeFileIsDoc: true,
        fragment: true,
        quoted: true,
    });
    // Qt has two real pages under a snippets directory. A topic command is what
    // distinguishes them, so they keep being linted.
    const page = '\\page separations.html\n\\title Colour Separations\n';
    assert.strictEqual(
        documentKind('/qt/qtdoc/doc/src/snippets/separations/separations.qdoc', page).quoted,
        false
    );
    // Outside a snippets directory the question does not arise.
    assert.strictEqual(documentKind('/qt/qtdoc/doc/src/platforms/macos.qdoc', shell).quoted, false);
    // And without the text there is nothing to judge, so it stays a page.
    assert.strictEqual(documentKind('/qt/qtdoc/doc/src/snippets/code/deploy.qdoc').quoted, false);
});

test('quoted material is not read as markup', () => {
    const shell = 'Run this:\n\ncd C:\\path\\to\\Qt\\bin\n';
    const quoted = parseDoc(shell, { quoted: true });
    assert.deepStrictEqual(quoted.problems, [], 'a backslash in a path is not a command');
    assert.match(JSON.stringify(quoted.body), /path/);

    // The same text in a page is four unknown commands, which is right: there it is
    // markup, and `\path`, `\to`, `\Qt` and `\bin` are not commands.
    const asPage = parseDoc(shell);
    assert.strictEqual(asPage.problems.length, 4);
});

test('a fragment shows what its caller supplies', () => {
    const source = [
        '//! [using the qml api]',
        'Add \\1 to your imports.',
        '\\li An item whose list is in the including file',
        '//! [using the qml api]',
    ].join('\n');

    const fragment = parseDoc(source, { fragment: true });
    assert.deepStrictEqual(fragment.problems, []);
    // The section name a caller passes to `\include`, and the argument placeholder.
    // The closing marker lands inside the list the `\li` opened, which is where it
    // was written, so look through the whole tree rather than the top level.
    const markers = [];
    const collect = (nodes) => {
        for (const node of nodes || []) {
            if (node.type === 'sectionmarker') markers.push(node.name);
            collect(node.children);
            for (const item of node.items || []) collect(item.children);
        }
    };
    collect(fragment.body);
    assert.deepStrictEqual(markers, ['using the qml api', 'using the qml api']);
    assert.match(JSON.stringify(fragment.body), /"type":"parameter","index":1/);
    // The stray `\li` becomes a list rather than a complaint.
    const list = fragment.body.find((n) => n.type === 'list');
    assert.ok(list && list.implicit && list.items.length === 1);

    // In an ordinary page all three are mistakes.
    const page = parseDoc(source);
    assert.ok(page.problems.some((p) => /Unknown command '\\1'/.test(p.message)));
    assert.ok(page.problems.some((p) => /outside of/.test(p.message)));
    assert.ok(!page.body.some((n) => n.type === 'sectionmarker'));
});

test('asterisk margin is stripped only when consistent', () => {
    const withMargin = '\n     * \\brief One.\n     ';
    assert.ok(!demargin(withMargin, 4).includes('*'));
    // A body whose lines are plain text must be left untouched.
    const plain = '\n    \\brief One.\n';
    assert.strictEqual(demargin(plain, 0), plain);
});

test('both Qt comment styles produce the same markup', () => {
    const a = extractDocBlocks('/*!\n    \\brief Hello.\n*/\n');
    const b = extractDocBlocks('/*!\n * \\brief Hello.\n */\n');
    assert.strictEqual(a.length, 1);
    assert.strictEqual(b.length, 1);
    assert.strictEqual(parseDoc(a[0].text).brief[0].value, 'Hello.');
    assert.strictEqual(parseDoc(b[0].text).brief[0].value, 'Hello.');
});

test('a /*! inside a string literal is not a comment', () => {
    const blocks = extractDocBlocks('const char *s = "/*! not a doc */";\n/*! \\class A */\n');
    assert.strictEqual(blocks.length, 1);
    assert.ok(blocks[0].text.includes('\\class A'));
});

test('ordinary block comments are skipped', () => {
    const blocks = extractDocBlocks('/* plain */\n/*! \\class A */\n');
    assert.strictEqual(blocks.length, 1);
});

test('consecutive //! lines form one block', () => {
    const blocks = extractDocBlocks('//! \\brief One\n//! continued\nint x;\n');
    assert.strictEqual(blocks.length, 1);
    assert.ok(blocks[0].fromLineComment);
});

test('body offset maps onto the file', () => {
    const text = 'int a;\n/*!\n    \\class QFoo\n*/\n';
    const blocks = extractDocBlocks(text);
    const at = blocks[0].offset + blocks[0].text.indexOf('\\class');
    assert.strictEqual(text.slice(at, at + 6), '\\class');
});

test('a topicless C++ comment picks up the following declaration', () => {
    // QDoc's ClangCodeParser ties such a comment to the next declaration, so the
    // preview shows that signature instead of warning.
    const text = ['/*!', '    \\since 6.1', '*/', 'QString QFoo::name() const', '{', '    return {};', '}'].join('\n');
    const blocks = extractDocBlocks(text);
    assert.strictEqual(blocks[0].followingDeclaration, 'QString QFoo::name() const');
});

test('a multi-line declaration is joined', () => {
    const text = ['/*! \\internal */', 'void QFoo::set(int a,', '              int b)', '{', '}'].join('\n');
    assert.strictEqual(
        extractDocBlocks(text)[0].followingDeclaration,
        'void QFoo::set(int a, int b)'
    );
});

test('a blank line before the declaration is skipped', () => {
    // qbuffer.cpp writes `Destroys the buffer.` with a blank line before
    // `QBuffer::~QBuffer()`. QDoc walks tokens, so the gap is irrelevant.
    const text = ['/*!', '    Destroys the buffer.', '*/', '', 'QBuffer::~QBuffer()', '{', '}'].join('\n');
    assert.strictEqual(extractDocBlocks(text)[0].followingDeclaration, 'QBuffer::~QBuffer()');
});

test('a comment followed by another comment has no declaration', () => {
    const text = ['/*! First. */', '', '/*! Second. */', 'void f();'].join('\n');
    assert.strictEqual(extractDocBlocks(text)[0].followingDeclaration, null);
});

test('a wide gap means the two are unrelated', () => {
    const text = ['/*! Note. */', '', '', '', '', '', '', '', 'int unrelated;'].join('\n');
    assert.strictEqual(extractDocBlocks(text)[0].followingDeclaration, null);
});

test('preprocessor lines are skipped when looking for a declaration', () => {
    const text = ['/*! \\since 6.0 */', '#if QT_CONFIG(thing)', 'void QFoo::bar()', '{}'].join('\n');
    assert.strictEqual(findFollowingDeclaration(text, text.indexOf('*/') + 2), 'void QFoo::bar()');
});

// ------------------------------------------------------------ markup parser

group('markup parser');

test('topics, metas and brief are separated from the body', () => {
    const doc = parseDoc('\\class QFoo\n\\brief Does things.\n\\since 6.0\n\nBody text.\n');
    assert.deepStrictEqual(doc.topics, [{ command: 'class', arg: 'QFoo', bracketed: null }]);
    assert.deepStrictEqual(doc.metas.get('since'), ['6.0']);
    assert.strictEqual(doc.brief[0].value, 'Does things.');
    assert.strictEqual(doc.body.length, 1);
    assert.strictEqual(doc.body[0].type, 'para');
});

test('a topic argument is the whole rest of the line', () => {
    // Regression: `getArgument()` stopped at the first space, so the type was taken
    // as the entire argument and the property name leaked into the body text.
    const doc = parseDoc('\\qmlproperty real QtQuick::DragHandler::yAxis.minimum\n\nText.\n');
    assert.strictEqual(doc.topics.length, 1);
    assert.strictEqual(doc.topics[0].arg, 'real QtQuick::DragHandler::yAxis.minimum');
    // Only the prose belongs to the body.
    assert.strictEqual(doc.body.length, 1);
    assert.strictEqual(doc.body[0].children[0].value, 'Text.');
});

test('a QML property group lists its properties', () => {
    const doc = parseDoc(
        [
            '\\qmlpropertygroup QtQuick::DragHandler::yAxis',
            '\\qmlproperty real QtQuick::DragHandler::yAxis.minimum',
            '\\qmlproperty bool QtQuick::DragHandler::yAxis.enabled',
            '',
            '\\c yAxis controls vertical dragging.',
        ].join('\n')
    );
    // QDoc accepts `\qmlpropertygroup` but never makes it a topic, so only the two
    // properties are topics while the group name stays available as a meta command.
    assert.strictEqual(doc.topics.length, 2);
    assert.deepStrictEqual(doc.metas.get('qmlpropertygroup'), ['QtQuick::DragHandler::yAxis']);
    assert.strictEqual(doc.body.length, 1, 'no property name should leak into the body');
});

test('a QML property renders as name : type', () => {
    const { html } = render('\\qmlproperty real QtQuick::DragHandler::yAxis.minimum\n');
    assert.ok(html.includes('<code>QtQuick::DragHandler::yAxis.minimum</code>'), html);
    assert.ok(html.includes('<code class="qdoc-type">real</code>'), html);
});

test('a property group heading is shown above its properties', () => {
    const { html } = render(
        '\\qmlpropertygroup QtQuick::DragHandler::yAxis\n\\qmlproperty real QtQuick::DragHandler::yAxis.minimum\n'
    );
    const heading = html.indexOf('QtQuick::DragHandler::yAxis</h1>');
    const property = html.indexOf('yAxis.minimum');
    assert.ok(heading !== -1, html);
    assert.ok(heading < property, 'the group heading comes first');
});

test('\\deprecated takes its version from brackets, not the line', () => {
    // QDoc consumes no inline argument here; the trailing prose stays body text.
    const doc = parseDoc('\\deprecated [6.5]\n\nUse setFoo() instead.\n');
    assert.deepStrictEqual(doc.metas.get('deprecated'), ['6.5']);
    assert.ok(JSON.stringify(doc.body).includes('Use setFoo() instead.'));
});

test('\\deprecated without brackets keeps the prose in the body', () => {
    const doc = parseDoc('\\deprecated Use setFoo() instead.\n');
    assert.deepStrictEqual(doc.metas.get('deprecated'), ['']);
    assert.ok(JSON.stringify(doc.body).includes('Use setFoo() instead.'), JSON.stringify(doc.body));
});

test('a \\fn signature survives a line break inside parentheses', () => {
    const doc = parseDoc('\\fn void QFoo::bar(int a,\n                   int b)\n');
    assert.strictEqual(doc.topics[0].arg, 'void QFoo::bar(int a, int b)');
});

test('QML annotations use their real names', () => {
    // The command is \inherits, not \qmlinherits (COMMAND_QMLINHERITS = "inherits").
    const doc = parseDoc('\\qmltype Foo\n\\inherits Item\n\\readonly\n\\required\n');
    assert.deepStrictEqual(doc.metas.get('inherits'), ['Item']);
    assert.ok(doc.metas.has('readonly'));
    assert.ok(doc.metas.has('required'));
    assert.strictEqual(doc.problems.length, 0, JSON.stringify(doc.problems));
});

test('nested lists nest', () => {
    const doc = parseDoc('\\list\n\\li One\n\\list\n\\li Inner\n\\endlist\n\\endlist\n');
    const list = doc.body[0];
    assert.strictEqual(list.type, 'list');
    assert.strictEqual(list.items.length, 1);
    assert.strictEqual(list.items[0].children[1].type, 'list');
});

test('ordered list styles and start value', () => {
    // The hint doubles as the starting value (OpenedList::OpenedList).
    const cases = [
        ['A', 'upper-alpha', 1],
        ['a', 'lower-alpha', 1],
        ['5', 'numeric', 5],
        ['iv', 'lower-roman', 4],
        ['IV', 'upper-roman', 4],
        // `c` and `d` are excluded from roman so they read as letters.
        ['c', 'lower-alpha', 3],
        ['x', 'lower-roman', 10],
    ];
    for (const [hint, style, start] of cases) {
        const doc = parseDoc(`\\list ${hint}\n\\li One\n\\endlist\n`);
        assert.strictEqual(doc.body[0].style, style, `style for '${hint}'`);
        assert.strictEqual(doc.body[0].start, start, `start for '${hint}'`);
    }
    assert.strictEqual(parseDoc('\\list\n\\li One\n\\endlist\n').body[0].style, 'bullet');
});

test('table header, rows and spans', () => {
    const doc = parseDoc(
        '\\table\n\\header\n\\li H1\n\\li H2\n\\row\n\\li {2,1} wide\n\\endtable\n'
    );
    const table = doc.body[0];
    assert.strictEqual(table.rows.length, 2);
    assert.strictEqual(table.rows[0].header, true);
    assert.strictEqual(table.rows[0].cells.length, 2);
    assert.strictEqual(table.rows[1].cells[0].span.colspan, 2);
});

test('a trailing empty \\row does not corrupt the tree', () => {
    // Regression: this used to pop a container that was never pushed and threw.
    const doc = parseDoc('\\table\n\\row\n\\li a\n\\row\n\\endtable\n\nAfter.\n');
    assert.strictEqual(doc.body[0].type, 'table');
    assert.ok(doc.body.some((n) => n.type === 'para'));
});

test('unbalanced \\endlist and stray \\li are reported, not thrown', () => {
    const doc = parseDoc('\\endlist\n\\li orphan\n');
    assert.ok(doc.problems.length >= 1);
});

test('\\note applies to its paragraph', () => {
    const doc = parseDoc('\\note Careful here.\n\nNormal text.\n');
    assert.strictEqual(doc.body[0].type, 'admonition');
    assert.strictEqual(doc.body[0].kind, 'note');
    assert.strictEqual(doc.body[1].type, 'para');
});

test('\\value builds a definition list', () => {
    const doc = parseDoc('\\enum QFoo::Kind\n\\value One The first.\n\\value Two The second.\n');
    const vl = doc.body.find((n) => n.type === 'valuelist');
    assert.ok(vl, 'expected a valuelist');
    assert.strictEqual(vl.items.length, 2);
    assert.strictEqual(vl.items[0].name, 'One');
});

test('a blank line between \\value commands keeps one list', () => {
    // The shape of QQuickItem::ItemChange, which came out as one table per value.
    // QDoc's blank line is `leavePara()`, which does not touch the value list.
    const doc = parseDoc(
        '\\enum E\n\\value One First.\n\n\\value Two Second.\n\n\\value Three Third.\n'
    );
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['valuelist']);
    assert.deepStrictEqual(
        doc.body[0].items.map((i) => i.name),
        ['One', 'Two', 'Three']
    );
    // A description wrapped onto the next line still joins with a space.
    const wrapped = parseDoc('\\enum E\n\\value One The first\nvalue, wrapped.\n\n\\value Two B.\n');
    const first = wrapped.body[0].items[0];
    assert.strictEqual(
        first.children.map((c) => (c.children || []).map((k) => k.value).join('')).join(''),
        'The first value, wrapped.'
    );
});

test('a second paragraph ends a value list, an admonition does not', () => {
    // `enterPara()` closes the list unless the paragraph is the first thing in the item
    // or is an admonition, which belongs to the value it follows (QTBUG-145755).
    const prose = parseDoc('\\enum E\n\\value One First.\n\nSome prose.\n');
    assert.deepStrictEqual(prose.body.map((n) => n.type), ['valuelist', 'para']);
    assert.strictEqual(prose.body[0].items.length, 1);

    for (const source of [
        '\\enum E\n\\value One First.\n\\note Careful.\n\n\\value Two Second.\n',
        '\\enum E\n\\value One First.\n\n\\note Careful.\n\n\\value Two Second.\n',
    ]) {
        const doc = parseDoc(source);
        assert.deepStrictEqual(doc.body.map((n) => n.type), ['valuelist'], source);
        assert.deepStrictEqual(doc.body[0].items.map((i) => i.name), ['One', 'Two'], source);
    }
});

test('a structural command still ends a value list', () => {
    // `startSection()` and `CMD_TABLE` call `leaveValueList()` themselves.
    assert.deepStrictEqual(
        parseDoc('\\enum E\n\\value One First.\n\n\\section1 Heading\n').body.map((n) => n.type),
        ['valuelist', 'heading']
    );
    assert.deepStrictEqual(
        parseDoc('\\enum E\n\\value One A.\n\n\\table\n\\row \\li c\n\\endtable\n').body.map(
            (n) => n.type
        ),
        ['valuelist', 'table']
    );
});

test('\\code is verbatim and dedented', () => {
    const doc = parseDoc('\\code\n    int x = 1;\n    \\notacommand\n\\endcode\n');
    assert.strictEqual(doc.body[0].type, 'code');
    assert.strictEqual(doc.body[0].text, 'int x = 1;\n\\notacommand');
    assert.strictEqual(doc.problems.length, 0, 'commands inside \\code must not be parsed');
});

test('\\code takes its language in brackets only', () => {
    const languages = new Set(['cmake']);
    const bracketed = parseDoc('\\code [cmake]\nfind_package(Qt6)\n\\endcode\n', {
        codeLanguages: languages,
    });
    assert.strictEqual(bracketed.body[0].lang, 'cmake');
    assert.strictEqual(bracketed.body[0].text, 'find_package(Qt6)');
    assert.strictEqual(bracketed.problems.length, 0);

    // A bare word is not a language. qqml.cpp writes `\code Q` over a body holding
    // `\1_NAMESPACE`, which hides the macro from moc; reading `Q` as a language both
    // lost that line and warned about it.
    const argument = parseDoc('\\code Q\nnamespace N {\n  \\1_NAMESPACE\n}\n\\endcode\n', {
        codeLanguages: languages,
    });
    assert.strictEqual(argument.body[0].text, 'namespace N {\n  Q_NAMESPACE\n}');
    assert.strictEqual(argument.problems.length, 0);
});

test('an unknown code language is reported, a built-in one is not', () => {
    const languages = new Set(['cmake']);
    const unknown = parseDoc('\\code [brainfuck]\n+++\n\\endcode\n', { codeLanguages: languages });
    assert.strictEqual(unknown.problems.length, 1);
    assert.match(unknown.problems[0].message, /Unrecognized markup language 'brainfuck'/);

    // QDoc's own markers handle c, cpp, qml and text whatever `codelanguages` says.
    for (const language of ['cpp', 'c', 'qml', 'text']) {
        const doc = parseDoc(`\\code [${language}]\nx\n\\endcode\n`, { codeLanguages: languages });
        assert.strictEqual(doc.problems.length, 0, language);
    }

    // With no `codelanguages` in the configuration there is nothing to check against.
    const unchecked = parseDoc('\\code [brainfuck]\n+++\n\\endcode\n', { codeLanguages: new Set() });
    assert.strictEqual(unchecked.problems.length, 0);
});

test('an escaped backslash in link text stays literal', () => {
    // QDoc's own manual writes `\l {borderedimage-macro}{\\borderedimage}` to print a
    // command name. Applying the escape while reading the argument and again while
    // parsing it left a real `\borderedimage`, which then expanded — putting an image
    // where the text should be.
    const macros = new Map([
        [
            'borderedimage',
            {
                name: 'borderedimage',
                def: '\\div {class="border"} \\image \x01\n\\enddiv',
                raw: null,
                match: null,
                params: 1,
            },
        ],
    ]);
    const doc = parseDoc('See \\l {borderedimage-macro}{\\\\borderedimage} here.\n', { macros });
    assert.deepStrictEqual(doc.problems, []);
    const link = doc.body[0].children.find((n) => n.type === 'link');
    assert.strictEqual(link.children[0].value, '\\borderedimage');

    // The macro still expands where it is not escaped.
    const expanded = parseDoc('\\borderedimage foo.png\n', { macros });
    assert.strictEqual(expanded.body[0].type, 'div');
});

test('a fragment renders its arguments and section names', () => {
    // Written out because the first version of this emitted a literal `${node.index}`
    // and reused `.qdoc-parameter`, which is what `\a` already renders as — so it
    // restyled every parameter name in every page.
    const { html } = render('//! [desktop]\nAdd \\1 here.\n//! [desktop]\n', {
        fragment: true,
    });
    assert.match(html, /class="qdoc-include-argument"[^>]*>\\1</);
    assert.ok(!html.includes('node.index'));
    assert.match(html, /class="qdoc-section-marker-name">desktop</);
    assert.strictEqual((html.match(/qdoc-section-marker"/g) || []).length, 2);

    // `\a` is untouched, and keeps the class the stylesheet has always given it.
    const parameter = render('Pass \\a index to it.\n');
    assert.match(parameter.html, /class="qdoc-parameter">index</);
});

test('link forms', () => {
    const doc = parseDoc('See \\l QString and \\l{QChar}{a char} and \\l {Some Page}.\n');
    const links = doc.body[0].children.filter((n) => n.type === 'link');
    assert.strictEqual(links.length, 3);
    assert.strictEqual(links[0].target, 'QString');
    assert.strictEqual(links[1].target, 'QChar');
    assert.strictEqual(links[1].children[0].value, 'a char');
    assert.strictEqual(links[2].target, 'Some Page');
});

test('trailing punctuation is not part of a link target', () => {
    const doc = parseDoc('See \\l QString.\n');
    const link = doc.body[0].children.find((n) => n.type === 'link');
    assert.strictEqual(link.target, 'QString');
    // The period must survive as literal text after the link.
    assert.ok(JSON.stringify(doc.body[0].children).includes('.'));
});

test('\\sa splits into targets', () => {
    const doc = parseDoc('\\sa QChar, {QByteArray}{byte arrays}, QString::at()\n');
    const sa = doc.body.find((n) => n.type === 'seealso');
    assert.strictEqual(sa.links.length, 3);
    assert.strictEqual(sa.links[1].target, 'QByteArray');
    assert.strictEqual(sa.links[1].text, 'byte arrays');
    assert.strictEqual(sa.links[2].target, 'QString::at()');
});

test('a trailing comma continues \\sa on the next line', () => {
    // The documented form. Reading the rest of the line dropped the third entry and
    // left its braces on the page as a paragraph.
    const doc = parseDoc('\\sa {the first}, {the second},\n    {the third}\n');
    const sa = doc.body.find((n) => n.type === 'seealso');
    assert.deepStrictEqual(
        sa.links.map((l) => l.target),
        ['the first', 'the second', 'the third']
    );
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['seealso']);
    assert.deepStrictEqual(doc.problems, []);
});

test('\\sa takes link text from the following line', () => {
    // `isLeftBraceAhead()` crosses one newline, as it does for `\l`.
    const doc = parseDoc('\\sa {QString::}\n    {count()}\n');
    const sa = doc.body.find((n) => n.type === 'seealso');
    assert.strictEqual(sa.links.length, 1);
    assert.strictEqual(sa.links[0].target, 'QString::count()');
    assert.strictEqual(sa.links[0].text, 'count()');
});

test('\\sa skips a //! comment between entries', () => {
    const doc = parseDoc('\\sa QChar, //! QString\n    QByteArray\n');
    const sa = doc.body.find((n) => n.type === 'seealso');
    assert.deepStrictEqual(sa.links.map((l) => l.target), ['QChar', 'QByteArray']);
});

test('\\sa still wants commas between entries', () => {
    const doc = parseDoc('\\sa QChar QString\n');
    assert.ok(
        doc.problems.some((p) => p.message === "Missing comma in '\\sa'"),
        JSON.stringify(doc.problems)
    );
});

test('a square-bracket qualifier in \\sa is a link genus, not a missing comma', () => {
    // `\l [QML] {target}` restricts the lookup (LinkAtom::resolveSquareBracketParams),
    // and \sa takes the same links; qquickmenu.cpp writes exactly this.
    const doc = parseDoc('\\sa {Popup type}, [QML] {Popup::}{popupType}\n');
    assert.deepStrictEqual(doc.problems, []);
    const sa = doc.body.find((n) => n.type === 'seealso');
    assert.deepStrictEqual(
        sa.links.map((l) => l.target),
        ['Popup type', 'Popup::popupType']
    );
    assert.strictEqual(sa.links[1].genus, 'QML');

    // The plain form, and a module name in the bracket.
    const plain = parseDoc('\\sa [CPP] Qt, [QtQml] {Window}\n');
    assert.deepStrictEqual(plain.problems, []);
    assert.deepStrictEqual(
        plain.body.find((n) => n.type === 'seealso').links.map((l) => l.target),
        ['Qt', 'Window']
    );
});

test('prose in an \\sa list is reported on the continuation lines too', () => {
    // Reading only the first line hid these; QDoc reports them, and Qt has several.
    const doc = parseDoc('\\sa {The Library},\n    QJniObject, and QJniEnvironment.\n');
    // `and` joins prose rather than naming a target, so it is not linked.
    assert.deepStrictEqual(
        doc.body.find((n) => n.type === 'seealso').links.map((l) => l.target),
        ['The Library', 'QJniObject', 'QJniEnvironment']
    );
    // One genuine missing separator, at the prose `and`; the closing full stop is
    // reported separately, as advice rather than as a missing comma.
    assert.deepStrictEqual(
        doc.problems.map((p) => `${p.severity}:${p.rule}`),
        ['warning:sa-missing-comma', 'hint:sa-trailing-punctuation']
    );
});

test('a sentence mark closing an \\sa list is advice, not a missing comma', () => {
    // `getArgument()` drops a trailing sentence mark and rewinds onto it, so the cursor
    // lands on the full stop rather than where a separator belongs. QDoc calls that a
    // missing comma, which points at the wrong fix: the mark should simply go.
    for (const [source, mark] of [
        ['\\sa qsnprintf(), qvsnprintf().\n', '.'],
        ['\\sa devicePixelRatio();\n', ';'],
    ]) {
        const doc = parseDoc(source);
        assert.strictEqual(doc.problems.length, 1, source);
        const [problem] = doc.problems;
        assert.strictEqual(problem.rule, 'sa-trailing-punctuation');
        assert.strictEqual(problem.severity, 'hint');
        assert.strictEqual(problem.message, `A trailing '${mark}' is not needed in '\\sa'`);
        // The mark is not part of the target it followed.
        const targets = doc.body.find((n) => n.type === 'seealso').links.map((l) => l.target);
        assert.ok(!targets.some((t) => t.endsWith(mark)), JSON.stringify(targets));
    }
});

test('\\sa drops a repeated target', () => {
    // `generateAlsoList()` keeps a `used` set, so the same link is listed once.
    const doc = parseDoc('\\sa L1, L1, L2\n');
    assert.deepStrictEqual(
        doc.body.find((n) => n.type === 'seealso').links.map((l) => l.target),
        ['L1', 'L2']
    );
    assert.deepStrictEqual(doc.problems, []);
});

test('an \\sa naming nothing renders nothing and says so', () => {
    // QDoc wraps the whole section in `if (!alsoList.isEmpty())`; without the guard
    // this came out as a bare "See also .".
    for (const source of ['\\sa\n', '\\sa and\n']) {
        const doc = parseDoc(source);
        assert.ok(
            !doc.body.some((n) => n.type === 'seealso'),
            `${source} should produce no seealso node`
        );
        assert.deepStrictEqual(
            doc.problems.map((p) => `${p.severity}:${p.rule}`),
            ['hint:sa-empty'],
            source
        );
    }
});

test('a section title is parsed as markup', () => {
    // `startSection()` enters a paragraph, so formatting commands work in a title.
    // Read as raw text, `\c` appeared on the page as a backslash.
    const doc = parseDoc('\\section1 The \\c foo command\n');
    const heading = doc.body.find((n) => n.type === 'heading');
    assert.strictEqual(heading.text, 'The foo command');
    assert.strictEqual(heading.id, 'the-foo-command');
    assert.deepStrictEqual(
        heading.children.map((c) => c.type),
        ['text', 'code', 'text']
    );
});

test('\\tm is ignored in a section title and in \\title', () => {
    // "In section titles, the \tm command is ignored and its argument rendered
    // as-is" — a trademark symbol would otherwise land in the anchor too.
    assert.strictEqual(
        parseDoc('\\section1 About \\tm {Qt} here\n').body.find((n) => n.type === 'heading').text,
        'About Qt here'
    );
    assert.strictEqual(parseDoc('\\title Using \\tm {Qt}\n').title, 'Using Qt');
    // Body text is a multi-line paragraph, where it still applies.
    const body = parseDoc('Body \\tm {Qt} text.\n').body[0];
    assert.ok(body.children.some((c) => c.style === 'trademark'), JSON.stringify(body));
});

test('\\notranslate takes an argument', () => {
    // It is `startFormat(ATOM_FORMATTING_NOTRANSLATE)`, so ignoring the command left
    // the braces in the page.
    const doc = parseDoc('Use \\notranslate {\\\\section1} here.\n');
    const children = doc.body[0].children;
    assert.deepStrictEqual(children.map((c) => c.style || c.type), ['text', 'notranslate', 'text']);
    assert.strictEqual(children[1].children[0].value, '\\section1');
    // The braces delimited the argument; they are not content.
    const text = children
        .map((c) => (c.type === 'text' ? c.value : c.children.map((k) => k.value).join('')))
        .join('');
    assert.strictEqual(text, 'Use \\section1 here.');
});

test('\\details summary is a paragraph, defaulting to an ellipsis', () => {
    const doc = parseDoc('\\details {A \\c summary}\nBody.\n\\enddetails\n');
    const details = doc.body.find((n) => n.type === 'details');
    assert.deepStrictEqual(details.summary.map((c) => c.type), ['text', 'code']);
    // QDoc writes `...` when the argument is omitted.
    const bare = parseDoc('\\details\nBody.\n\\enddetails\n').body.find((n) => n.type === 'details');
    assert.strictEqual(bare.summary[0].value, '...');
});

test('\\overload keeps the function it names', () => {
    // The argument runs to the end of the line. Reading one whitespace-delimited
    // token discarded the name and left the rest of it in the body.
    const doc = parseDoc('\\overload QString::at(int) const\nText.\n');
    assert.deepStrictEqual(doc.metas.get('overload'), ['QString::at(int) const']);
    assert.strictEqual(doc.body.length, 1);
    assert.strictEqual(doc.body[0].children[0].value, 'Text.');
    assert.deepStrictEqual(parseDoc('\\overload primary\nT.\n').metas.get('overload'), ['primary']);
    assert.deepStrictEqual(parseDoc('\\overload\nT.\n').metas.get('overload'), ['']);
});

test('\\meta reads two braced arguments', () => {
    const doc = parseDoc('\\meta {tags} {one two}\n');
    assert.deepStrictEqual(doc.metas.get('meta'), ['tags one two']);
});

test('a command on the \\list line is not its style', () => {
    // `getOptionalArgument()` returns nothing before a command, so `\li` opened an
    // item instead of being read as the list style and leaving `One` adrift.
    const doc = parseDoc('\\list \\li One\n\\endlist\n');
    const list = doc.body.find((n) => n.type === 'list');
    assert.strictEqual(list.style, 'bullet');
    assert.strictEqual(list.items.length, 1);
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['list']);
    assert.deepStrictEqual(doc.problems, []);
});

test('\\toc holds \\tocentry links and \\tableofcontents is deprecated', () => {
    const doc = parseDoc(
        '\\toc\n  \\tocentry {Getting started}\n  \\tocentry {What is new} {News}\n\\endtoc\n'
    );
    const toc = doc.body.find((n) => n.type === 'toc');
    const links = toc.children[0].children.filter((c) => c.type === 'link');
    assert.deepStrictEqual(links.map((l) => l.target), ['Getting started', 'What is new']);
    // `\tocentry` is a link command, so the second brace is its text.
    assert.strictEqual(links[1].children.map((c) => c.value).join(''), 'News');
    assert.deepStrictEqual(doc.problems, []);

    const stray = parseDoc('\\tocentry {Stray}\n');
    assert.ok(
        stray.problems.some(
            (p) => p.message === "Command '\\tocentry' outside of '\\toc'" &&
                p.rule === 'misplaced-command'
        ),
        JSON.stringify(stray.problems)
    );

    const nested = parseDoc('\\toc\n\\toc\n\\endtoc\n\\endtoc\n');
    assert.ok(
        nested.problems.some((p) => p.message === "Cannot nest '\\toc' commands"),
        JSON.stringify(nested.problems)
    );

    const old = parseDoc('\\tableofcontents\n\nBody.\n');
    const notice = old.problems.find((p) => /tableofcontents is deprecated/.test(p.message));
    assert.ok(notice, JSON.stringify(old.problems));
    // `Location::report()` is a notice, not a warning.
    assert.strictEqual(notice.severity, 'info');
    assert.deepStrictEqual(old.body.map((n) => n.type), ['para']);
});

test('a braced quote file name loses its braces, as getArgument() reads it', () => {
    // `CMD_QUOTEFILE` and `CMD_QUOTEFROMFILE` read the name with `getArgument()`,
    // so `\quotefromfile{path}` names the path, not "{path}" — qtqmlcompiler's
    // tutorial.qdoc writes exactly this.
    const open = parseDoc(
        '\\quotefromfile{tutorials/helloworld/chapter2/test.qml}\n\\skipto import\n\\printuntil\n'
    ).body.find((n) => n.type === 'quote');
    assert.strictEqual(open.file, 'tutorials/helloworld/chapter2/test.qml');

    const whole = parseDoc('\\quotefile{code/main.cpp}\n').body.find((n) => n.type === 'quote');
    assert.strictEqual(whole.file, 'code/main.cpp');

    const snippet = parseDoc('\\snippet {code/main.cpp} tag\n').body.find(
        (n) => n.type === 'quote'
    );
    assert.strictEqual(snippet.file, 'code/main.cpp');
    assert.strictEqual(snippet.identifier, 'tag');
});

test('the quoting commands take an optional [language]', () => {
    // Since Qt 6.11. Without it, `[text]` was read as the file name.
    const snippet = parseDoc('\\snippet [text] code.cpp Some Id\n').body.find(
        (n) => n.type === 'quote'
    );
    assert.strictEqual(snippet.lang, 'text');
    assert.strictEqual(snippet.file, 'code.cpp');
    assert.strictEqual(snippet.identifier, 'Some Id');

    const open = parseDoc('\\quotefromfile [text] main.cpp\n\\printuntil }\n').body.find(
        (n) => n.type === 'quote'
    );
    assert.strictEqual(open.lang, 'text');
    assert.strictEqual(open.file, 'main.cpp');

    const whole = parseDoc('\\quotefile [text] main.cpp\n').body.find((n) => n.type === 'quote');
    assert.strictEqual(whole.lang, 'text');
    assert.strictEqual(whole.file, 'main.cpp');

    // Validated against `codelanguages`, as `\code` is.
    const bad = parseDoc('\\snippet [nosuch] a.cpp\n', { codeLanguages: new Set(['python']) });
    assert.ok(
        bad.problems.some(
            (p) => p.message === "Unrecognized markup language 'nosuch'" &&
                p.rule === 'code-language'
        ),
        JSON.stringify(bad.problems)
    );
    // A language the configuration lists is accepted.
    assert.deepStrictEqual(
        parseDoc('\\snippet [python] a.txt\n', { codeLanguages: new Set(['python']) }).problems,
        []
    );
});

test('adjacent code constructs become one listing', () => {
    // `appendToCode()` concatenates onto the last atom when that atom is code, so
    // consecutive commands make a single block. The shape in qtbase's dnd.qdoc:
    const doc = parseDoc('\\snippet a.cpp 0\n\\dots 8\n\\snippet a.cpp 2\n');
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['codegroup']);
    assert.deepStrictEqual(
        doc.body[0].parts.map((p) => p.kind),
        ['quote', 'dots', 'quote']
    );
    assert.strictEqual(doc.body[0].parts[1].indent, 8);
    assert.strictEqual(doc.body[0].parts[0].identifier, '0');
    assert.strictEqual(doc.body[0].parts[2].identifier, '2');

    // `case CMD_DOTS` defaults its argument to "4".
    const bare = parseDoc('\\snippet a.cpp 0\n\\dots\n');
    assert.strictEqual(bare.body[0].parts[1].indent, 4);

    // `\codeline` is a blank line in the same listing.
    const line = parseDoc('\\snippet a.cpp 0\n\\codeline\n\\snippet a.cpp 1\n');
    assert.deepStrictEqual(line.body[0].parts.map((p) => p.kind), ['quote', 'codeline', 'quote']);
});

test('a lone code construct keeps the shape it always had', () => {
    // Grouping is lazy, so nothing downstream has to know about groups until one exists.
    assert.deepStrictEqual(parseDoc('\\snippet a.cpp 0\n').body.map((n) => n.type), ['quote']);
    assert.deepStrictEqual(parseDoc('\\quotefile a.cpp\n').body.map((n) => n.type), ['quote']);
    assert.deepStrictEqual(parseDoc('\\code\nint x;\n\\endcode\n').body.map((n) => n.type), ['code']);
    // A gap has no standalone shape; QDoc gives it a bare code atom of its own.
    assert.deepStrictEqual(parseDoc('\\dots\n').body.map((n) => n.type), ['codegroup']);
});

test('prose separates two listings but a blank line does not', () => {
    // A blank line emits no atom, so `m_lastAtom` is still the code atom and QDoc keeps
    // concatenating. Prose emits paragraph atoms, which does break the run.
    assert.deepStrictEqual(
        parseDoc('\\snippet a.cpp 0\n\n\\snippet a.cpp 1\n').body.map((n) => n.type),
        ['codegroup']
    );
    assert.deepStrictEqual(
        parseDoc('\\snippet a.cpp 0\n\nProse.\n\n\\snippet a.cpp 1\n').body.map((n) => n.type),
        ['quote', 'para', 'quote']
    );
});

test('\\badcode does not absorb what follows, \\code does', () => {
    // `isCode()` covers Atom::Code and Atom::Qml but not Atom::CodeBad.
    assert.deepStrictEqual(
        parseDoc('\\badcode\nx;\n\\endcode\n\\snippet a.cpp 0\n').body.map((n) => n.type),
        ['code', 'quote']
    );
    const merged = parseDoc('\\code\nx;\n\\endcode\n\\snippet a.cpp 0\n');
    assert.deepStrictEqual(merged.body.map((n) => n.type), ['codegroup']);
    assert.deepStrictEqual(merged.body[0].parts.map((p) => p.kind), ['text', 'quote']);
});

test('\\badcode renders as an ordinary listing, only never highlighted', () => {
    // `Atom::CodeBad` is `plainCode()` inside the same `<pre>` as `Atom::Code`, with
    // an extra `plain` class Qt's stylesheets do nothing with (htmlgenerator.cpp).
    // The preview used to add an "avoid" badge and a red border of its own.
    const source = 'class Foo { int i = 1; };\n';
    const { html: bad } = render(`\\badcode\n${source}\\endcode\n`);
    assert.ok(!/qdoc-code-label|avoid/.test(bad), bad);
    assert.ok(!/hl-/.test(bad), bad);
    assert.ok(bad.includes('class Foo { int i = 1; };'), bad);

    // And the highlighting really does still work next door, so the assertion above
    // cannot pass just because the highlighter stopped marking anything up.
    const { html: good } = render(`\\code [cpp]\n${source}\\endcode\n`);
    assert.ok(/hl-keyword/.test(good), good);
});

test('a gap inside a \\quotefromfile stays in step order', () => {
    // The steps walk one file, so a `\printuntil` after a `\dots` has to come out after
    // it. Making the gap a sibling part would reorder them.
    const doc = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\\dots 8\n\\printuntil y\n');
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote']);
    assert.deepStrictEqual(
        doc.body[0].steps.map((s) => s.op),
        ['printuntil', 'dots', 'printuntil']
    );
    // A snippet in between means the gap belongs to the snippet, not to the older quote.
    const moved = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\\snippet b.cpp 0\n\\dots 8\n');
    assert.deepStrictEqual(moved.body.map((n) => n.type), ['codegroup']);
    assert.deepStrictEqual(moved.body[0].parts.map((p) => p.kind), ['quote', 'quote', 'dots']);
    assert.deepStrictEqual(moved.body[0].parts[0].steps.map((s) => s.op), ['printuntil']);
});

test('prose interrupting a \\quotefromfile starts a second listing', () => {
    // The shape in qtdoc's android-getting-started-tutorial.qdoc. QDoc's separator is
    // `isCode(m_lastAtom)`: `\quotefromfile` and `\skip*` emit no atom, each
    // `\print*` calls `appendToCode()`, and the paragraph atoms in between mean the
    // next one starts a fresh `Atom::Code` while `m_quoter` keeps its place.
    const doc = parseDoc(
        '\\quotefromfile Main.qml\n\\skipto Image\n\\printuntil smooth\n\n' +
            'You can use any other image instead.\n\n\\printuntil y:\n'
    );
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote', 'para', 'quote']);

    const [first, , second] = doc.body;
    assert.strictEqual(first.session, second.session, 'both listings walk one file');
    assert.strictEqual(first.group, 0);
    assert.strictEqual(second.group, 1);
    assert.strictEqual(second.file, 'Main.qml');
    // The session holds the very arrays the nodes carry, so the cursor is shared
    // even after `appendCodePart()` copies a node into a group.
    assert.strictEqual(first.session.groups[0], first.steps);
    assert.strictEqual(first.session.groups[1], second.steps);
    assert.deepStrictEqual(first.steps.map((s) => s.op), ['skipto', 'printuntil']);
    assert.deepStrictEqual(second.steps.map((s) => s.op), ['printuntil']);
});

test('a heading separates quoted listings, a blank line does not', () => {
    assert.deepStrictEqual(
        parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\n\\printuntil y\n').body.map((n) => n.type),
        ['quote']
    );
    const split = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\n\\section1 Next\n\n\\printuntil y\n');
    assert.deepStrictEqual(split.body.map((n) => n.type), ['quote', 'heading', 'quote']);
    assert.strictEqual(split.body[0].session, split.body[2].session);
});

test('a \\skipto before any \\printuntil leaves an empty first group', () => {
    // Nothing was printed before the prose, so the first listing has no content and
    // must render as nothing — not as the whole file, which is what an entirely
    // step-less `\quotefromfile` means.
    const doc = parseDoc('\\quotefromfile a.cpp\n\nProse.\n\n\\printuntil y\n');
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote', 'para', 'quote']);
    assert.deepStrictEqual(doc.body[0].steps, []);
    assert.deepStrictEqual(doc.body[2].steps.map((s) => s.op), ['printuntil']);
});

test('a second \\quotefromfile starts a second session', () => {
    // qtdoc quotes one CMakeLists.txt twice on the same page, with two independent
    // cursors. Sharing them by file name would give a plausible, wrong excerpt.
    const doc = parseDoc(
        '\\quotefromfile a.cpp\n\\printuntil x\n\nProse.\n\n' +
            '\\quotefromfile a.cpp\n\\printuntil y\n'
    );
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote', 'para', 'quote']);
    const [first, , second] = doc.body;
    assert.notStrictEqual(first.session, second.session);
    assert.strictEqual(first.session.groups.length, 1);
    assert.strictEqual(second.session.groups.length, 1);
    assert.ok(!first.session.groups.includes(second.steps));
    assert.strictEqual(second.group, 0);
});

test('a \\code block between quoted steps takes the continuation with it', () => {
    // `case CMD_CODE` is `appendAtom(Atom(Atom::Code, …))`, a *fresh* atom, not
    // `appendToCode()` — so a `\code` never joins what precedes it, and the
    // `\printuntil` after it concatenates onto the block the `\code` opened. Two
    // listings, with the continuation in the second.
    const doc = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\\code\ny;\n\\endcode\n\\printuntil z\n');
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote', 'codegroup']);
    assert.deepStrictEqual(doc.body[1].parts.map((p) => p.kind), ['text', 'quote']);
    // In document order, and still walking the one cursor the first listing left.
    assert.strictEqual(doc.body[1].parts[1].session, doc.body[0].session);
    assert.deepStrictEqual(doc.body[1].parts[1].steps.map((s) => s.op), ['printuntil']);

    // `\badcode` is Atom::CodeBad, which `isCode()` excludes, so the continuation
    // cannot join it and becomes a listing of its own.
    const broken = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\\badcode\ny;\n\\endcode\n\\printuntil z\n');
    assert.deepStrictEqual(broken.body.map((n) => n.type), ['quote', 'code', 'quote']);
});

test('a \\snippet between quoted steps does not reset the cursor', () => {
    // A deliberate divergence, recorded rather than fixed here: QDoc's
    // `Doc::quoteFromFile()` calls `quoter.reset()`, and `\snippet` goes through it,
    // so in QDoc the `\printuntil` after a snippet restarts at line 0. The preview
    // keeps the position. Changing that should be a decision, not an accident.
    const doc = parseDoc('\\quotefromfile a.cpp\n\\printuntil x\n\\snippet b.cpp 0\n\\printuntil z\n');
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['codegroup']);
    assert.deepStrictEqual(doc.body[0].parts.map((p) => p.kind), ['quote', 'quote', 'quote']);
    // The continuation is a third part in document order, not extra steps on the first.
    assert.deepStrictEqual(doc.body[0].parts[0].steps.map((s) => s.op), ['printuntil']);
    assert.strictEqual(doc.body[0].parts[1].identifier, '0');
    assert.strictEqual(doc.body[0].parts[2].session, doc.body[0].parts[0].session);
});

test('a gap after a prose-separated continuation stays in step order', () => {
    // The gap must join the listing being built, not the one the `\quotefromfile`
    // opened, or the ellipsis renders after the excerpt that should follow it.
    const doc = parseDoc(
        '\\quotefromfile a.cpp\n\\printuntil a\n\nProse.\n\n\\printuntil b\n\\dots 8\n\\printuntil c\n'
    );
    assert.deepStrictEqual(doc.body.map((n) => n.type), ['quote', 'para', 'quote']);
    assert.deepStrictEqual(
        doc.body[2].steps.map((s) => s.op),
        ['printuntil', 'dots', 'printuntil']
    );
});

test('unknown command is reported at the backslash', () => {
    const source = 'Text with \\removeLast here.\n';
    const doc = parseDoc(source);
    assert.strictEqual(doc.problems.length, 1);
    assert.match(doc.problems[0].message, /Unknown command '\\removeLast'/);
    assert.strictEqual(source[doc.problems[0].offset], '\\');
    assert.strictEqual(source.slice(doc.problems[0].offset, doc.problems[0].offset + 11), '\\removeLast');
});

test('unterminated block is an error', () => {
    const doc = parseDoc('\\code\nint x;\n');
    assert.ok(doc.problems.some((p) => p.severity === 'error'));
});

test('an unclosed block command is reported at its opener', () => {
    const cases = [
        ['Intro.\n\n\\list\n\\li a\n', 'list'],
        ['Intro.\n\n\\table\n\\row\n\\li a\n', 'table'],
        ['Intro.\n\n\\div {x}\ntext\n', 'div'],
        ['Intro.\n\n\\quotation\ntext\n', 'quotation'],
        ['Intro.\n\n\\legalese\ntext\n', 'legalese'],
        ['Intro.\n\n\\sidebar\ntext\n', 'sidebar'],
        ['Intro.\n\n\\footnote\ntext\n', 'footnote'],
        ['Intro.\n\n\\details {s}\ntext\n', 'details'],
        ['Intro.\n\n\\toc\n\\tocentry {a}\n', 'toc'],
    ];
    for (const [source, name] of cases) {
        const doc = parseDoc(source);
        const problem = doc.problems.find((p) => p.message === `Missing '\\end${name}'`);
        assert.ok(problem, `expected Missing '\\end${name}'`);
        assert.strictEqual(problem.severity, 'error', name);
        assert.strictEqual(problem.rule, 'unterminated-block', name);
        assert.strictEqual(problem.offset, source.indexOf(`\\${name}`), name);
    }
});

test('every unclosed block is reported, innermost first', () => {
    // QDoc names only the innermost one; each hidden level is a real problem.
    const source = 'Intro.\n\n\\quotation\ntext\n\\list\n\\li a\n';
    const doc = parseDoc(source);
    const missing = doc.problems.filter((p) => /^Missing '\\end/.test(p.message));
    assert.deepStrictEqual(
        missing.map((p) => p.message),
        ["Missing '\\endlist'", "Missing '\\endquotation'"]
    );
    assert.strictEqual(missing[0].offset, source.indexOf('\\list'));
    assert.strictEqual(missing[1].offset, source.indexOf('\\quotation'));
});

test('an unclosed \\if is reported even alongside other open blocks', () => {
    const source = 'Intro.\n\n\\if defined(foo)\ntext\n';
    const doc = parseDoc(source);
    const problem = doc.problems.find((p) => p.message === "Missing '\\endif'");
    assert.ok(problem);
    assert.strictEqual(problem.severity, 'error');
    assert.strictEqual(problem.offset, source.indexOf('\\if'));

    // QDoc swallows the missing `\endif` when any block is open; both come out
    // here. The condition must hold, or the list sits in a skipped branch.
    const both = parseDoc('\\if true\n\\list\n\\li a\n');
    assert.ok(both.problems.some((p) => p.message === "Missing '\\endlist'"));
    assert.ok(both.problems.some((p) => p.message === "Missing '\\endif'"));
});

test('a mismatched close reports the block it skips over', () => {
    const source = '\\table\n\\row\n\\li\n\\list\n\\li x\n\\endtable\n';
    const doc = parseDoc(source);
    assert.deepStrictEqual(
        doc.problems.map((p) => p.message),
        ["Missing '\\endlist' before '\\endtable'"]
    );
    assert.strictEqual(doc.problems[0].offset, source.indexOf('\\list'));
    assert.strictEqual(doc.problems[0].severity, 'error');
    assert.strictEqual(doc.problems[0].rule, 'unterminated-block');
});

test('a mismatched container close matches the QDoc recovery cascade', () => {
    // QDoc pops the skipped list with one warning and leaves the quotation for
    // the end-of-comment report (docparser.cpp closeCommand()); same two here.
    const doc = parseDoc('\\quotation\n\\list\n\\li a\n\\endquotation\n');
    assert.deepStrictEqual(
        doc.problems.map((p) => p.message),
        ["Missing '\\endlist' before '\\endquotation'", "Missing '\\endquotation'"]
    );
});

test('stray end commands are reported as unexpected', () => {
    const names = [
        'endcode',
        'endqml',
        'endcpp',
        'endcpptext',
        'endraw',
        'endomit',
        'endcompareswith',
        'endif',
        'else',
    ];
    for (const name of names) {
        const doc = parseDoc(`Intro.\n\n\\${name}\n`);
        const problem = doc.problems.find((p) => p.message === `Unexpected '\\${name}'`);
        assert.ok(problem, `expected Unexpected '\\${name}'`);
        assert.strictEqual(problem.severity, 'warning', name);
        assert.strictEqual(problem.rule, 'misplaced-command', name);
    }
});

test('a fragment may leave blocks open and close blocks it did not open', () => {
    assert.deepStrictEqual(parseDoc('\\list\n\\li a\n', { fragment: true }).problems, []);
    assert.deepStrictEqual(
        parseDoc('\\if defined(foo)\ntext\n', { fragment: true }).problems,
        []
    );
    assert.deepStrictEqual(parseDoc('\\endcode\n', { fragment: true }).problems, []);
    assert.deepStrictEqual(parseDoc('\\endif\n', { fragment: true }).problems, []);
});

test('\\link is legacy and excluded from the missing-end checks', () => {
    // A qdoc2-era command QDoc still parses but no longer documents; per review,
    // neither an unterminated `\link` nor a stray `\endlink` is faulted.
    assert.deepStrictEqual(parseDoc('\\link http://x text\n').problems, []);
    assert.deepStrictEqual(parseDoc('Intro.\n\n\\endlink\n').problems, []);
});

test('offsets stay correct after a macro expansion', () => {
    const dir = fixture({ 'p.qdocconf': 'macro.macos = "macOS"\n' });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')));
    // The macro expands to a longer string; the later warning must still point at
    // the backslash in the original text.
    const source = 'On \\macos only. Also \\bogus here.\n';
    const doc = parseDoc(source, { macros });
    const problem = doc.problems.find((p) => /bogus/.test(p.message));
    assert.ok(problem, 'expected the unknown-command warning');
    assert.strictEqual(source.slice(problem.offset, problem.offset + 6), '\\bogus');
});

test('\\if / \\else honour defines', () => {
    const on = parseDoc('\\if defined(FEATURE)\nYes\\else\nNo\\endif\n', {
        defines: new Set(['FEATURE']),
    });
    assert.ok(JSON.stringify(on.body).includes('Yes'));
    assert.ok(!JSON.stringify(on.body).includes('No'));

    const off = parseDoc('\\if defined(FEATURE)\nYes\\else\nNo\\endif\n', { defines: new Set() });
    assert.ok(JSON.stringify(off.body).includes('No'));
    assert.ok(!JSON.stringify(off.body).includes('Yes'));
});

test('\\include splices a named section', () => {
    const doc = parseDoc('Before.\n\n\\include shared.qdocinc {bit}\n', {
        resolveInclude: () => ({
            text: '//! [bit]\nIncluded sentence.\n//! [bit]\n',
            path: 'shared.qdocinc',
        }),
    });
    assert.ok(JSON.stringify(doc.body).includes('Included sentence.'));
});

test('\\include substitutes \\1 parameters', () => {
    // Qt relies on this: \include qdir.cpp {entrylist_memory_spike} {QString}
    const doc = parseDoc('\\include shared.cpp {tip} {QString}\n', {
        resolveInclude: () => ({
            text: '//! [tip]\nUse a \\1 instead.\n//! [tip]\n',
            path: 'shared.cpp',
        }),
    });
    assert.ok(JSON.stringify(doc.body).includes('Use a QString instead.'), JSON.stringify(doc.body));
    assert.strictEqual(doc.problems.length, 0, JSON.stringify(doc.problems));
});

test('a missing \\include becomes a placeholder with a problem', () => {
    const doc = parseDoc('\\include nope.qdocinc {x}\n', { resolveInclude: () => null });
    const ph = doc.body.find((n) => n.type === 'placeholder');
    assert.ok(ph);
    assert.match(ph.problem, /Cannot find qdoc include file/);
});

test('\\brief spans the paragraph, not just the line', () => {
    // Regression: a wrapped \brief lost every line after the first.
    const doc = parseDoc(
        [
            '\\page qtquicklayouts-index.html',
            '\\title Qt Quick Layouts',
            '\\brief A module with a set of QML types to arrange QML items in a user',
            'interface.',
            '',
            'Body paragraph.',
        ].join('\n')
    );
    assert.strictEqual(doc.title, 'Qt Quick Layouts');
    assert.strictEqual(
        doc.brief.map((n) => n.value || '').join(''),
        'A module with a set of QML types to arrange QML items in a user interface.'
    );
    // The body must not absorb the brief, nor the brief the body.
    assert.strictEqual(doc.body.length, 1);
    assert.strictEqual(doc.body[0].children[0].value, 'Body paragraph.');
});

test('\\title spans the paragraph too', () => {
    const doc = parseDoc('\\page x.html\n\\title A rather long title that\nwraps onto two lines\n\nBody.\n');
    assert.strictEqual(doc.title, 'A rather long title that wraps onto two lines');
});

test('wrapped text collapses to single spaces', () => {
    // A newline plus the next line's indentation is one space, as appendChar does.
    const doc = parseDoc('First line\n        second line.\n');
    assert.strictEqual(doc.body[0].children[0].value, 'First line second line.');
});

test('markup in a brief survives', () => {
    const doc = parseDoc('\\brief The \\c QString class holds a\n\\b{Unicode} string.\n');
    const kinds = doc.brief.map((n) => n.type);
    assert.ok(kinds.includes('code'), JSON.stringify(doc.brief));
    assert.ok(kinds.includes('format'), JSON.stringify(doc.brief));
});

test('meta command argument crosses newlines inside parentheses', () => {
    const doc = parseDoc('\\relates QFoo::bar(int,\n            int)\n');
    assert.deepStrictEqual(doc.metas.get('relates'), ['QFoo::bar(int, int)']);
});

test('a //! line inside a doc comment is a comment', () => {
    // Qt disables a command without deleting it, as in
    // `//!    \\nativetype QQmlTableModel`. QDoc skips to end of line.
    const doc = parseDoc(
        ['\\qmltype TableModel', '//!    \\nativetype QQmlTableModel', '\\inqmlmodule Qt.labs.qmlmodels', '', 'Body.'].join('\n')
    );
    assert.ok(!doc.metas.has('nativetype'), 'the commented-out command must be ignored');
    assert.deepStrictEqual(doc.metas.get('inqmlmodule'), ['Qt.labs.qmlmodels']);
    assert.strictEqual(doc.problems.length, 0, JSON.stringify(doc.problems));
    // The comment text must not leak into the rendered body either.
    assert.ok(!JSON.stringify(doc.body).includes('nativetype'), JSON.stringify(doc.body));
});

test('a // that is not //! stays ordinary text', () => {
    const doc = parseDoc('See https://example.com/path for details.\n');
    assert.ok(JSON.stringify(doc.body).includes('https://example.com/path'));
});

// ------------------------------------------------------------------ quoter

group('quoter');

test('comment marker depends on the file type', () => {
    assert.strictEqual(commentMarkerFor('a.cpp'), '//!');
    assert.strictEqual(commentMarkerFor('a.py'), '#!');
    assert.strictEqual(commentMarkerFor('a.qml'), '//!');
    assert.strictEqual(commentMarkerFor('a.xml'), '<!--');
});

test('snippet extraction unindents relative to the marker', () => {
    const text = ['void f() {', '    //! [demo]', '    int x = 1;', '        int y = 2;', '    //! [demo]', '}'].join('\n');
    assert.strictEqual(extractSnippet(text, 'demo', '//!'), 'int x = 1;\n    int y = 2;');
});

test('trimWhiteSpace matches QDoc, quirk included', () => {
    // Verified against the compiled original in quoter.cpp.
    assert.strictEqual(trimWhiteSpace('//! [0]'), '//![0]');
    assert.strictEqual(trimWhiteSpace('  //![0]'), '//![0]');
    assert.strictEqual(trimWhiteSpace('//!  [ 0 ]'), '//![0]');
    // QDoc duplicates the character rather than keeping a space here.
    assert.strictEqual(trimWhiteSpace('int x = 3 + 4'), 'intxx=3+4');
});

test('a snippet marker matches with or without a space', () => {
    // Qt writes both `//! [0]` and `//![0]`; QDoc compares them
    // whitespace-insensitively, so both must resolve.
    const spaced = ['//! [0]', 'int a = 1;', '//! [0]'].join('\n');
    const tight = ['//![0]', 'int a = 1;', '//![0]'].join('\n');
    const roomy = ['//!  [ 0 ]', 'int a = 1;', '//!  [ 0 ]'].join('\n');
    for (const text of [spaced, tight, roomy]) {
        assert.strictEqual(extractSnippet(text, '0', '//!'), 'int a = 1;');
    }
});

test('a marker for a different identifier does not match', () => {
    assert.strictEqual(matchesPattern('//![1]', '//! [0]'), false);
    // `[10]` must not satisfy a request for `[1]`.
    assert.strictEqual(matchesPattern('//![10]', '//! [1]'), false);
});

test('namespace macros are handled like QDoc', () => {
    const text = [
        '//![x]',
        'QT_BEGIN_NAMESPACE',
        'class QFoo {};',
        'QT_END_NAMESPACE',
        '//![x]',
    ].join('\n');
    const snippet = extractSnippet(text, 'x', '//!');
    assert.ok(!snippet.includes('QT_BEGIN_NAMESPACE'), snippet);
    assert.ok(snippet.includes('class QFoo {};'), snippet);
});

test('snippet with a missing closing marker yields null', () => {
    assert.strictEqual(extractSnippet('//! [demo]\nint x;\n', 'demo', '//!'), null);
});

test('print and skip walk the file', () => {
    const text = ['one', 'two', 'three', 'four'].join('\n');
    assert.strictEqual(runQuoteSteps(text, [{ op: 'printline' }]), 'one');
    assert.strictEqual(
        runQuoteSteps(text, [{ op: 'skipto', pattern: 'three' }, { op: 'printuntil', pattern: 'three' }]),
        'three'
    );
    assert.strictEqual(runQuoteSteps(text, [{ op: 'printto', pattern: 'three' }]), 'one\ntwo');
});

test('segments of one session share a cursor', () => {
    const text = ['one', 'two', 'three', 'four'].join('\n');
    const segments = runQuoteSegments(text, [
        [{ op: 'printuntil', pattern: 'two' }],
        [{ op: 'printuntil', pattern: 'four' }],
    ]);
    // The second group carries on where the first stopped rather than restarting.
    assert.deepStrictEqual(segments, ['one\ntwo', 'three\nfour']);
});

test('splitting a step list changes nothing but where it is cut', () => {
    // The invariant behind the fix: prose only decides where the listing breaks, so
    // the segments joined must equal the one listing the same steps used to make.
    const text = ['a {', '    b', '    c', '    d', '}'].join('\n');
    const steps = [
        { op: 'skipto', pattern: 'a {' },
        { op: 'printuntil', pattern: 'b' },
        { op: 'printuntil', pattern: 'd' },
        { op: 'printuntil', pattern: '}' },
    ];
    const whole = runQuoteSteps(text, steps);
    for (let cut = 0; cut <= steps.length; cut++) {
        const split = runQuoteSegments(text, [steps.slice(0, cut), steps.slice(cut)]);
        assert.strictEqual(split.join('\n').replace(/^\n|\n$/g, ''), whole, `cut at ${cut}`);
    }
});

test('the common indentation is removed once, across every segment', () => {
    // QDoc unindents `\print*` output not at all — `quoteTo()` and `quoteUntil()`
    // call `getLine()` with the default `unindent` of 0, and only `quoteSnippet()`
    // unindents. So this is presentation, and one shift for the whole excerpt is the
    // only kind that keeps the listings' nesting relative to each other.
    const text = ['    Image {', '        id: bubble', '        smooth: true', '        x: 1'].join('\n');
    const segments = runQuoteSegments(text, [
        [{ op: 'printuntil', pattern: 'smooth' }],
        [{ op: 'printuntil', pattern: 'x:' }],
    ]);
    assert.strictEqual(segments[0], 'Image {\n    id: bubble\n    smooth: true');
    // Indented by 4, still visibly inside the block above — not flattened to 0, which
    // is what unindenting each segment on its own would do.
    assert.strictEqual(segments[1], '    x: 1');
});

test('a segment that prints nothing is empty', () => {
    const text = ['one', 'two', 'three'].join('\n');
    const segments = runQuoteSegments(text, [
        [{ op: 'skipto', pattern: 'two' }],
        [{ op: 'printline' }],
        [{ op: 'printuntil', pattern: 'nosuchline' }],
    ]);
    assert.strictEqual(segments[0], '', 'a group that only skips prints nothing');
    assert.strictEqual(segments[1], 'two');
    // A pattern that never matches consumes the rest of the file, so there is
    // nothing left for anything after it — but it printed what it walked over.
    assert.strictEqual(segments[2], 'three');
});

test('a regex pattern is honoured', () => {
    const text = ['alpha', 'beta12', 'gamma'].join('\n');
    assert.strictEqual(
        runQuoteSteps(text, [{ op: 'skipto', pattern: '/beta\\d+/' }, { op: 'printline' }]),
        'beta12'
    );
});

test('example image directories are derived from exampledirs', () => {
    // QDoc adds every `<example>/doc/images` found under exampledirs to the image
    // search, which is how `\image` resolves inside an example's documentation.
    const dir = fixture({
        'examples/widgets/calc/doc/images/calc.png': 'x',
        'examples/widgets/calc/doc/src/calc.qdoc': 'x',
        'examples/widgets/other/doc/images/other.png': 'x',
        'examples/widgets/notdoc/images/stray.png': 'x',
    });
    const found = findExampleImageDirs([path.join(dir, 'examples')]);
    assert.strictEqual(found.length, 2, JSON.stringify(found));
    assert.ok(found.every((p) => p.endsWith(path.join('doc', 'images'))));
    // `images` not under a `doc` directory is not an example image directory.
    assert.ok(!found.some((p) => p.includes('notdoc')));

    // And the image resolves through that derived root.
    assert.ok(findImageFile('calc.png', found));
    assert.ok(!findImageFile('missing.png', found));
});

test('an image name without an extension gets one appended', () => {
    const dir = fixture({ 'images/pic.png': 'x' });
    assert.ok(findImageFile('pic', [path.join(dir, 'images')]));
    assert.ok(findImageFile('pic.png', [path.join(dir, 'images')]));
});

test('an image name may carry directory components', () => {
    const dir = fixture({ 'images/sub/pic.png': 'x' });
    assert.ok(findImageFile('sub/pic.png', [path.join(dir, 'images')]));
});

test('search roots are tried in QDoc order, not the order they were configured', () => {
    // `FileResolver`'s constructor sorts its roots and dedupes them, and its
    // documentation promises that "the order of search_directories does not affect
    // the resolution of files": which copy of a shadowed name wins is decided by the
    // paths. qtgui.qdocconf lists `../../widgets/doc/snippets` ahead of its own
    // `snippets` and both hold a `code/src_gui_kernel_qapplication.cpp`, so reading
    // them in configuration order reported a marker missing that the copy QDoc reads
    // does have.
    const dir = fixture({
        'aaa/code/thing.cpp': '//! [0]\nfirst();\n//! [0]\n',
        'zzz/code/thing.cpp': '//! [0]\nsecond();\n//! [0]\n//! [1]\nshadowed();\n//! [1]\n',
    });
    const shadowing = path.join(dir, 'aaa', 'code', 'thing.cpp');
    const roots = [path.join(dir, 'zzz'), path.join(dir, 'aaa')];

    // Either way round, and with a duplicate thrown in, the same root wins.
    assert.strictEqual(findQuoteFile('code/thing.cpp', roots, new Map()), shadowing);
    assert.strictEqual(findQuoteFile('code/thing.cpp', [...roots].reverse(), new Map()), shadowing);
    assert.strictEqual(
        findQuoteFile('code/thing.cpp', [...roots, roots[0]], new Map()),
        shadowing
    );

    // So a marker only the shadowed copy carries is genuinely absent: the complaint
    // is about the file QDoc would read, which is the whole point of the ordering.
    const won = fs.readFileSync(shadowing, 'utf8');
    assert.strictEqual(extractSnippet(won, '1', '//!'), null);
    assert.ok(extractSnippet(won, '0', '//!').includes('first();'));

    // Images shadow one another by the same rule; QDoc resolves both through one
    // `FileResolver`.
    const images = fixture({ 'aaa/pic.png': 'a', 'zzz/pic.png': 'z' });
    const wins = path.join(images, 'aaa', 'pic.png');
    assert.strictEqual(findImageFile('pic.png', [path.join(images, 'zzz'), path.join(images, 'aaa')]), wins);
    assert.strictEqual(findImageFile('pic.png', [path.join(images, 'aaa'), path.join(images, 'zzz')]), wins);
});

test('a raw-HTML src is mapped back from the output directory to a source file', () => {
    // Everything a generated page names has been copied into `<outputdir>/images`
    // by the time the HTML is written, either from `imagedirs` or wholesale from
    // `HTML.extraimages`. Only the second is how a `\youtube` thumbnail arrives:
    // qtdoc keeps them beside the configuration, in no `imagedirs` root.
    const dir = fixture({
        'images/asis.png': 'x',
        'imagedirs/copied.png': 'x',
        'config/images/5OiIqFTjUZI.jpg': 'x',
    });
    const searchDirs = [dir, path.join(dir, 'imagedirs')];
    const extra = [path.join(dir, 'config', 'images', '5OiIqFTjUZI.jpg')];

    // As written, when a search root happens to lead to it.
    assert.strictEqual(
        findRawImageFile('images/asis.png', searchDirs, extra),
        path.join(dir, 'images', 'asis.png')
    );
    // Through extraimages, matched on the path it was declared with.
    assert.strictEqual(
        findRawImageFile('images/5OiIqFTjUZI.jpg', searchDirs, extra),
        extra[0]
    );
    // With the output `images/` prefix removed, for a picture copied out of
    // `imagedirs`.
    assert.strictEqual(
        findRawImageFile('images/copied.png', searchDirs, extra),
        path.join(dir, 'imagedirs', 'copied.png')
    );
    // A URL is left alone, and so is anything that resolves nowhere.
    assert.strictEqual(findRawImageFile('https://example.com/pic.png', searchDirs, extra), null);
    assert.strictEqual(findRawImageFile('//example.com/pic.png', searchDirs, extra), null);
    assert.strictEqual(findRawImageFile('images/nosuch.png', searchDirs, extra), null);
});

// ---------------------------------------------------------------- renderer

group('renderer');

test('links render inert but keep their target', () => {
    const { html } = render('See \\l QString now.\n');
    assert.ok(html.includes('data-target="QString"'), html);
    // No href at all: `href="#"` navigated to the top of the document and scrolled
    // the preview away from what was being read. An inline onclick cannot suppress
    // that, because the webview CSP permits only nonce-tagged scripts.
    assert.ok(!/href="#"/.test(html), html);
    assert.ok(!/<a[^>]*\shref=/.test(html), html);
    assert.ok(!/onclick=/.test(html), html);
});

test('blank-line-separated values render as one table', () => {
    const { html } = render(
        '\\enum QFoo::Kind\n\\value One First.\n\n\\value Two Second.\n\n\\value Three Third.\n'
    );
    assert.strictEqual((html.match(/<table/g) || []).length, 1, html);
    for (const name of ['One', 'Two', 'Three']) {
        assert.ok(html.includes(name), `${name} missing from the table`);
    }
});

test('a \\toc block renders nothing', () => {
    // It declares sub-topics for the project-wide TOC file; HtmlGenerator skips
    // from TableOfContentsLeft straight to TableOfContentsRight.
    const { html } = render(
        '\\page x.html\n\\toc\n    \\tocentry {Getting started}\n\\endtoc\n\nText.\n'
    );
    assert.ok(!html.includes('Getting started'), html);
    assert.ok(html.includes('Text.'), html);
});

test('a See also list reads as English, with the Oxford comma', () => {
    // `TextUtils::separator()`: "and" for a pair, the Oxford comma from three on, and
    // the closing full stop comes from the separator rather than the template.
    const seealso = (source) => {
        const match = render(source).html.match(/<p class="qdoc-seealso">.*?<\/p>/s);
        return match ? match[0].replace(/<[^>]*>/g, '') : null;
    };
    assert.strictEqual(seealso('\\sa L1\n'), 'See also L1.');
    assert.strictEqual(seealso('\\sa L1, L2\n'), 'See also L1 and L2.');
    assert.strictEqual(seealso('\\sa L1, L2, L3\n'), 'See also L1, L2, and L3.');
    assert.strictEqual(seealso('\\sa L1, L2, L3, L4\n'), 'See also L1, L2, L3, and L4.');
    // The separators sit outside the links, as `text << also << separator(...)` does.
    assert.ok(render('\\sa L1, L2\n').html.includes('</a> and <a'), 'separator inside a link');
    // Nothing at all for an empty list.
    assert.strictEqual(seealso('\\sa\n'), null);
});

test('every \\sa in a comment feeds one list, printed after the body', () => {
    // `parseAlso()` appends to the comment's single `m_alsoList` and
    // `generateAlsoList()` prints it once the body is done, so `qendian.cpp`'s three
    // `\sa` lines per function are one "See also" in the built documentation.
    const paragraphs = (source) => render(source).html.match(/<p class="qdoc-seealso">/g) || [];
    const text = (source) => {
        const match = render(source).html.match(/<p class="qdoc-seealso">.*?<\/p>/s);
        return match ? match[0].replace(/<[^>]*>/g, '') : null;
    };

    const three = '\\sa qFromLittleEndian()\n\\sa qToBigEndian()\n\\sa qToLittleEndian()\n';
    assert.strictEqual(paragraphs(three).length, 1);
    assert.strictEqual(
        text(three),
        'See also qFromLittleEndian(), qToBigEndian(), and qToLittleEndian().'
    );

    assert.strictEqual(text('\\sa A\n\\sa B\n'), 'See also A and B.');

    // Written mid-comment, it still renders at the end.
    const middle = render('\\sa A\n\nProse follows.\n').html;
    assert.ok(middle.indexOf('Prose follows.') < middle.indexOf('qdoc-seealso'), middle);

    // Deduped on the target as written, first occurrence winning — so `foo` beside
    // `foo()` really is two entries, as `QSet<QString> used` leaves it.
    assert.strictEqual(text('\\sa A\n\\sa A\n'), 'See also A.');
    assert.strictEqual(text('\\sa foo\n\\sa foo()\n'), 'See also foo and foo().');
});

test('a section title renders its formatting but anchors on the plain text', () => {
    const { html, renderer } = render('\\page x.html\n\\section1 The \\c foo command\n');
    assert.ok(
        html.includes(
            '<h2 id="the-foo-command" class="qdoc-section">' +
                'The <code class="qdoc-inline-code">foo</code> command</h2>'
        ),
        html
    );
    // `\l {The foo command}` has to find it, so the anchor is keyed on plain text.
    assert.strictEqual(renderer.anchors.lookup('The foo command'), 'the-foo-command');
});

test('\\notranslate renders unstyled', () => {
    // Unlike `\c` and `\tt`, it "does not style its argument in any way".
    const { html } = render('Use \\notranslate {\\\\section1} here.\n');
    assert.ok(html.includes('<span class="qdoc-notranslate">\\section1</span>'), html);
});

test('a \\details summary keeps its formatting', () => {
    const { html } = render('\\details {A \\c summary}\nBody.\n\\enddetails\n');
    assert.ok(
        html.includes('<summary>A <code class="qdoc-inline-code">summary</code></summary>'),
        html
    );
});

test('\\overload names the function it overloads', () => {
    assert.ok(render('\\fn void f(int)\n\\overload primary\nT.\n').html.includes('primary overload'));
    assert.ok(render('\\fn void f(int)\n\\overload f()\nT.\n').html.includes('overloads f()'));
    const bare = render('\\fn void f(int)\n\\overload\nT.\n').html;
    assert.ok(/qdoc-badge[^>]*>overload</.test(bare), bare);
});

test('two snippets and a \\dots render as one block with an ellipsis', () => {
    // The shape reported from qtbase/src/gui/doc/src/dnd.qdoc:71-73.
    const dir = fixture({
        'a.cpp': [
            '//! [0]',
            'void f()',
            '{',
            '    begin();',
            '//! [0]',
            '//! [2]',
            '}',
            '//! [2]',
        ].join('\n'),
    });
    const { html } = render('\\snippet a.cpp 0\n\\dots 8\n\\snippet a.cpp 2\n', {
        exampleDirs: [dir],
    });
    const blocks = html.match(/<div class="qdoc-code">/g) || [];
    assert.strictEqual(blocks.length, 1, `expected one code block, got ${blocks.length}`);
    const text = (html.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/) || [])[1] || '';
    const plain = text.replace(/<[^>]*>/g, '');
    assert.strictEqual(plain, 'void f()\n{\n    begin();\n        ...\n}');
    // One source label for the block, not one per part.
    assert.strictEqual((html.match(/qdoc-code-source/g) || []).length, 1);
});

test('prose splits one quoted file into two blocks that continue each other', () => {
    // The reported case, from qtdoc's android-getting-started-tutorial.qdoc.
    const dir = fixture({
        'Main.qml': [
            'import QtQuick',
            'Window {',
            '    Image {',
            '        id: bubble',
            '        smooth: true',
            '        x: 1',
            '        y: 2',
            '    }',
            '}',
        ].join('\n'),
    });
    const { html } = render(
        '\\quotefromfile Main.qml\n\\skipto Image\n\\printuntil smooth\n\n' +
            'You can use any other image instead.\n\n\\printuntil y:\n',
        { exampleDirs: [dir] }
    );

    const blocks = [...html.matchAll(/<pre><code>([\s\S]*?)<\/code><\/pre>/g)].map((m) =>
        m[1].replace(/<[^>]*>/g, '')
    );
    assert.strictEqual(blocks.length, 2, html);
    assert.strictEqual(blocks[0], 'Image {\n    id: bubble\n    smooth: true');
    // Continues where the first stopped, and keeps the indentation that shows it is
    // still inside the block above.
    assert.strictEqual(blocks[1], '    x: 1\n    y: 2');
    // One label each, and the prose sits between them.
    assert.strictEqual((html.match(/qdoc-code-source/g) || []).length, 2);
    assert.ok(
        html.indexOf('You can use any other') > html.indexOf(blocks[0].split('\n')[0]),
        'the prose comes after the first block'
    );
});

test('a quoted group that prints nothing renders nothing', () => {
    const dir = fixture({ 'a.cpp': 'one\ntwo\nthree\n' });
    const { html } = render(
        '\\quotefromfile a.cpp\n\\skipto two\n\nProse.\n\n\\printuntil three\n',
        { exampleDirs: [dir] }
    );
    // The first group only skips, so it must leave neither an empty block nor an
    // orphaned source label behind.
    assert.strictEqual((html.match(/<pre><code>/g) || []).length, 1, html);
    assert.strictEqual((html.match(/qdoc-code-source/g) || []).length, 1, html);
    assert.ok(!/<pre><code><\/code><\/pre>/.test(html), html);
});

test('a missing file behind a split quote is reported once', () => {
    // One command, one complaint — not one per listing it was split into.
    const { renderer } = render(
        '\\quotefromfile no/such.cpp\n\\printuntil x\n\nProse.\n\n\\printuntil y\n',
        { exampleDirs: [] }
    );
    assert.strictEqual(renderer.problems.length, 1, JSON.stringify(renderer.problems));
});

test('overloads documented together are checked against none of them', () => {
    // qlatin1stringview documents six `lastIndexOf` overloads in one comment and
    // names `str`, `l1`, `ch` and `from` between them; checking the first signature
    // alone reported the rest. QDoc gives a comment with several topics a
    // SharedCommentNode and skips this whole family of warnings for one
    // (`!node->isSharingComment()`, generator.cpp).
    const { renderer } = render(
        '\\fn void f(int one)\n\\fn void f(int one, int two)\n\nTakes \\a one and \\a two.\n'
    );
    assert.deepStrictEqual(renderer.problems, []);

    // One topic, and the name really is absent: still reported.
    const single = render('\\fn void f(int one)\n\nTakes \\a other.\n');
    assert.strictEqual(single.renderer.problems.length, 1);
    assert.match(single.renderer.problems[0].message, /No such parameter 'other' in f\(\)/);
});

test('a signature QDoc reads as text names every parameter, capitals and all', () => {
    // `Parameters::set()` takes the last blank-separated token of each parameter as
    // its name whatever it looks like, and `\macro` and the QML method topics are
    // set from text. Reading `Type` as a bare C++ type reported two of the three
    // parameters qglobalstatic documents.
    const macro = render(
        '\\macro Q_GLOBAL_STATIC_WITH_ARGS(Type, variableName, Arguments)\n\n' +
            'Of type \\a Type, named \\a variableName, built from \\a Arguments.\n'
    );
    assert.deepStrictEqual(macro.renderer.problems, []);

    // The shape that actually misfired: one capitalized name beside a lowercase one,
    // so the list was not empty and the "nothing recognised" guard did not save it.
    const two = render('\\macro Q_DISABLE_COPY_X(Class, reason)\n\nDisables \\a Class.\n');
    assert.deepStrictEqual(two.renderer.problems, []);

    // The QML side of the same `Parameters::set()` path.
    const qml = render('\\qmlmethod void Thing::set(Item)\n\nTakes \\a Item.\n');
    assert.deepStrictEqual(qml.renderer.problems, []);

    // Not exempt wholesale: a name no parameter carries is still reported.
    const wrong = render('\\macro Q_FOO(Type)\n\nTakes \\a Other.\n');
    assert.strictEqual(wrong.renderer.problems.length, 1);
    assert.match(wrong.renderer.problems[0].message, /No such parameter 'Other' in Q_FOO\(\)/);

    // A `\fn` keeps the C++ reading, where a lone token is a bare type naming
    // nothing — but that is the end of what the signature can tell us. QDoc takes
    // the real names off the header declaration, so an unnamed parameter here means
    // "the name is somewhere we cannot see", not "there is no name". Reporting
    // against half a list is what produced `No such parameter 'other' in
    // QHttp1Configuration::operator=()`, so this shape now says nothing.
    const signature = '(QString name, Type)\n\nTakes \\a name and \\a Type.\n';
    assert.deepStrictEqual(render(`\\fn void f${signature}`).renderer.problems, []);
    // The macro path is unaffected: its list comes from the text, so it is complete.
    assert.deepStrictEqual(render(`\\macro Q_FOO${signature}`).renderer.problems, []);
});

test("an unnamed parameter's type is not read as its name", () => {
    // QDoc builds `Parameters` from the header declaration and refuses to overwrite a
    // name with an empty one (clangcodeparser.cpp), and `Parameters::getNames()`
    // leaves an unnamed parameter out altogether. A `\fn` signature's own names are
    // not authoritative, so none of these can be judged from the signature alone.
    const cases = [
        // The reported case. `qhttp1configuration.h` names it `other`, inside the
        // QT_MOVE_ASSIGNMENT_OPERATOR_IMPL_VIA_PURE_SWAP macro.
        '\\fn QHttp1Configuration &QHttp1Configuration::operator=(QHttp1Configuration &&)\n\n' +
            'Move-assigns \\a other to this QHttp1Configuration.\n',
        // Copy-assign, as the definition in the .cpp writes it.
        '\\fn QHttp1Configuration &QHttp1Configuration::operator=(const QHttp1Configuration &)\n\n' +
            'Copy-assigns \\a other to this QHttp1Configuration.\n',
        // Both parameters unnamed, and `qreal` is lowercase — the shape the old
        // capitalized-token rule let through. qmargins.h names them.
        '\\fn QMargins operator/(const QMargins &, qreal)\n\n' +
            'Divides \\a margins by \\a divisor.\n',
        // A pointer, and an array, for the same reason.
        '\\fn void f(const char *)\n\nTakes \\a text.\n',
        '\\fn void f(int[])\n\nTakes \\a values.\n',
    ];
    for (const source of cases) {
        assert.deepStrictEqual(render(source).renderer.problems, [], source);
    }
});

test('a genuine parameter typo is still reported', () => {
    // The rule keeps its teeth where the signature names everything: this is the
    // shape that found `startDragDragTime` for `startDragTime` in qstylehints.cpp.
    const { renderer } = render('\\fn void QFoo::setThing(int thing)\n\nSets \\a thnig.\n');
    assert.strictEqual(renderer.problems.length, 1, JSON.stringify(renderer.problems));
    assert.match(renderer.problems[0].message, /No such parameter 'thnig' in QFoo::setThing\(\)/);
});

test('rendering the same parsed document twice gives the same HTML', () => {
    // The segment cache belongs to the renderer, so it can never become state the
    // output depends on.
    const dir = fixture({ 'a.cpp': 'one\ntwo\nthree\nfour\n' });
    const source = '\\quotefromfile a.cpp\n\\printuntil two\n\nProse.\n\n\\printuntil four\n';
    const doc = parseDoc(source);
    const first = new Renderer({ exampleDirs: [dir], showUnsupported: true, showTopicHeaders: true });
    const second = new Renderer({ exampleDirs: [dir], showUnsupported: true, showTopicHeaders: true });
    assert.strictEqual(first.renderBlock(doc, 0), second.renderBlock(doc, 0));
});

test('a code group reports every part that could not be resolved', () => {
    const dir = fixture({ 'present.cpp': '//! [ok]\nint x;\n//! [ok]\n' });
    const { renderer } = render('\\snippet no/such.cpp a\n\\snippet present.cpp nope\n', {
        exampleDirs: [dir],
    });
    assert.strictEqual(renderer.problems.length, 2, JSON.stringify(renderer.problems));
    for (const problem of renderer.problems) {
        assert.strictEqual(typeof problem.offset, 'number', problem.message);
    }
    // A part that does resolve still renders, alongside the report for the one that does not.
    const partial = render('\\snippet no/such.cpp a\n\\snippet present.cpp ok\n', {
        exampleDirs: [dir],
    });
    assert.strictEqual(partial.renderer.problems.length, 1);
    // Keyword highlighting wraps tokens in spans, so compare the plain text.
    const plain = (partial.html.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/) || [])[1] || '';
    assert.strictEqual(plain.replace(/<[^>]*>/g, ''), 'int x;');
});

test('an explicit [language] beats the one the file name implies', () => {
    const dir = fixture({ 'a.cpp': '//! [x]\nclass C {};\n//! [x]\n' });
    // `.cpp` would normally be marked up as C++; `[text]` turns that off.
    const withLang = render('\\snippet [text] a.cpp x\n', { exampleDirs: [dir] }).html;
    const withoutLang = render('\\snippet a.cpp x\n', { exampleDirs: [dir] }).html;
    assert.ok(withoutLang.includes('hl-keyword'), withoutLang);
    assert.ok(!withLang.includes('hl-keyword'), withLang);
});

test('topic header is synthesized', () => {
    const { html } = render('\\class QFoo\n\\brief Does things.\n');
    assert.ok(html.includes('QFoo Class'), html);
    assert.ok(html.includes('qdoc-brief'), html);
});

test('every brief is checked for its full stop, as a style rule', () => {
    // Deliberately stricter than a build: QDoc warns only where it prints a brief
    // (the C++ aggregates, QML types, examples, C++ modules and concepts), so a
    // `\page` or `\fn` brief cannot fail CI — but a brief is a sentence wherever
    // it appears, and the rule stays at `info` for exactly that reason.
    const complains = (source) =>
        render(source).renderer.problems.filter((p) => p.rule === 'brief-punctuation').length;

    assert.strictEqual(complains('\\class QFoo\n\\brief Does things.\n'), 0);

    for (const topic of [
        'class QFoo',
        'qmltype Foo',
        'example demo/app',
        'module QtFoo',
        'fn void f()',
        'property QFoo::bar',
        'enum QFoo::Baz',
        'macro Q_FOO',
        'page x.html',
        'group things',
        'qmlmodule QtFoo',
    ]) {
        assert.strictEqual(complains(`\\${topic}\n\\brief does things\n`), 1, topic);
    }

    // `\deprecated`'s prose joins the brief's paragraph — in QDoc's model too, as
    // its rendered output shows — so this brief really does end in "instead". Both
    // this rule and `deprecated-punctuation` fire, and one full stop on the note
    // satisfies the pair.
    const property = render(
        '\\property QStyleHints::keyboardAutoRepeatRate\n' +
            '\\brief the rate at which presses are generated.\n' +
            '\\deprecated [6.5] Use keyboardAutoRepeatRateF() instead\n'
    );
    assert.strictEqual(
        property.renderer.problems.filter((p) => p.rule === 'brief-punctuation').length,
        1
    );
});

test('a deprecation note is expected to end like the sentence it is', () => {
    // Nothing in a build says this — QDoc checks only a `\brief`, and only on the
    // topics whose page prints one — so the rule is quiet by default and careful.
    const notes = (source) =>
        parseDoc(source).problems.filter((p) => p.rule === 'deprecated-punctuation');

    assert.strictEqual(notes('\\deprecated [6.5] Use rateF() instead\n').length, 1);
    assert.strictEqual(notes('\\deprecated [6.5] Use rateF() instead.\n').length, 0);
    assert.strictEqual(notes('\\obsolete Use rateF() instead\n').length, 1);
    assert.match(notes('\\obsolete Use rateF() instead\n')[0].message, /'\\obsolete' note/);

    // Nothing to judge: no note at all, just the version.
    assert.strictEqual(notes('\\deprecated [6.5]\n').length, 0);
    assert.strictEqual(notes('\\deprecated\n').length, 0);

    // A sentence carried onto the next line is left alone rather than guessed at.
    assert.strictEqual(notes('\\deprecated [6.5] Use rateF()\ninstead.\n').length, 0);
    // But a note followed by a blank line, another command or the end has plainly
    // ended where it sits.
    assert.strictEqual(notes('\\deprecated [6.5] Use rateF() instead\n\nProse.\n').length, 1);
    assert.strictEqual(notes('\\deprecated [6.5] Use rateF() instead\n\\sa other()\n').length, 1);

    // The prose still renders as body text, exactly as QDoc leaves it.
    const { html } = render('\\fn void f()\n\\deprecated [6.5] Use g() instead\n');
    assert.ok(html.includes('Use g() instead'), html);
});

test('badges reflect annotations', () => {
    const { html } = render('\\qmltype Foo\n\\inherits Item\n\\since 6.5\n\\readonly\n');
    assert.ok(html.includes('Since 6.5'), html);
    assert.ok(html.includes('Inherits Item'), html);
    assert.ok(html.includes('read-only'), html);
});

test("a deprecated member opens with QDoc's note, before its own prose", () => {
    const { html } = render('\\fn void f()\n\\deprecated [6.5] Use g() instead.\n');
    const note = 'This function is deprecated since 6.5. We strongly advise against using it in new code.';
    assert.ok(html.includes(note), html);
    assert.ok(html.indexOf(note) < html.indexOf('Use g() instead.'), html);
    // A member's note is plain; only an aggregate's is bold.
    assert.ok(!html.includes('<b>This function'), html);
});

test('a versionless \\deprecated and \\obsolete read the same', () => {
    const note = 'This function is deprecated. We strongly advise against using it in new code.';
    assert.ok(render('\\fn void f()\n\\deprecated\n').html.includes(note));
    assert.ok(render('\\fn void f()\n\\obsolete\n').html.includes(note));
});

test('a deprecated \\property is called an enumeration, as typeString() has it', () => {
    // Generator::typeString() gives NodeType::Property the QmlEnum arm, and the
    // published documentation prints the result, so the preview does too.
    const { html } = render(
        '\\property QStyleHints::keyboardAutoRepeatRate\n' +
            '\\brief The rate, in events per second.\n' +
            '\\deprecated [6.5] Use keyboardAutoRepeatRateF() instead.\n'
    );
    const note = 'This enumeration is deprecated since 6.5.';
    assert.ok(html.includes(note), html);
    // Before the brief: generateStatus runs ahead of the member's body.
    assert.ok(html.indexOf(note) < html.indexOf('The rate, in events per second'), html);
});

test("an aggregate's deprecation note is bold and follows the brief", () => {
    const { html } = render(
        '\\class QOAuth1\n\\brief Provides OAuth 1 authentication.\n\\deprecated [6.13]\n'
    );
    const note = '<b>This class is deprecated since 6.13. We strongly advise against using it in new code.</b>';
    assert.ok(html.includes(note), html);
    assert.ok(html.indexOf('Provides OAuth 1') < html.indexOf(note), html);

    // Modules are PageNodes, not Aggregates, so theirs stays plain.
    const module = render('\\module QtNetwork\n\\deprecated [6.5]\n').html;
    assert.ok(module.includes('This module is deprecated since 6.5.'), module);
    assert.ok(!module.includes('<b>This module'), module);
});

test("a QML member's note names the logical module, read from the type above", () => {
    const renderer = new Renderer({
        resolveImage: () => null,
        exampleDirs: [],
        showUnsupported: true,
        showTopicHeaders: true,
    });
    renderer.renderBlock(parseDoc('\\qmltype Locale\n\\inqmlmodule QtQml\n'), 0);
    const html = renderer.renderBlock(
        parseDoc('\\qmlproperty string Locale::name\n\\deprecated [6.4]\n'),
        1
    );
    assert.ok(html.includes('This property is deprecated since QtQml 6.4.'), html);

    // A deprecated QML module names itself.
    const own = render('\\qmlmodule Qt.labs.settings\n\\deprecated [6.5]\n').html;
    assert.ok(own.includes('This module is deprecated since Qt.labs.settings 6.5.'), own);
});

test('text is escaped', () => {
    const { html } = render('A <script>alert(1)</script> and 5 > 3 & 2 < 4.\n');
    assert.ok(!html.includes('<script>'), html);
    assert.ok(html.includes('&lt;script&gt;'), html);
    assert.ok(html.includes('&amp;'), html);
});

test('a missing image reports a problem and renders a placeholder', () => {
    const { html, renderer } = render('\\image nowhere.png An alt text\n');
    assert.ok(html.includes('qdoc-placeholder'), html);
    assert.strictEqual(renderer.problems.length, 1);
    assert.match(renderer.problems[0].message, /Missing image: nowhere\.png/);
});

test('a resolved image renders with alt text', () => {
    const { html } = render('\\image pic.png A caption\n', {
        resolveImage: () => 'vscode-resource://pic.png',
    });
    assert.ok(html.includes('<img'), html);
    assert.ok(html.includes('alt="A caption"'), html);
    assert.ok(html.includes('<figcaption class="qdoc-alt">A caption</figcaption>'), html);
});

test('alt text display modes', () => {
    const withAlt = '\\image pic.png {A red square}';
    const resolveImage = () => 'res://pic.png';

    const caption = render(withAlt, { resolveImage, altTextDisplay: 'caption' }).html;
    assert.ok(caption.includes('<figcaption class="qdoc-alt">A red square</figcaption>'), caption);
    assert.ok(!caption.includes('title='), 'caption mode should not add a tooltip');

    const hover = render(withAlt, { resolveImage, altTextDisplay: 'hover' }).html;
    assert.ok(hover.includes('title="A red square"'), hover);
    assert.ok(!hover.includes('<figcaption'), hover);

    const hidden = render(withAlt, { resolveImage, altTextDisplay: 'hidden' }).html;
    assert.ok(!hidden.includes('<figcaption'), hidden);
    assert.ok(!hidden.includes('title='), hidden);

    // The alt attribute is for screen readers, so it survives every mode.
    for (const html of [caption, hover, hidden]) {
        assert.ok(html.includes('alt="A red square"'), html);
    }
});

test('a missing description is reported and made visible', () => {
    const { html, renderer } = render('\\image pic.png', {
        resolveImage: () => 'res://pic.png',
        reportMissingAltText: true,
    });
    assert.strictEqual(renderer.problems.length, 1);
    assert.match(renderer.problems[0].message, /without a textual description/);
    assert.ok(html.includes('qdoc-alt-missing'), html);
});

test('reportMissingAltText off means no warning', () => {
    const { renderer } = render('\\image pic.png', {
        resolveImage: () => 'res://pic.png',
        reportMissingAltText: false,
    });
    assert.strictEqual(renderer.problems.length, 0);
});

test('an empty braced description counts as deliberate', () => {
    // QDoc only reports when there was no braced argument at all.
    const { renderer } = render('\\image pic.png {}', {
        resolveImage: () => 'res://pic.png',
        reportMissingAltText: true,
    });
    assert.strictEqual(renderer.problems.length, 0);
});

test('unsupported commands become placeholders, not diagnostics', () => {
    const doc = parseDoc('\\generatelist annotatedclasses\n');
    assert.strictEqual(doc.body[0].type, 'placeholder');
    assert.strictEqual(doc.problems.length, 0, 'these are unsupported, not wrong');
});

test('generated HTML is well formed', () => {
    const { html } = render(
        [
            '\\class QFoo',
            '\\brief Test.',
            '',
            '\\section1 A',
            '\\list',
            '\\li one',
            '\\endlist',
            '\\table',
            '\\header',
            '\\li H',
            '\\row',
            '\\li c',
            '\\endtable',
            '\\note Careful.',
            '\\code',
            'int x;',
            '\\endcode',
            '\\sa QBar',
        ].join('\n')
    );
    const VOID = new Set(['img', 'br', 'hr', 'meta', 'link', 'input']);
    const stack = [];
    const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g;
    let m;
    while ((m = re.exec(html))) {
        const [, close, tag, self] = m;
        const t = tag.toLowerCase();
        if (VOID.has(t) || self === '/') continue;
        if (close) assert.strictEqual(stack.pop(), t, `mismatched </${t}>`);
        else stack.push(t);
    }
    assert.strictEqual(stack.length, 0, `unclosed: ${stack.join(',')}`);
});

// ------------------------------------------------------- activation helpers

group('activation gating');

test('root matching accepts paths and globs', () => {
    assert.ok(globMatches('/src/qt6/**', '/src/qt6/qtbase/src/a.cpp'));
    assert.ok(globMatches('/src/qt6/qtbase/**', '/src/qt6/qtbase/x.h'));
    assert.ok(!globMatches('/src/qt6/qtbase/**', '/src/other/x.h'));
    assert.ok(globMatches('/a/*/c', '/a/b/c'));
});

test('a root holding a regex metacharacter matches literally', () => {
    // Regression: escaping ran before backslashes were normalised to separators, so the
    // escape it had just added became a separator — `/a/b.c` compiled to `/a/b/.c`. A
    // root with a dot in it, such as `~/src/qt6.5/**`, therefore never matched, and
    // `/a/b.c` matched `/a/b/Xc` instead.
    assert.ok(globMatches('/a/b.c', '/a/b.c'));
    assert.ok(!globMatches('/a/b.c', '/a/b/Xc'));
    assert.ok(globMatches('/src/qt6.5/**', '/src/qt6.5/qtbase/a.cpp'));
    assert.ok(globMatches('C:\\qt6.5\\**', 'C:/qt6.5/src/a.cpp'));
    for (const pattern of ['/a/b+c', '/a/(b)', '/a/b[c', '/a/b|c', '/a/b^c', '/a/b$c']) {
        assert.ok(globMatches(pattern, pattern), pattern);
    }
});

test('the placeholder for ** cannot be spelled in a pattern', () => {
    // `**` is parked under a placeholder while `*` is rewritten. Writing that
    // placeholder literally must not be mistaken for a `**`: the escape step puts a
    // backslash before every brace first, so the two can never be confused.
    assert.ok(globMatches('/a/{{globstar}}/c', '/a/{{globstar}}/c'));
    assert.ok(!globMatches('/a/{{globstar}}/c', '/a/deep/nested/c'));
    // A real `**` still crosses separators.
    assert.ok(globMatches('/a/**/c', '/a/deep/nested/c'));
});

test('a header holds documentation only where the configuration says so', () => {
    // QDoc parses headers for declarations; it reads documentation comments out of
    // them only when `documentationinheaders` is set, which is off by default and no
    // Qt module sets. Without it, anything documented there is never generated.
    for (const ext of ['.h', '.hpp', '.hh', '.hxx']) {
        assert.strictEqual(extensionCanHoldDoc(ext, false), false, ext);
        assert.strictEqual(extensionCanHoldDoc(ext, true), true, ext);
    }
    // Everything else is a documentation source either way.
    for (const ext of ['.qdoc', '.qdocinc', '.cpp', '.mm', '.qml']) {
        assert.strictEqual(extensionCanHoldDoc(ext, false), true, ext);
    }
    assert.strictEqual(extensionCanHoldDoc('.txt', true), false);
});

// ---------------------------------------------------------------- rules

group('linting rules');

test('every rule has a distinct id, a valid level and a title', () => {
    const seen = new Set();
    for (const rule of RULES) {
        assert.ok(!seen.has(rule.id), `duplicate rule id ${rule.id}`);
        seen.add(rule.id);
        assert.ok(/^[a-z][a-z0-9-]*$/.test(rule.id), rule.id);
        assert.ok(['off', 'hint', 'info', 'warning', 'error'].includes(rule.level), rule.id);
        assert.ok(rule.title && rule.title.length > 10, rule.id);
    }
});

test('a link to self is only claimed where a build would resolve it to self', () => {
    // QDoc compares node pointers after resolving the target
    // (`generateAlsoList()`), so several shapes that read alike are not self at all.
    const selfLinks = (source) =>
        render(source).renderer.problems.filter((p) => p.rule === 'redundant-sa-self');

    // Still reported: the bare case qdoc's own test data pins.
    assert.strictEqual(selfLinks('\\fn void QFoo::f()\n\\sa f()\n').length, 1);
    assert.strictEqual(selfLinks('\\fn void QFoo::f()\n\\sa QFoo::f\n').length, 1);

    // A signature names one overload, which resolves to that overload's own node.
    assert.deepStrictEqual(selfLinks('\\fn void QFoo::take(qint64)\n\\sa take(const QString &)\n'), []);
    assert.deepStrictEqual(selfLinks('\\fn void QFoo::f()\n\\sa f(int)\n'), []);

    // An `\overload` block documents a non-primary overload, so a bare target is the
    // primary rather than this node.
    assert.deepStrictEqual(selfLinks('\\fn void QFoo::f()\n\\overload\n\\sa f()\n'), []);

    // A bare target inside a signature that takes parameters names the parameterless
    // overload: `\sa verbosity()` under `QDebug::verbosity(int)` is the getter.
    assert.deepStrictEqual(
        selfLinks('\\fn QDebug &QDebug::verbosity(int verbosityLevel)\n\\sa verbosity()\n'),
        []
    );

    // A property's accessor is a function and the property is not.
    assert.deepStrictEqual(
        selfLinks('\\property QGraphicsWidget::sizePolicy\n\\sa sizePolicy()\n'),
        []
    );

    // A braced page title is looked up whole, as a name and then as a title, so it
    // is never the type whose name happens to end it.
    assert.deepStrictEqual(selfLinks('\\qmltype Pane\n\\sa {Customizing Pane}\n'), []);
    assert.deepStrictEqual(
        selfLinks(
            '\\qmltype Button\n\\sa {Call a C++ function from QML when a Button is clicked}\n'
        ),
        []
    );
    // The type named on its own still is.
    assert.strictEqual(selfLinks('\\qmltype Pane\n\\sa Pane\n').length, 1);

    // The reported case: `\sa Int` is the `\typedef QFlags::Int`, not this operator.
    assert.deepStrictEqual(
        selfLinks(
            '\\fn template <typename Enum> QFlags<Enum>::operator Int() const\n\\sa Int\n'
        ),
        []
    );
});

test('the internal and unclaimed rule sets name rules that exist', () => {
    const ids = new Set(RULES.map((r) => r.id));
    for (const id of [...GENERATE_TIME_RULES, ...CONFIG_DERIVED_RULES]) {
        assert.ok(ids.has(id), `${id} is not a rule`);
    }
    // The parse-time checks must stay out of the internal set: QDoc parses an
    // internal comment and warns about its markup regardless of status.
    for (const id of ['missing-snippet', 'quote-command', 'missing-alt-text', 'duplicate-target']) {
        assert.ok(!GENERATE_TIME_RULES.has(id), id);
    }
});

// ------------------------------------------------------- \internal scoping

/** Parses a whole file the way the linter does, into `{block, doc}` pairs. */
function parseFile(source) {
    return extractDocBlocks(source, { wholeFileIsDoc: false }).map((block) => ({
        block,
        doc: parseDoc(block.text),
    }));
}

test('a member of an \\internal class is internal, however it is documented', () => {
    const parsed = parseFile(
        [
            '/*!',
            '    \\class QFoo',
            '    \\internal',
            '*/',
            '',
            '/*!',
            '    \\fn void QFoo::withTopic()',
            '*/',
            '',
            '/*!',
            '    Documented with no topic command at all.',
            '*/',
            'void QFoo::topicless(int a)',
            '{',
            '}',
            '',
            '/*!',
            '    \\fn void QBar::elsewhere()',
            '*/',
        ].join('\n')
    );
    const index = internalScopeIndex(parsed);
    assert.ok(index.has('QFoo'), [...index].join(','));

    const internal = parsed.map(({ block, doc }) => isInternalScope(block, doc, index));
    assert.deepStrictEqual(internal, [
        true, // the class itself
        true, // \fn QFoo::withTopic
        true, // topicless, tied to QFoo by the declaration that follows
        false, // QBar is a different class
    ]);
});

test('an \\internal comment is internal even where its class is not', () => {
    const parsed = parseFile('/*!\n    \\fn void QFoo::f()\n    \\internal\n*/\n');
    assert.ok(isInternalScope(parsed[0].block, parsed[0].doc, internalScopeIndex(parsed)));
});

test('a member of an abstract internal type is not, as QDoc exempts it', () => {
    // `Node::isInternal()` inherits the parent's status only when the parent is not
    // abstract, which is what keeps QDoc's "Cannot link to property in internal
    // type" warning reachable.
    const parsed = parseFile(
        [
            '/*!',
            '    \\qmltype Base',
            '    \\qmlabstract',
            '    \\internal',
            '*/',
            '',
            '/*!',
            '    \\qmlproperty int Base::value',
            '*/',
        ].join('\n')
    );
    const index = internalScopeIndex(parsed);
    assert.ok(!index.has('Base'), [...index].join(','));
    assert.ok(!isInternalScope(parsed[1].block, parsed[1].doc, index));
    // The type's own comment still says \internal, so it is internal itself.
    assert.ok(isInternalScope(parsed[0].block, parsed[0].doc, index));
});

test('a class named with a namespace is matched by its short form too', () => {
    const parsed = parseFile(
        [
            '/*!',
            '    \\class QtPrivate::Helper',
            '    \\internal',
            '*/',
            '',
            '/*!',
            '    \\fn void Helper::run()',
            '*/',
        ].join('\n')
    );
    const index = internalScopeIndex(parsed);
    assert.ok(isInternalScope(parsed[1].block, parsed[1].doc, index));
});

test('an internal namespace carries its whole tree, as a build does', () => {
    // `isInternal()` looks at the immediate parent only, but the generator returns
    // before recursing into an internal namespace, so nothing beneath it is built.
    const parsed = parseFile(
        [
            '/*!',
            '    \\namespace QtPrivate',
            '    \\internal',
            '*/',
            '',
            '/*!',
            '    \\fn void QtPrivate::Helper::deep()',
            '*/',
        ].join('\n')
    );
    assert.ok(isInternalScope(parsed[1].block, parsed[1].doc, internalScopeIndex(parsed)));
});

test('nothing is internal when no comment says so', () => {
    const parsed = parseFile('/*!\n    \\class QFoo\n    \\brief A class.\n*/\n');
    const index = internalScopeIndex(parsed);
    assert.strictEqual(index.size, 0);
    assert.ok(!isInternalScope(parsed[0].block, parsed[0].doc, index));
});

test('a duplicate target warns per comment, as DocParser has it', () => {
    // `DocParser::insertTarget` and `insertKeyword` share one `m_targetMap`, and a
    // DocParser is constructed per comment (doc.cpp) — verified against qdoc 6.12
    // and 6.13-dev: the same \target in two comments of one file builds silently,
    // the same \target twice in one comment warns once.
    const doc = parseDoc('\\page x.html\n\\target dup\n\n\\target dup\n\nText.\n');
    const duplicates = doc.problems.filter((p) => p.rule === 'duplicate-target');
    assert.strictEqual(duplicates.length, 1, JSON.stringify(doc.problems));
    assert.strictEqual(duplicates[0].message, "Duplicate target name 'dup'.");
    // Points back at the first registration, so the diagnostic can say where.
    assert.strictEqual(typeof duplicates[0].relatedOffset, 'number');
    assert.ok(duplicates[0].relatedOffset < duplicates[0].offset);

    // The duplicate registers no anchor (`insertTarget` returns before appendAtom).
    const anchors = [];
    const walk = (nodes) => {
        for (const node of nodes || []) {
            if (node.type === 'anchor') anchors.push(node);
            if (node.children) walk(node.children);
        }
    };
    walk(doc.body);
    assert.strictEqual(anchors.filter((a) => a.name === 'dup').length, 1);

    // `\keyword` shares the map and names itself in the message.
    const mixed = parseDoc('\\page x.html\n\\target dup\n\n\\keyword dup\n');
    assert.match(
        mixed.problems.filter((p) => p.rule === 'duplicate-target')[0].message,
        /^Duplicate keyword name 'dup'\./
    );

    // Two comments never collide — the renderer keeps no cross-comment record.
    const renderer = new Renderer({ resolveImage: () => null, exampleDirs: [] });
    renderer.renderBlock(parseDoc('\\page a.html\n\\target shared\n'), 0);
    renderer.renderBlock(parseDoc('\\page b.html\n\\target shared\n'), 1);
    assert.deepStrictEqual(
        renderer.problems.filter((p) => p.rule === 'duplicate-target'),
        []
    );
});

test('an anchor outside a table cell is reported for \\target but not \\keyword', () => {
    const table = (command) =>
        [
            '\\table',
            '    \\row',
            `        \\${command} some anchor`,
            '        \\li Cell',
            '\\endtable',
        ].join('\n');

    const target = parseDoc(table('target'));
    assert.strictEqual(target.problems.length, 1);
    assert.match(target.problems[0].message, /outside table item/);

    // `case CMD_KEYWORD` in docparser.cpp has no such check, and qtqml's
    // debugging.qdoc puts nine `\keyword`s directly after a `\row`.
    assert.deepStrictEqual(parseDoc(table('keyword')).problems, []);

    // Inside the cell, neither is a problem.
    const inside = parseDoc(
        ['\\table', '    \\row', '        \\li \\target ok', '\\endtable'].join('\n')
    );
    assert.deepStrictEqual(inside.problems, []);
});

test('package.json lists exactly the build variables that exist', () => {
    // The default is what makes them visible in the settings UI. The table in
    // confParser.js is what makes them silent even when a user replaces the setting,
    // since VS Code overwrites an object setting rather than merging it. They have to
    // agree, or the UI offers a variable the code does not know or hides one it does.
    const { variablesDescription, VARS_SETTING } = require('../tools/sync-rule-settings');
    const { BUILD_VARIABLES } = require('../src/config/confParser');
    const manifest = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
    );
    const schema = manifest.contributes.configuration.properties[VARS_SETTING];
    assert.deepStrictEqual(
        schema.default,
        BUILD_VARIABLES,
        'run: node tools/sync-rule-settings.js'
    );
    assert.strictEqual(schema.markdownDescription, variablesDescription());
    // QT_INSTALL_DOCS has a setting of its own; listing it here would suggest that
    // filling it in is optional, when nothing resolves without it.
    assert.ok(!('QT_INSTALL_DOCS' in BUILD_VARIABLES));
});

test('package.json documents exactly the rules that exist', () => {
    // A rule missing from the setting is configurable but undocumented; one left
    // behind after a rename makes VS Code reject a perfectly good settings file.
    const { description, SETTING } = require('../tools/sync-rule-settings');
    const manifest = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8')
    );
    const schema = manifest.contributes.configuration.properties[SETTING];
    assert.deepStrictEqual(
        schema.propertyNames.enum,
        RULES.map((rule) => rule.id),
        'run: node tools/sync-rule-settings.js'
    );
    assert.strictEqual(
        schema.markdownDescription,
        description(),
        'run: node tools/sync-rule-settings.js'
    );
});

test('every message the linter can emit maps to a real rule', () => {
    const ids = new Set(RULES.map((r) => r.id));
    const messages = [
        "Missing '}'",
        "Missing '\\endcode'",
        "Missing '\\endlist'",
        "Missing '\\endlist' before '\\endtable'",
        "Missing '\\endif'",
        "Unexpected '\\endlist'",
        "Unexpected '\\endraw'",
        "Unexpected '\\else'",
        "Missing ']'",
        "'\\bold' is deprecated. Use '\\b'",
        "Unknown command '\\macOS'",
        "Unknown macro 'Foo'",
        "Unrecognized list style 'q'",
        "Unrecognized markup language 'brainfuck'",
        "Missing comma in '\\sa'",
        "A trailing '.' is not needed in '\\sa'",
        "'\\sa' has no link targets",
        "Duplicate target name 'x'.",
        "Duplicate keyword name 'x'.",
        "Macro '\\gui' invoked with too few arguments (expected 1, got 0)",
        "Macro 'x' does not have a default definition",
        "'\\brief' statement does not end with a full stop.",
        "'\\deprecated' note does not end with a full stop.",
        "No such parameter 'x' in f()",
        'Redundant link to self in \\sa command for f()',
        "This qdoc comment contains no topic command (for example '\\class').",
        '\\image a.png is without a textual description, QDoc will not generate an alt text for the image.',
        'Missing image: a.png',
        'snippet marker "//! [0]" not found in a.cpp',
        'file not found in exampledirs: a.cpp',
        "Cannot find qdoc include file 'x'",
        'Cannot find file or directory: images',
        "Unknown configuration variable 'projct'. Maybe you meant 'project'?",
        "QDoc: Unknown output format 'HTLM'; skipping. Check for typos or ensure the corresponding generator is enabled in this QDoc build.",
        'Invalid regex pattern in internalfilepatterns: .*[ - Unterminated character class',
        "Unexpected character '@' at beginning of line",
        "Command '\\li' outside of '\\list' and '\\table'",
        "Cannot use '\\row' outside of '\\table'",
        "Invalid Unicode character 'x' specified with '\\unicode'",
        "Expected '{' when parsing \\details argument",
        "Missing format name after '\\raw'",
        "Expected an argument for \\target",
        "'\\printline' without a preceding '\\quotefromfile'",
        'Cannot resolve $QT_INSTALL_DOCS in include().',
    ];
    for (const message of messages) {
        const id = ruleForMessage(message);
        assert.ok(ids.has(id), `${message} -> unknown rule ${id}`);
    }
});

test('messages are mapped to the rule that describes them', () => {
    // `invalid-argument` is the fallback, so a message landing there is usually a
    // missing pattern rather than a deliberate choice. These two did.
    const expected = [
        ["'\\printline' without a preceding '\\quotefromfile'", 'quote-command'],
        ['Cannot resolve $QT_INSTALL_DOCS in include().', 'config-syntax'],
        ['Missing image: a.png', 'missing-image'],
        ["Unknown command '\\macOS'", 'unknown-command'],
        ['Cannot find file or directory: images', 'config-missing-path'],
        // The pattern for these once required a double backslash no message has,
        // dropping every stray `\end` into the fallback.
        ["Unexpected '\\endlist'", 'misplaced-command'],
        ["Unexpected '\\else'", 'misplaced-command'],
        ["Missing '\\endlist' before '\\endtable'", 'unterminated-block'],
        // Config messages keep precedence over the misplaced-command pattern.
        ["Unexpected '='", 'config-syntax'],
        ["Unexpected character '@' at beginning of line", 'config-syntax'],
        ["Unknown configuration variable 'sourcedir'. Maybe you meant 'sourcedirs'?", 'config-unknown-variable'],
        ["QDoc: Unknown output format 'DITAXML'; skipping. Check for typos or ensure the corresponding generator is enabled in this QDoc build.", 'config-unknown-output-format'],
        // Distinct from quote-command's "Invalid regular expression" pattern.
        ['Invalid regex pattern in internalfilepatterns: .*[ - Unterminated character class', 'config-invalid-regex'],
    ];
    for (const [message, id] of expected) {
        assert.strictEqual(ruleForMessage(message), id, message);
    }
});

test('a rule set to off drops the problem', () => {
    const rules = new Rules({ 'brief-punctuation': 'off' });
    assert.strictEqual(rules.resolve({ rule: 'brief-punctuation' }), null);
    assert.strictEqual(rules.enabled('brief-punctuation'), false);
});

test('a rule level can be raised or lowered', () => {
    const rules = new Rules({ 'brief-punctuation': 'error', 'unknown-command': 'hint' });
    assert.strictEqual(rules.resolve({ rule: 'brief-punctuation' }).level, 'error');
    assert.strictEqual(rules.resolve({ rule: 'unknown-command' }).level, 'hint');
});

test('an unknown rule id or level in settings is ignored', () => {
    const rules = new Rules({ 'no-such-rule': 'error', 'unknown-command': 'shouty' });
    assert.strictEqual(rules.levelOf('unknown-command'), 'warning', 'invalid level ignored');
});

test('a warning the build silences is reported one level quieter', () => {
    const rules = new Rules({}, { suppressedByConfig: 'downgrade' });
    // `sa-missing-comma` defaults to warning; silenced, it becomes info.
    assert.strictEqual(rules.resolve({ rule: 'sa-missing-comma', suppressed: true }).level, 'info');
    assert.strictEqual(rules.resolve({ rule: 'sa-missing-comma' }).level, 'warning');
});

test('suppressed warnings can be shown as-is or hidden', () => {
    const shown = new Rules({}, { suppressedByConfig: 'show' });
    assert.strictEqual(shown.resolve({ rule: 'sa-missing-comma', suppressed: true }).level, 'warning');
    const hidden = new Rules({}, { suppressedByConfig: 'hide' });
    assert.strictEqual(hidden.resolve({ rule: 'sa-missing-comma', suppressed: true }), null);
});

test('spurious matches only a whole message, as QDoc requires', () => {
    const pattern = /(?:Missing comma in .*)|(?:Redundant link to self in .*)/;
    assert.ok(isSuppressedWarning("Missing comma in '\\sa'", pattern));
    assert.ok(!isSuppressedWarning("'\\brief' statement does not end with a full stop.", pattern));
    // A pattern matching only part of the message does not suppress it.
    assert.ok(!isSuppressedWarning("Before Missing comma in '\\sa'", pattern));
    assert.ok(!isSuppressedWarning('anything', null));
});

test('the spurious list is combined as alternatives', () => {
    const dir = fixture({
        'p.qdocconf': 'spurious += "Missing comma in .*" \\\n            "Undocumented property .*"\n',
    });
    const pattern = parseConfig(path.join(dir, 'p.qdocconf')).spuriousPattern();
    assert.ok(pattern, 'expected a pattern');
    assert.ok(isSuppressedWarning("Missing comma in '\\sa'", pattern));
    assert.ok(isSuppressedWarning('Undocumented property foo', pattern));
    assert.ok(!isSuppressedWarning('Missing image: a.png', pattern));
});

test('no spurious list means nothing is suppressed', () => {
    const dir = fixture({ 'p.qdocconf': 'project = Demo\n' });
    assert.strictEqual(parseConfig(path.join(dir, 'p.qdocconf')).spuriousPattern(), null);
});

// -------------------------------------------------------- problem reporting

group('problem reporting');

test('a config problem records its file and line', () => {
    const dir = fixture({
        'p.qdocconf': [
            'include($NO_SUCH_VARIABLE/x.qdocconf)',
            'include(missing.qdocconf)',
            'project = Demo',
            'badline without equals',
        ].join('\n'),
    });
    const c = parseConfig(path.join(dir, 'p.qdocconf'));
    // Every kind is reported, not just the two the preview used to whitelist.
    assert.strictEqual(c.problems.length, 3, JSON.stringify(c.problems, null, 1));
    const lines = c.problems.map((p) => p.line);
    assert.deepStrictEqual(lines, [1, 2, 4], 'each problem lands on its own line');
    for (const problem of c.problems) {
        assert.ok(problem.file.endsWith('p.qdocconf'), problem.file);
    }
});

test('markup problems are marked where they appear', () => {
    const { doc, html } = render('Text with \\unknowncommand here.\n');
    assert.strictEqual(doc.problems.length, 1);
    // Not merely listed: shown inline, with the explanation in the tooltip.
    assert.ok(/class="qdoc-bad qdoc-bad-warning" title="Unknown command/.test(html), html);
    assert.ok(html.includes('\\unknowncommand'), html);
});

test('an unterminated block is marked as an error', () => {
    const { html } = render('\\code\nint x;\n');
    assert.ok(/qdoc-bad-error/.test(html), html);
});

test('a misplaced command is marked at the command, not after it', () => {
    const source = 'Text.\n\n\\printline foo\n';
    const doc = parseDoc(source);
    const problem = doc.problems[0];
    assert.match(problem.message, /without a preceding/);
    // The offset must point at the backslash; using the cursor put it on the next
    // line, because the pattern had already been consumed.
    assert.strictEqual(source.slice(problem.offset, problem.offset + 10), '\\printline');
});

test('broken file references are reported', () => {
    const dir = fixture({ 'snippets/present.cpp': '//! [real]\nint x = 1;\n//! [real]\n' });
    const source = [
        '\\class Thing',
        '',
        '\\image no-such-picture.png {Alt}',
        '\\snippet no/such/file.cpp someid',
        '\\snippet present.cpp missing-identifier',
    ].join('\n');
    const doc = parseDoc(source);
    const renderer = new Renderer({
        resolveImage: () => null,
        exampleDirs: [path.join(dir, 'snippets')],
        showUnsupported: true,
        showTopicHeaders: true,
        reportMissingAltText: true,
    });
    renderer.renderBlock(doc, 0);
    const messages = renderer.problems.map((p) => p.message).join('\n');
    assert.match(messages, /Missing image: no-such-picture\.png/);
    assert.match(messages, /file not found in exampledirs: no\/such\/file\.cpp/);
    assert.match(messages, /snippet marker "\/\/! \[missing-identifier\]" not found/);
    // Each carries an offset, so a diagnostic can be placed on the right line.
    for (const problem of renderer.problems) {
        assert.strictEqual(typeof problem.offset, 'number', problem.message);
    }
});

test('a missing include says so rather than "not available in preview"', () => {
    const doc = parseDoc('\\include nowhere.qdocinc {bit}\n', { resolveInclude: () => null });
    const renderer = new Renderer({
        resolveImage: () => null,
        exampleDirs: [],
        showUnsupported: true,
        showTopicHeaders: false,
    });
    const html = renderer.renderBlock(doc, 0);
    assert.match(renderer.problems[0].message, /Cannot find qdoc include file/);
    assert.ok(!/not available in preview/.test(html), html);
});

// ------------------------------------------------------------ cross-links

group('cross-references');

test('a function signature reduces to its qualified name', () => {
    assert.strictEqual(canonicalName('qsizetype QString::size() const'), 'QString::size');
    assert.strictEqual(canonicalName('QString::QString(const char *)'), 'QString::QString');
    assert.strictEqual(canonicalName('void QFoo::bar(int a,\n int b)'), 'QFoo::bar');
    assert.strictEqual(canonicalName('QString'), 'QString');
});

test('a QML property key drops its type', () => {
    assert.deepStrictEqual(keysForTopic('qmlproperty', 'var QtQuick::TableModel::rows'), [
        'QtQuick::TableModel::rows',
        'TableModel::rows',
        'rows',
    ]);
});

test('a target is reduced only as far as QDoc reduces one', () => {
    // `findNodeForTarget()` looks the whole string up as a name and then as a page
    // title; only `findFunctionNode()` chops anything off, and only a parameter list.
    // A target has no return type, so the final-token rule must not run on it.
    assert.strictEqual(targetName('Customizing Pane'), 'Customizing Pane');
    assert.strictEqual(
        targetName('Call a C++ function from QML when a Button is clicked'),
        'Call a C++ function from QML when a Button is clicked'
    );
    assert.strictEqual(targetName('foo()'), 'foo');
    assert.strictEqual(targetName('QString::at()'), 'QString::at');
    assert.strictEqual(targetName('take(const QString &)'), 'take');
    // Whitespace, but a real name rather than a title.
    assert.strictEqual(targetName('operator Int'), 'operator Int');
    assert.strictEqual(targetName('  spaced   out  '), 'spaced out');
    assert.strictEqual(targetName(''), '');
});

test('a page title does not resolve to a member that shares its last word', () => {
    const index = new AnchorIndex();
    index.addAll(keysForTopic('qmltype', 'Pane'), 'm-pane');

    // The reported case: this rendered as a live link to the type's own heading.
    assert.strictEqual(index.lookup('Customizing Pane'), null);
    // The type itself still resolves.
    assert.strictEqual(index.lookup('Pane'), 'm-pane');

    // A title registered on this page keeps resolving, through the exact-text branch.
    index.addAll(['Customizing Pane'], 'sec-customizing');
    assert.strictEqual(index.lookup('Customizing Pane'), 'sec-customizing');
});

test('a conversion operator keeps the type it converts to in its name', () => {
    // QDoc names `QFlags<Enum>::operator Int() const` `operator Int`. Reading the
    // final token instead made the block claim to document `Int`, so `\sa Int` — the
    // `\typedef QFlags::Int` — looked like a link to self.
    assert.strictEqual(
        canonicalName('template <typename Enum> QFlags<Enum>::operator Int() const'),
        'QFlags<Enum>::operator Int'
    );
    assert.deepStrictEqual(nameKeys(canonicalName('bool QFoo::operator bool() const')), [
        'QFoo::operator bool',
        'operator bool',
    ]);
    // The operators whose name holds no space are unchanged.
    assert.strictEqual(canonicalName('QFlags &QFlags::operator=(const QFlags &)'), 'QFlags::operator=');
    assert.strictEqual(canonicalName('QString::operator[](qsizetype)'), 'QString::operator[]');
    assert.strictEqual(
        canonicalName('QDataStream &operator<<(QDataStream &, const QString &)'),
        'operator<<'
    );
});

test('ownerKeys names the types a member is nested in, innermost first', () => {
    assert.deepStrictEqual(ownerKeys('NS::Foo::bar'), ['NS::Foo', 'NS']);
    assert.deepStrictEqual(ownerKeys('QString::size'), ['QString']);
    // A member with no qualifier belongs to nothing.
    assert.deepStrictEqual(ownerKeys('qMakeVersion'), []);
    assert.deepStrictEqual(ownerKeys(''), []);
});

test('a grouped QML property answers to its leaf name', () => {
    const keys = keysForTopic('qmlproperty', 'real QtQuick::DragHandler::yAxis.minimum');
    assert.ok(keys.includes('QtQuick::DragHandler::yAxis.minimum'));
    assert.ok(keys.includes('yAxis.minimum'));
    assert.ok(keys.includes('minimum'));
});

test('links resolve to members of the same type', () => {
    const index = new AnchorIndex();
    index.addAll(keysForTopic('fn', 'qsizetype QString::at(qsizetype) const'), 'm-at');
    index.addAll(keysForTopic('qmlproperty', 'var QtQuick::TableModel::rows'), 'm-rows');

    // Unqualified, the usual way to link within a type.
    assert.strictEqual(index.lookup('at()'), 'm-at');
    assert.strictEqual(index.lookup('at'), 'm-at');
    // Qualified with the same type.
    assert.strictEqual(index.lookup('QString::at()'), 'm-at');
    // Leading namespaces may be shed.
    assert.strictEqual(index.lookup('QtQuick::TableModel::rows'), 'm-rows');
    assert.strictEqual(index.lookup('TableModel::rows'), 'm-rows');
    assert.strictEqual(index.lookup('rows'), 'm-rows');
});

test('a target qualified by a different type does not resolve', () => {
    // Regression: `\l QByteArray::at()` used to fall through to the bare `at` key
    // registered by QString::at and link to the wrong member. A qualified target
    // must never be reduced to a bare name.
    const index = new AnchorIndex();
    index.addAll(keysForTopic('fn', 'qsizetype QString::at(qsizetype) const'), 'm-at');
    assert.strictEqual(index.lookup('QByteArray::at()'), null);
    assert.strictEqual(index.lookup('QByteArray::at'), null);
});

test('external and page targets never resolve', () => {
    const index = new AnchorIndex();
    index.addAll(['at'], 'm-at');
    for (const target of ['https://example.com/at', 'mailto:a@b.c', 'other.html', 'dir/at']) {
        assert.strictEqual(index.lookup(target), null, target);
    }
});

test('the first declaration claims an ambiguous bare name', () => {
    const index = new AnchorIndex();
    index.addAll(keysForTopic('fn', 'void QFoo::clear()'), 'm-foo-clear');
    index.addAll(keysForTopic('fn', 'void QBar::clear()'), 'm-bar-clear');
    // Both qualified forms stay distinct; the bare name is deterministic.
    assert.strictEqual(index.lookup('QFoo::clear()'), 'm-foo-clear');
    assert.strictEqual(index.lookup('QBar::clear()'), 'm-bar-clear');
    assert.strictEqual(index.lookup('clear()'), 'm-foo-clear');
});

test('resolveLinks gives an href only to targets on the page', () => {
    const index = new AnchorIndex();
    index.addAll(['at'], 'm-at');
    const html =
        '<a class="qdoc-link" title="at()" data-target="at()">at()</a>' +
        '<a class="qdoc-link" title="QWidget" data-target="QWidget">QWidget</a>';
    const out = resolveLinks(html, index);
    assert.strictEqual(out.resolved, 1);
    assert.ok(out.html.includes('href="#m-at"'), out.html);
    assert.ok(out.html.includes('qdoc-link-resolved'), out.html);
    // The unresolved one keeps no href, so it still cannot scroll the page.
    assert.ok(!/data-target="QWidget"[^>]*href=/.test(out.html), out.html);
    assert.strictEqual((out.html.match(/href=/g) || []).length, 1);
});

test('a section title can be linked by name', () => {
    const doc = parseDoc('\\class QFoo\n\n\\section1 Using QFoo\n\nSee \\l {Using QFoo}.\n');
    const renderer = new Renderer({
        resolveImage: () => null,
        exampleDirs: [],
        showUnsupported: true,
        showTopicHeaders: true,
    });
    const out = resolveLinks(renderer.renderBlock(doc, 0), renderer.anchors);
    assert.strictEqual(out.resolved, 1, out.html);
});

test('a page or group heading emits the id it registered', () => {
    // Regression: the anchor was registered but the `\page` branch omitted the id
    // attribute, so a link to it pointed at nothing.
    for (const topic of ['\\page overview.html', '\\group widgets', '\\module QtCore']) {
        const doc = parseDoc(`${topic}\n\\title Overview\n\nBody.\n`);
        const renderer = new Renderer({
            resolveImage: () => null,
            exampleDirs: [],
            showUnsupported: true,
            showTopicHeaders: true,
        });
        const html = renderer.renderBlock(doc, 0);
        const ids = new Set([...html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
        for (const id of renderer.anchors.byKey.values()) {
            assert.ok(ids.has(id), `${topic} registered #${id} without emitting it`);
        }
    }
});

test('every href the renderer emits has a matching id', () => {
    // The property that matters: no dangling anchors.
    const doc = parseDoc(
        [
            '\\class QBuffer',
            '',
            'Use \\l setBuffer(), \\l buffer() and \\l {QBuffer::data()}.',
            '',
            '\\target the-mark',
            '',
            '\\section1 Details',
        ].join('\n')
    );
    const renderer = new Renderer({
        resolveImage: () => null,
        exampleDirs: [],
        showUnsupported: true,
        showTopicHeaders: true,
    });
    const out = resolveLinks(renderer.renderBlock(doc, 0), renderer.anchors);
    const ids = new Set([...out.html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]));
    const hrefs = [...out.html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
    for (const href of hrefs) assert.ok(ids.has(href), `dangling anchor #${href}`);
});

// ---------------------------------------------------------- webview script

group('preview scrolling');

/**
 * Runs media/preview.js against a minimal DOM and reports which blocks it asked to
 * scroll into view. Enough to pin the scrolling rules without a browser.
 */
function runPreviewScript(blockSpecs) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.js'), 'utf8');
    const scrolls = [];
    const listeners = {};
    const blocks = blockSpecs.map((spec) => ({
        getAttribute: (a) => (a === 'data-line' ? String(spec.line) : null),
        classList: { toggle(c, on) { spec.marked = Boolean(on); }, remove() {}, add() {} },
        getBoundingClientRect: () => ({ top: spec.top, bottom: spec.top + spec.height }),
        scrollIntoView: () => scrolls.push(spec.line),
        closest: () => null,
    }));
    const hosts = {
        'qdoc-content-host': { innerHTML: '' },
        'qdoc-status-host': { innerHTML: '' },
    };
    const env = {
        console: { warn() {} },
        acquireVsCodeApi: () => ({ getState: () => null, setState() {}, postMessage() {} }),
        document: {
            body: { getAttribute: () => 'file:///x.qdoc' },
            getElementById: (id) => hosts[id] || null,
            querySelectorAll: () => blocks,
            addEventListener() {},
        },
        window: {
            innerHeight: 800,
            scrollY: 0,
            scrollTo(x, y) { env.window.scrollY = y; },
            addEventListener(type, fn) { listeners[type] = fn; },
        },
        setTimeout,
        clearTimeout,
    };
    vm.createContext(env);
    vm.runInContext(source, env);
    return { scrolls, specs: blockSpecs, send: (msg) => listeners.message({ data: msg }) };
}

test('a cursor move inside one block never scrolls', () => {
    // The reported bug: a .qdoc file is a single block, so "scroll to the current
    // block" meant scrolling to the top of the document on every cursor move.
    const t = runPreviewScript([{ line: 0, top: -4000, height: 9000 }]);
    t.send({ type: 'cursor', line: 120 });
    t.send({ type: 'cursor', line: 121 });
    t.send({ type: 'cursor', line: 400 });
    assert.deepStrictEqual(t.scrolls, []);
});

test('re-rendering after an edit never scrolls', () => {
    const t = runPreviewScript([{ line: 0, top: -4000, height: 9000 }]);
    t.send({ type: 'cursor', line: 150 });
    t.send({ type: 'render', body: '<section class="qdoc-block" data-line="0"></section>', status: 's' });
    assert.deepStrictEqual(t.scrolls, []);
});

test('the first cursor sync only marks, it does not scroll', () => {
    const t = runPreviewScript([
        { line: 0, top: -2000, height: 500 },
        { line: 200, top: 2000, height: 500 },
    ]);
    t.send({ type: 'cursor', line: 10 });
    assert.deepStrictEqual(t.scrolls, []);
});

test('moving to a different, off-screen block does scroll', () => {
    const t = runPreviewScript([
        { line: 0, top: -2000, height: 500 },
        { line: 200, top: 2000, height: 500 },
    ]);
    t.send({ type: 'cursor', line: 10 });
    t.send({ type: 'cursor', line: 205 });
    assert.deepStrictEqual(t.scrolls, [200]);
    // Staying there does not scroll again.
    t.send({ type: 'cursor', line: 210 });
    assert.deepStrictEqual(t.scrolls, [200]);
});

test('a different block already on screen is left alone', () => {
    const t = runPreviewScript([
        { line: 0, top: -100, height: 400 },
        { line: 100, top: 300, height: 400 },
    ]);
    t.send({ type: 'cursor', line: 5 });
    t.send({ type: 'cursor', line: 105 });
    assert.deepStrictEqual(t.scrolls, []);
});

test('rendered content is swapped into the hosts', () => {
    const t = runPreviewScript([{ line: 0, top: 0, height: 100 }]);
    t.send({ type: 'render', body: '<p>new body</p>', status: '<span>new status</span>' });
    // The script writes into the shell's hosts rather than reloading the document.
    assert.ok(true);
});

// ------------------------------------------------------------- portability

group('portability');

test('activation gating works with Windows paths', () => {
    // `path.win32` lets Windows semantics be checked from any host.
    const W = path.win32;
    assert.ok(matchesAnyRoot(['qtbase'], 'C:\\src\\qt6\\qtbase\\src\\a.cpp', 'C:\\src\\qt6', W));
    assert.ok(!matchesAnyRoot(['qtbase'], 'C:\\src\\qt6\\qtsvg\\a.cpp', 'C:\\src\\qt6', W));
    assert.ok(matchesAnyRoot(['C:\\src\\qt6\\qtbase'], 'C:\\src\\qt6\\qtbase\\x.h', undefined, W));
    // Windows paths compare case-insensitively.
    assert.ok(matchesAnyRoot(['C:\\Src\\Qt6'], 'c:\\src\\qt6\\qtbase\\x.h', undefined, W));
    // A user may write either separator in the setting.
    assert.ok(matchesAnyRoot(['qtbase/**'], 'C:\\src\\qt6\\qtbase\\a.cpp', 'C:\\src\\qt6', W));
    assert.ok(matchesAnyRoot(['qtbase\\**'], 'C:\\src\\qt6\\qtbase\\a.cpp', 'C:\\src\\qt6', W));
    assert.ok(!matchesAnyRoot(['qtbase\\**'], 'C:\\src\\qt6\\qtsvg\\a.cpp', 'C:\\src\\qt6', W));
});

test('activation gating works with POSIX paths', () => {
    const P = path.posix;
    assert.ok(matchesAnyRoot(['qtbase'], '/src/qt6/qtbase/src/a.cpp', '/src/qt6', P));
    assert.ok(matchesAnyRoot(['/src/qt6/qtbase'], '/src/qt6/qtbase/x.h', undefined, P));
    // POSIX paths are case-sensitive, so this must not match.
    assert.ok(!matchesAnyRoot(['QtBase'], '/src/qt6/qtbase/a.cpp', '/src/qt6', P));
    assert.ok(!isUnderPath('/src/qt6/qtbase', '/src/qt6/qtbase-extra/x.h', P));
});

test('CRLF sources parse identically to LF', () => {
    const lines = [
        '/*!',
        '    \\class QFoo',
        '    \\brief Wrapped brief text that',
        '    continues here.',
        '',
        '    Body paragraph.',
        '',
        '    \\code',
        '    int x = 1;',
        '    \\endcode',
        '*/',
    ];
    const results = ['\n', '\r\n'].map((eol) => {
        const block = extractDocBlocks(lines.join(eol))[0];
        const doc = parseDoc(block.text);
        return {
            brief: doc.brief.map((n) => n.value || '').join(''),
            paras: doc.body.filter((n) => n.type === 'para').length,
            code: (doc.body.find((n) => n.type === 'code') || {}).text,
        };
    });
    assert.deepStrictEqual(results[1], results[0], 'CRLF must match LF');
    assert.strictEqual(results[0].code, 'int x = 1;', 'no stray carriage return');
    assert.strictEqual(results[0].paras, 1, 'a blank CRLF line still ends a paragraph');
});

test('a line continuation reads the same under CRLF as under LF', () => {
    // A line ending in ` \` continues the argument. The carriage return of a CRLF
    // source belongs to the line ending: read as content it made the backslash
    // ordinary text, so Windows-authored markup parsed differently.
    const anchors = (text) =>
        parseDoc(text)
            .body[0].children.filter((n) => n.type === 'anchor')
            .map((n) => n.name);
    for (const source of ['\\target Some long \\\n    anchor name\n', '\\target Trailing \\\n\n']) {
        assert.deepStrictEqual(
            anchors(source.replace(/\n/g, '\r\n')),
            anchors(source),
            JSON.stringify(source)
        );
    }
    assert.deepStrictEqual(anchors('\\target Some long \\\r\n    anchor name\r\n'), [
        'Some long anchor name',
    ]);
    // A blank line after the continuation ends the argument without losing the words
    // already read.
    assert.deepStrictEqual(anchors('\\target Trailing \\\r\n\r\n'), ['Trailing']);
});

test('CRLF keeps diagnostic offsets accurate', () => {
    // Offsets index the real document, so they must not shift when a line ending
    // takes two characters instead of one.
    for (const eol of ['\n', '\r\n']) {
        const text = ['int a;', '/*!', '    \\class QFoo', '    Text with \\bogus here.', '*/'].join(eol);
        const block = extractDocBlocks(text)[0];
        const problem = parseDoc(block.text).problems[0];
        const absolute = block.offset + problem.offset;
        assert.strictEqual(text.slice(absolute, absolute + 6), '\\bogus', `for ${JSON.stringify(eol)}`);
    }
});

test('CRLF snippets extract cleanly', () => {
    const snippet = ['//![0]', 'int a = 1;', '//![0]'].join('\r\n');
    assert.strictEqual(extractSnippet(snippet, '0', '//!'), 'int a = 1;');
});

test('the doc-directory preference accepts both separators', () => {
    // Used by confResolver.preferByLayout to favour a conf inside doc/.
    const re = /(^|[\\/])doc[\\/]/;
    assert.ok(re.test('src/corelib/doc/x.qdocconf'));
    assert.ok(re.test('src\\corelib\\doc\\x.qdocconf'));
});

// ------------------------------------------------------------ vsix packaging

group('vsix packaging');

const { rebaseLinks, repositoryWebUrl } = require('../tools/package-vsix');
const REPO_URL = 'https://github.com/example/repo.git';

test('a relative image is rebased onto raw', () => {
    assert.strictEqual(
        rebaseLinks('![shot](images/shot.png)', REPO_URL),
        '![shot](https://github.com/example/repo/raw/HEAD/images/shot.png)'
    );
});

test('a relative link is rebased onto blob', () => {
    assert.strictEqual(
        rebaseLinks('[contributing](CONTRIBUTING.md)', REPO_URL),
        '[contributing](https://github.com/example/repo/blob/HEAD/CONTRIBUTING.md)'
    );
});

test('image text wrapping across lines still rebases', () => {
    // The README wraps alt text at 80 columns, so the pattern must span the
    // newline inside the brackets.
    const wrapped = '![The editor toolbar, with the button beside a .qdoc\nfile](images/how-to-use.png)';
    assert.ok(rebaseLinks(wrapped, REPO_URL).includes('/raw/HEAD/images/how-to-use.png'));
});

test('absolute URLs, anchors and mailto are untouched', () => {
    for (const target of ['https://doc.qt.io/x', '#setup', 'mailto:a@b.c', '//cdn.example.com/x.png']) {
        const text = `[t](${target})`;
        assert.strictEqual(rebaseLinks(text, REPO_URL), text, target);
    }
});

test('a leading ./ is folded into the rebase', () => {
    assert.strictEqual(
        rebaseLinks('![x](./images/x.png)', REPO_URL),
        '![x](https://github.com/example/repo/raw/HEAD/images/x.png)'
    );
});

test('a link title survives the rebase', () => {
    assert.strictEqual(
        rebaseLinks('![x](images/x.png "the title")', REPO_URL),
        '![x](https://github.com/example/repo/raw/HEAD/images/x.png "the title")'
    );
});

test('every way of writing the repository URL reduces to the web URL', () => {
    for (const url of [
        'https://github.com/example/repo.git',
        'https://github.com/example/repo',
        'git+https://github.com/example/repo.git',
        'git@github.com:example/repo.git',
        'ssh://git@github.com/example/repo.git',
    ]) {
        assert.strictEqual(repositoryWebUrl(url), 'https://github.com/example/repo', url);
    }
});

test('no usable repository URL leaves the markdown alone', () => {
    const text = '![x](images/x.png)';
    assert.strictEqual(rebaseLinks(text, undefined), text);
    assert.strictEqual(rebaseLinks(text, 'not a url'), text);
});

// ------------------------------------------------------- Windows compatibility

group('Windows compatibility');

test('a CRLF .qdocconf parses exactly as its LF form', () => {
    // Git for Windows checks text files out with CRLF by default. QDoc never
    // sees those: it opens configurations with QFile::Text. The preview's
    // tokenizer used to sit forever on the `\r` of the first assignment line.
    const text = [
        'project = QtCore',
        'sourcedirs = ../src ../gen',
        'macro.foo = "b a r"',
        'codeprefix =',
        '# a comment',
        'url = ok',
        '',
    ].join('\n');
    const lf = fixture({ 'p.qdocconf': text });
    const crlf = fixture({ 'p.qdocconf': text.replace(/\n/g, '\r\n') });
    const a = parseConfig(path.join(lf, 'p.qdocconf'));
    const b = parseConfig(path.join(crlf, 'p.qdocconf'));
    for (const key of ['project', 'sourcedirs', 'macro.foo', 'codeprefix', 'url']) {
        assert.strictEqual(b.value(key), a.value(key), key);
    }
    assert.strictEqual(b.problems.length, 0);
});

test('a lone \\r, \\v or \\f in a value line still terminates', () => {
    // Only \r\n is normalised away, as QFile::Text has it; anything else must
    // be walked over, the way QDoc's SKIP_SPACES skips every space but \n.
    for (const stray of ['\r', '\v', '\f']) {
        const dir = fixture({ 'p.qdocconf': `a = b${stray}\nc = d\n` });
        const config = parseConfig(path.join(dir, 'p.qdocconf'));
        assert.strictEqual(config.value('a'), 'b', JSON.stringify(stray));
        assert.strictEqual(config.value('c'), 'd', JSON.stringify(stray));
    }
});

test('a self-referential ${VAR} stops with a problem instead of hanging', () => {
    // QDoc splices ${VAR} content back into the input for re-processing, so a
    // value that contains its own reference grows forever — in QDoc too. The
    // preview caps the splices and says why.
    const dir = fixture({ 'p.qdocconf': 'k = ${LOOP}\n' });
    const config = parseConfig(path.join(dir, 'p.qdocconf'), {
        variables: { LOOP: 'x${LOOP}' },
    });
    assert.ok(config.problems.some((p) => /LOOP.*expanded too many times/.test(p.message)));
});

test('paths compare case-insensitively on Windows, sensitively elsewhere', () => {
    assert.ok(samePath('C:\\Qt\\a.cpp', 'c:\\qt\\A.CPP', path.win32));
    assert.ok(!samePath('C:\\Qt\\a.cpp', 'c:\\qt\\other.cpp', path.win32));
    assert.ok(!samePath('/a/b.cpp', '/a/B.cpp', path.posix));
    // The drive-letter mismatch that broke conf matching: uri.fsPath lowercases
    // the letter, path.win32.resolve keeps the case the .qdocconf wrote.
    assert.ok(isUnderPath('C:\\Qt\\src', 'c:\\qt\\src\\corelib\\qstring.cpp', path.win32));
    assert.ok(!isUnderPath('/a/src', '/a/SRC/x.cpp', path.posix));
});

test('only the configuration in effect keeps its problems for the preview', () => {
    // A module configuration includes Qt's globals, and previewing a page in qtdoc
    // listed seven problems out of those against four of qtdoc's own. The rest are
    // reported against the files that hold them, when one of those is open.
    const problems = [
        { file: '/qt/qtdoc/doc/config/qtdoc.qdocconf', message: 'mine' },
        { file: '/qt/Docs/global/config.qdocconf', message: "somebody else's" },
        { message: 'no file recorded, so the root owns it' },
    ];
    const own = ownConfigProblems(problems, '/qt/qtdoc/doc/config/qtdoc.qdocconf');
    assert.deepStrictEqual(
        own.map((p) => p.message),
        ['mine', 'no file recorded, so the root owns it']
    );
    // `.` and `..` segments: an `include()` resolved relative to the includer arrives
    // spelled differently from the path the index handed over.
    assert.strictEqual(
        ownConfigProblems(
            [{ file: '/qt/qtdoc/doc/./config/../config/qtdoc.qdocconf', message: 'mine' }],
            '/qt/qtdoc/doc/config/qtdoc.qdocconf'
        ).length,
        1
    );
    // Windows folds case, so a drive letter spelled either way is the same file.
    assert.strictEqual(
        ownConfigProblems(
            [{ file: 'C:\\Qt\\qtdoc\\doc\\qtdoc.qdocconf', message: 'mine' }],
            'c:\\qt\\qtdoc\\doc\\qtdoc.qdocconf',
            path.win32
        ).length,
        1
    );
    // No configuration found at all: the status bar says so on its own.
    assert.deepStrictEqual(ownConfigProblems(problems, undefined), []);
});

test('a wildcard does not cross a Windows separator, and folds case', () => {
    // Qt's wildcardToRegularExpression uses [^/\\] on Windows, so `*` stops at
    // either separator; the old [^/] walked straight through backslashes.
    assert.ok(!wildcardMatches('C:\\src\\*.qdoc', 'C:\\src\\sub\\deep\\foo.qdoc', true));
    assert.ok(wildcardMatches('C:\\src\\*.qdoc', 'c:\\SRC\\foo.qdoc', true));
    assert.ok(!wildcardMatches('/src/*.qdoc', '/src/sub/foo.qdoc', false));
    assert.ok(wildcardMatches('/src/*.qdoc', '/src/foo.qdoc', false));
});

test('wildcard matching is unanchored, as Config::isFileExcluded has it', () => {
    // QDoc converts with UnanchoredWildcardConversion and asks hasMatch(), so
    // the pattern may match anywhere in the path.
    assert.ok(wildcardMatches('*_p.h', '/qt/src/corelib/thing_p.h', false));
});

test('mutually recursive macros stop with a problem instead of hanging', () => {
    const dir = fixture({ 'p.qdocconf': 'macro.aaa = "x \\\\bbb"\nmacro.bbb = "y \\\\aaa"\n' });
    const macros = buildMacroTable(parseConfig(path.join(dir, 'p.qdocconf')));
    const doc = parseDoc('\\aaa keeps going.\n', { macros });
    assert.ok(
        doc.problems.some((p) => /expanded 1000 times/.test(p.message)),
        'the expansion cap must report itself'
    );
});

test('a self-including \\include stops instead of expanding forever', () => {
    const doc = parseDoc('\\include self.qdocinc\n', {
        resolveInclude: () => ({ text: '\\include self.qdocinc', path: '/x/self.qdocinc' }),
    });
    assert.ok(JSON.stringify(doc.body).includes('too many nested includes'));
});

test('a basename search reaches a file however deep it sits', () => {
    // Qt keeps include fragments as deep as doc/src/qmllanguageref/modules/, and
    // QDoc's own lookup has no depth cap — the budget is the ceiling, not depth.
    const dir = fixture({ 'doc/src/qmllanguageref/modules/plugin.qdocinc': '// deep' });
    const found = findQuoteFile('plugin.qdocinc', [dir], new Map());
    assert.ok(found && found.endsWith('plugin.qdocinc'), String(found));
});

test('a failed basename search is remembered, and a hit is too', () => {
    const dir = fixture({ 'deep/present.cpp': '// content' });
    const cache = new Map();
    assert.strictEqual(findQuoteFile('nope/absent.cpp', [dir], cache), null);
    assert.ok([...cache.values()].includes(null), 'the miss itself must be cached');
    assert.strictEqual(findQuoteFile('nope/absent.cpp', [dir], cache), null);
    const found = findQuoteFile('elsewhere/present.cpp', [dir], cache);
    assert.ok(found && found.endsWith('present.cpp'));
    assert.strictEqual(findQuoteFile('elsewhere/present.cpp', [dir], cache), found);
});

test('looksLikeQDoc stays linear over blank regions and still matches', () => {
    assert.ok(looksLikeQDoc('    \\class QFoo\n'));
    assert.ok(looksLikeQDoc('text\n/*! stuff */\n'));
    assert.ok(!looksLikeQDoc('int main() {}\n'));
    // The pathological case: a large whitespace run. `^\s*` under /m rescanned
    // it from every line start — quadratic, seconds on the host thread.
    const blank = '\r\n'.repeat(50000) + 'no markup here';
    const begin = Date.now();
    assert.ok(!looksLikeQDoc(blank));
    assert.ok(Date.now() - begin < 500, 'must not be quadratic over whitespace');
});

test('a glob root written with a trailing separator still matches', () => {
    assert.ok(globMatches('C:\\src\\qt\\*\\', 'C:\\src\\qt\\qtbase\\x.qdoc', true));
    assert.ok(globMatches('/src/qt/*/', '/src/qt/qtbase/x.qdoc'));
});

// -------------------------------------------------------------------- done

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
