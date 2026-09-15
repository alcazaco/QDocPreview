'use strict';
/**
 * Standalone QDoc linter, mirroring what src/diagnostics.js reports inside
 * VS Code. Useful for checking offset mapping and for batch runs over a checkout.
 *
 *   node test/lint-cli.js <qdocconf> <file-or-dir>...
 *
 * Output is `file:line:col: severity: message`, so it pipes into the usual tools.
 * `--lint-internal` turns off the `\internal` filter, which is how the effect of
 * `qdocPreview.diagnostics.skipInternal` is measured over a checkout.
 */

const fs = require('fs');
const path = require('path');
const { parseConfig } = require('../src/config/confParser');
const { buildMacroTable } = require('../src/doc/macros');
const { extractDocBlocks, documentKind } = require('../src/doc/comments');
const { parseDoc } = require('../src/doc/parser');
const { findQuoteFile, findImageFile, findExampleImageDirs } = require('../src/doc/quoter');
const { Renderer } = require('../src/render/html');
const { GENERATE_TIME_RULES, CONFIG_DERIVED_RULES, ruleForMessage } = require('../src/doc/rules');
const { internalScopeIndex, isInternalScope } = require('../src/doc/scopes');
const { configClaimsFile } = require('../src/config/confResolver');

function lintFile(file, ctx) {
    const text = fs.readFileSync(file, 'utf8');
    const kind = documentKind(file, text);
    const blocks = extractDocBlocks(text, { wholeFileIsDoc: kind.wholeFileIsDoc });
    const out = [];
    // The same two filters `diagnostics.js` applies; see the rule sets for why.
    const claimed = configClaimsFile(ctx.config, file) >= 0;
    const keep = (message, internal) => {
        const id = ruleForMessage(message);
        if (internal && ctx.skipInternal && GENERATE_TIME_RULES.has(id)) return false;
        if (!claimed && CONFIG_DERIVED_RULES.has(id)) return false;
        return true;
    };

    /** @type {Array<{block: object, doc: object}>} */
    const parsed = [];
    for (const block of blocks) {
        let doc;
        try {
            doc = parseDoc(block.text, {
                macros: ctx.macros,
                defines: ctx.defines,
                tabSize: ctx.tabSize,
                codeLanguages: ctx.codeLanguages,
                fragment: kind.fragment,
                quoted: kind.quoted,
                resolveInclude: (name) => {
                    // `Config::getIncludeFilePath` searches sourcedirs and exampledirs.
                    const found = findQuoteFile(name, [
                        path.dirname(file),
                        ...ctx.sourceDirs,
                        ...ctx.exampleDirs,
                    ]);
                    if (!found) return null;
                    try {
                        return { text: fs.readFileSync(found, 'utf8'), path: found };
                    } catch {
                        return null;
                    }
                },
            });
        } catch (err) {
            out.push({ line: block.line + 1, col: 1, severity: 'error', message: `parse failure: ${err.message}` });
            continue;
        }
        parsed.push({ block, doc });
    }

    const internalScopes = internalScopeIndex(parsed);

    for (const { block, doc } of parsed) {
        const internal = isInternalScope(block, doc, internalScopes);

        for (const problem of doc.problems) {
            if (problem.synthetic) continue; // belongs to macro- or include-expanded text
            if (!keep(problem.message, internal)) continue;
            const { line, col } = positionOf(text, block, problem.offset);
            let message = problem.message;
            if (typeof problem.relatedOffset === 'number') {
                const previous = positionOf(text, block, problem.relatedOffset);
                message += ` The previous occurrence is here: line ${previous.line}`;
            }
            out.push({ line, col, severity: problem.severity || 'warning', message });
        }

        // Rendering is what resolves files, so it doubles as the check for broken
        // `\image`, `\snippet` and `\include` references — the same pass the
        // extension makes.
        const renderer = new Renderer({
            resolveImage: (src) => findImageFile(src, ctx.imageSearchDirs) && 'ok',
            exampleDirs: ctx.exampleDirs,
            showUnsupported: false,
            showTopicHeaders: false,
            altTextDisplay: 'caption',
            reportMissingAltText: ctx.reportMissingAltText,
        });
        try {
            renderer.renderBlock(doc, 0);
        } catch {
            // A render failure is not worth a diagnostic of its own.
        }
        for (const problem of renderer.problems) {
            if (!keep(problem.message, internal)) continue;
            const { line, col } = positionOf(text, block, problem.offset);
            out.push({ line, col, severity: problem.severity || 'warning', message: problem.message });
        }
    }
    return out;
}

/** Maps an offset inside a comment body onto a 1-based file line and column. */
function positionOf(text, block, offset) {
    if (typeof offset !== 'number' || block.fromLineComment) {
        return { line: block.line + 1, col: 1 };
    }
    const absolute = Math.max(0, Math.min(block.offset + offset, text.length));
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < absolute; i++) {
        if (text[i] === '\n') {
            line++;
            lineStart = i + 1;
        }
    }
    return { line, col: absolute - lineStart + 1 };
}

function collect(target, out = []) {
    let stat;
    try {
        stat = fs.statSync(target);
    } catch {
        return out;
    }
    if (stat.isFile()) {
        if (/\.(qdoc|cpp|cc|cxx|mm|h|hpp|qml)$/.test(target)) out.push(target);
        return out;
    }
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.name.startsWith('.')) continue;
        collect(path.join(target, entry.name), out);
    }
    return out;
}

function main(argv) {
    const [confFile, ...targets] = argv.slice(2);
    if (!confFile || !targets.length) {
        console.error('usage: lint-cli.js <qdocconf> <file-or-dir>...');
        process.exit(2);
    }
    const config = parseConfig(path.resolve(confFile), {
        variables: {
            QT_INSTALL_DOCS: process.env.QT_INSTALL_DOCS || '',
            QT_VERSION: process.env.QT_VERSION || '6.12.0',
            QT_VER: process.env.QT_VER || '6.12',
            QT_VERSION_TAG: process.env.QT_VERSION_TAG || '6120',
        },
    });
    const ctx = {
        config,
        macros: buildMacroTable(config, 'HTML'),
        defines: new Set(
            config.values('defines').flatMap((v) => v.split(/\s+/)).filter(Boolean).map((v) => v.split('=')[0])
        ),
        tabSize: config.int('tabsize', 8),
        codeLanguages: new Set(config.values('codelanguages').flatMap(v=>v.split(/[\s,]+/)).filter(Boolean).map(v=>v.toLowerCase())),
        sourceDirs: config.pathList('sourcedirs'),
        exampleDirs: config.pathList('exampledirs'),
        imageSearchDirs: [
            ...config.pathList('imagedirs'),
            ...findExampleImageDirs(config.pathList('exampledirs')),
            ...config.pathList('exampledirs'),
        ],
        reportMissingAltText: !process.argv.includes('--no-alt-text'),
        // Mirrors `qdocPreview.diagnostics.skipInternal`, so the effect of the
        // setting can be measured over a checkout.
        skipInternal: !process.argv.includes('--lint-internal'),
    };
    // Config problems belong to the configuration file, and are printed first.
    for (const problem of config.problems) {
        console.log(`${problem.file}:${problem.line || 1}:1: warning: ${problem.message}`);
    }

    let files = [];
    for (const target of targets) collect(path.resolve(target), files);

    let total = 0;
    for (const file of files) {
        let problems;
        try {
            problems = lintFile(file, ctx);
        } catch {
            continue;
        }
        for (const p of problems) {
            total++;
            console.log(`${file}:${p.line}:${p.col}: ${p.severity}: ${p.message}`);
        }
    }
    console.error(`\n${files.length} file(s) checked, ${total} problem(s).`);
    return total;
}

if (require.main === module) main(process.argv);
module.exports = { lintFile, positionOf, main };
