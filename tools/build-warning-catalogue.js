'use strict';
/**
 * Regenerates `docs/qdoc-warnings.md` from QDoc's sources.
 *
 *   node tools/build-warning-catalogue.js <path-to-qdoc-src>
 *
 * The catalogue is normally maintained by hand — the scanner diffs against it and a
 * human or the `qdoc-linter-sync` agent adds new rows. This script exists to rebuild
 * it from scratch, and to keep the verdicts honest: a verdict is either an explicit
 * entry in STATUS below, or inferred from the QDoc file that raises the diagnostic,
 * which is a good proxy for what information the check needs.
 */

const fs = require('fs');
const path = require('path');
const { scan, normalize } = require('./scan-qdoc-warnings');

/**
 * Diagnostics QDocPreview already reports. Keyed by QDoc's own message so the
 * mapping survives rewording on our side.
 */
const IMPLEMENTED = new Set(
    [
        // markup
        "Unknown command '\\\\%1'",
        "Unknown macro '%1'",
        "Missing '}'",
        "Missing ']'",
        "Missing '\\\\%1'",
        "Missing '\\\\%1' before '\\\\%2'",
        "Missing '\\\\%1' or '\\\\%2' before '\\\\%3'",
        "Command '\\\\%1' outside of '\\\\%2'",
        "Command '\\\\%1' outside of '\\\\%2' and '\\\\%3'",
        "Unexpected '\\\\%1'",
        "Unbalanced parentheses in '%1'",
        "Unrecognized list style '%1'",
        "Expected an argument for \\\\%1",
        "Expected '{' when parsing \\\\%1 argument",
        "Invalid Unicode character '%1' specified with '%2'",
        "Invalid section '%1'",
        "Missing comma in '\\\\%1'",
        "Missing format name after '\\\\%1'",
        "Cannot nest '\\\\%1' commands",
        "Can't use '\\\\%1' in '\\\\%2'",
        "Cannot use '\\\\%1' outside of '\\\\%2'",
        "Cannot use '\\\\%1' within '\\\\%2'",
        "Too many nested '\\\\%1's",
        "This qdoc comment contains no topic command (e.g., '\\\\%1', '\\\\%2').",
        "Found a \\\\target command outside table item in a table.\\n Move the \\\\target inside the \\\\li to resolve this warning.",
        "Duplicate %3 name '%1'. The previous occurrence is here: %2",
        "'\\\\bold' is deprecated. Use '\\\\b'",
        "'\\\\i' is deprecated. Use '\\\\e' for italic or '\\\\li' for list item",
        "'\\\\o' is deprecated. Use '\\\\li'",
        "\\\\%1 is deprecated and will be removed in a future version.",
        "\\\\instantiates is deprecated and will be removed in a future version. Use \\\\nativetype instead.",
        "Macro '%1' does not have a default definition",
        "Macro '\\\\%1' invoked with too few arguments (expected %2, got %3)",
        "Invalid argument to \\\\%1 command: `%2` Valid arguments are `strong`, `weak`, `partial`, or `equality`.",
        "Missing argument to \\\\%1 command. Provide at least one type name, or a list of types separated by spaces.",
        "Unrecognized markup language '%1'",
        "\\\\%1 %2 is without a textual description, QDoc will not generate an alt text for the image.",
        // quoting and file references
        "Cannot find file to quote from: %1",
        "Cannot find qdoc include file '%1'",
        "Cannot open qdoc include file '%1'",
        "Cannot find '%1' in '%2'",
        "Empty qdoc snippet '%1' in '%2'",
        "Missing pattern after '\\\\%1'",
        "Invalid regular expression '%1'",
        "Pattern '%1' didn't match here",
        "Command '\\\\%1' failed",
        "Command '\\\\%1' failed at end of file '%2'",
        "Missing image: %1",
        // generated text
        "'\\\\brief' statement does not end with a full stop.",
        "Redundant link to self in \\\\sa command for %1",
        "No such parameter '%1' in %2",
        "No such template parameter '%1' in %2",
        // configuration
        "Cannot open file '%1': %2",
        "Expected '=' or '+=' after key",
        "Unexpected character '%1' at beginning of line",
        "Unterminated string",
        "Unexpected '='",
        "Bad include syntax",
        "Environment or configuration variable '%1' undefined",
        "Environment variable '%1' undefined",
        "Too many nested includes",
        "Cannot find file or directory: %1",
        "QDoc: Unknown output format '%1'; skipping. Check for typos or ensure the corresponding generator is enabled in this QDoc build.",
        // Also reported, but absent here because the scanner cannot see it:
        // "Invalid regex pattern in internalfilepatterns: <p> - <err>" is a bare
        // qWarning() in Config::getInternalFilePatternsCompiled(), not a
        // Location::warning(). The extension adds the file and line QDoc lacks.
    ].map(normalize)
);

/** What kind of information a diagnostic needs, inferred from where it is raised. */
const TIER_BY_FILE = {
    'docparser.cpp': 'markup',
    'quoter.cpp': 'markup',
    'openedlist.cpp': 'markup',
    'doc.cpp': 'markup',
    'config.cpp': 'config',
    'main.cpp': 'build',
    'outputdirectory.cpp': 'build',
    'helpprojectwriter.cpp': 'build',
    'tagfilewriter.cpp': 'build',
    'filedocumentwriter.cpp': 'build',
    'tocwriter.cpp': 'build',
    'manifestwriter.cpp': 'build',
    'location.cpp': 'build',
    'parsererror.cpp': 'build',
    'tokenizer.cpp': 'decl',
    'clangcodeparser.cpp': 'decl',
    'puredocparser.cpp': 'decl',
    'cppcodeparser.cpp': 'decl',
    'qmlvisitor.cpp': 'decl',
    'qmlpropertyarguments.cpp': 'decl',
    'qmlcodeparser.cpp': 'decl',
    'qmlcodemarker.cpp': 'decl',
    'generator.cpp': 'tree',
    'htmlgenerator.cpp': 'tree',
    'docbookgenerator.cpp': 'tree',
    'tree.cpp': 'tree',
    'qdocdatabase.cpp': 'tree',
    'hrefresolver.cpp': 'tree',
    'aggregate.cpp': 'tree',
    'classnode.cpp': 'tree',
    'node.cpp': 'tree',
    'qmltypenode.cpp': 'tree',
    'documentationtraverser.cpp': 'tree',
};

const SECTIONS = [
    {
        key: 'done',
        title: 'Reported by QDocPreview',
        blurb: 'Wording may differ; the check is equivalent.',
    },
    {
        key: 'feasible',
        title: 'Feasible, not yet implemented',
        blurb:
            'Needs only the comment text or the `.qdocconf`. The best candidates for the ' +
            'next round of work.',
    },
    {
        key: 'decl',
        title: 'Partial — needs a declaration',
        blurb:
            'QDocPreview has the signature of a `\\fn` topic and the inferred declaration of a ' +
            'topicless comment, so some of these are reachable. Anything needing the real C++ ' +
            'or QML type, its bases, or its members is not.',
    },
    {
        key: 'tree',
        title: "Needs QDoc's project-wide node tree",
        blurb:
            'Link resolution, generated member lists, cross-file duplicates, inheritance. Out ' +
            'of reach for a single-file preview. Reading `.index` files could change that — see ' +
            'the open work list in `DEVELOPMENT.md`.',
    },
    {
        key: 'build',
        title: 'Not applicable',
        blurb:
            'Output directories, help projects, tag files, and configuration loading that only ' +
            'a real documentation build performs.',
    },
];

function escapeCell(text) {
    return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function table(rows) {
    const header = ['| Message | Kind | Raised in |', '| --- | --- | --- |'];
    const body = rows
        .sort((a, b) => a.message.localeCompare(b.message))
        .map((r) => `| \`${escapeCell(r.message)}\` | ${r.kind} | ${r.sites[0]} |`);
    return header.concat(body).join('\n');
}

function main(argv) {
    const sourceDir = argv[2];
    if (!sourceDir) {
        console.error('usage: build-warning-catalogue.js <path-to-qdoc-src>');
        process.exit(2);
    }

    const byKey = new Map();
    for (const entry of scan(sourceDir)) {
        if (!byKey.has(entry.key)) byKey.set(entry.key, { ...entry, sites: [] });
        byKey.get(entry.key).sites.push(`${entry.file}:${entry.line}`);
    }
    const distinct = [...byKey.values()];

    const buckets = { done: [], feasible: [], decl: [], tree: [], build: [] };
    for (const entry of distinct) {
        if (IMPLEMENTED.has(entry.key)) {
            buckets.done.push(entry);
            continue;
        }
        const tier = TIER_BY_FILE[entry.sites[0].split(':')[0]] || 'tree';
        buckets[tier === 'markup' || tier === 'config' ? 'feasible' : tier].push(entry);
    }

    const out = [
        '# QDoc warnings, and which of them the linter covers',
        '',
        "Extracted from QDoc's sources by `tools/scan-qdoc-warnings.js` and annotated with a",
        'verdict. **Keep it current**: the scanner diffs QDoc against this file and reports',
        'anything missing, which is how the linter is kept in step with new QDoc releases.',
        '',
        'Rebuild from scratch with:',
        '',
        '```bash',
        'node tools/build-warning-catalogue.js <qttools>/src/qdoc/qdoc/src/qdoc',
        '```',
        '',
        `QDoc raises **${distinct.length} distinct diagnostics**.`,
        '',
        '| Verdict | Count | Meaning |',
        '| --- | --- | --- |',
        `| Reported | ${buckets.done.length} | QDocPreview raises an equivalent diagnostic |`,
        `| Feasible | ${buckets.feasible.length} | Needs only the comment text or the \`.qdocconf\` |`,
        `| Partial | ${buckets.decl.length} | Reachable only where the declaration is known |`,
        `| Needs node tree | ${buckets.tree.length} | Requires the whole project |`,
        `| Not applicable | ${buckets.build.length} | Build-time concerns |`,
        '',
    ];

    for (const section of SECTIONS) {
        const rows = buckets[section.key];
        out.push(`## ${section.title} (${rows.length})`, '', section.blurb, '', table(rows), '');
    }

    const file = path.resolve(__dirname, '..', 'docs', 'qdoc-warnings.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, out.join('\n'));
    console.log(`docs/qdoc-warnings.md: ${distinct.length} diagnostics`);
    for (const section of SECTIONS) {
        console.log(`  ${section.title.padEnd(38)} ${buckets[section.key].length}`);
    }
    // Anything claimed as implemented but no longer present in QDoc is worth knowing.
    const present = new Set(distinct.map((e) => e.key));
    const stale = [...IMPLEMENTED].filter((k) => !present.has(k));
    if (stale.length) {
        console.log(`\n${stale.length} entry(ies) in IMPLEMENTED no longer exist in QDoc:`);
        for (const key of stale) console.log(`  ${key}`);
    }
}

if (require.main === module) main(process.argv);
module.exports = { IMPLEMENTED, TIER_BY_FILE };
