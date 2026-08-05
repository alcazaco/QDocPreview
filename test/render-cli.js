'use strict';
/**
 * Standalone renderer, for checking the parser and renderer without VS Code.
 *
 *   node test/render-cli.js <source-file> <qdocconf> [--out preview.html]
 *
 * Everything except src/extension.js and src/preview/panel.js is independent of
 * the VS Code API, so the whole pipeline can run here.
 */

const fs = require('fs');
const path = require('path');
const { parseConfig } = require('../src/config/confParser');
const { buildMacroTable } = require('../src/doc/macros');
const { extractDocBlocks, documentKind } = require('../src/doc/comments');
const { parseDoc } = require('../src/doc/parser');
const { Renderer } = require('../src/render/html');
const {
    findQuoteFile,
    findImageFile,
    findRawImageFile,
    findExampleImageDirs,
} = require('../src/doc/quoter');
const { resolveLinks } = require('../src/render/anchors');

function main(argv) {
    const args = argv.slice(2);
    const positional = args.filter((a) => !a.startsWith('--'));
    const outIndex = args.indexOf('--out');
    const outPath = outIndex !== -1 ? args[outIndex + 1] : null;
    const quiet = args.includes('--quiet');

    const [sourceFile, confFile] = positional;
    if (!sourceFile) {
        console.error('usage: render-cli.js <source-file> [qdocconf] [--out file.html] [--quiet]');
        process.exit(2);
    }

    const variables = {
        QT_INSTALL_DOCS: process.env.QT_INSTALL_DOCS || '',
        QT_VERSION: process.env.QT_VERSION || '6.12.0',
        QT_VER: process.env.QT_VER || '6.12',
        QT_VERSION_TAG: process.env.QT_VERSION_TAG || '6120',
    };

    let config = null;
    let macros = new Map();
    let imageDirs = [];
    let imageSearchDirs = [];
    let extraImageFiles = [];
    let exampleDirs = [];
    let sourceDirs = [];
    let defines = new Set();
    let tabSize = 8;
    let codeLanguages = new Set();

    if (confFile) {
        config = parseConfig(path.resolve(confFile), { variables });
        macros = buildMacroTable(config, 'HTML');
        imageDirs = config.pathList('imagedirs');
        exampleDirs = config.pathList('exampledirs');
        // The same unified root set QDoc builds, so example images resolve.
        imageSearchDirs = [...imageDirs, ...findExampleImageDirs(exampleDirs), ...exampleDirs];
        extraImageFiles = config.fileList('HTML.extraimages');
        sourceDirs = config.pathList('sourcedirs');
        defines = new Set(
            config.values('defines').flatMap((v) => v.split(/\s+/)).filter(Boolean).map((v) => v.split('=')[0])
        );
        tabSize = config.int('tabsize', 8);
        codeLanguages = new Set(config.values('codelanguages').flatMap(v=>v.split(/[\s,]+/)).filter(Boolean).map(v=>v.toLowerCase()));
        if (!quiet) {
            console.log(`config      : ${path.basename(confFile)} (${config.files.length} files read)`);
            console.log(`macros      : ${macros.size}`);
            console.log(`imagedirs   : ${imageDirs.length} (+${imageSearchDirs.length - imageDirs.length} example/search)`);
            console.log(`exampledirs : ${exampleDirs.length}`);
            const blocking = config.problems.filter((p) => /Cannot/.test(p.message));
            if (blocking.length) {
                console.log(`config issues: ${blocking.length}`);
                for (const p of blocking.slice(0, 5)) console.log(`  ! ${p.message}`);
            }
        }
    }

    const text = fs.readFileSync(sourceFile, 'utf8');
    const kind = documentKind(sourceFile, text);
    const blocks = extractDocBlocks(text, { wholeFileIsDoc: kind.wholeFileIsDoc });

    const renderer = new Renderer({
        resolveImage: (src) => {
            const found = findImageFile(src, imageSearchDirs);
            return found ? `file://${found}` : null;
        },
        resolveRawImage: (src) => {
            const found = findRawImageFile(src, imageSearchDirs, extraImageFiles);
            return found ? `file://${found}` : null;
        },
        exampleDirs,
        showUnsupported: true,
        showTopicHeaders: true,
    });

    const rendered = [];
    const problems = [];
    let topicCount = 0;

    for (let i = 0; i < blocks.length; i++) {
        const block = blocks[i];
        const doc = parseDoc(block.text, {
            macros,
            defines,
            tabSize,
            codeLanguages,
            fragment: kind.fragment,
            quoted: kind.quoted,
            resolveInclude: (name) => resolveInclude(name, [path.dirname(sourceFile), ...sourceDirs]),
        });
        doc.line = block.line;
        // Lets the renderer show the declaration a topicless comment documents.
        doc.followingDeclaration = block.followingDeclaration;
        topicCount += doc.topics.length;
        rendered.push(renderer.renderBlock(doc, i));
        for (const p of doc.problems) problems.push(`line ${block.line + 1}: ${p.message}`);
    }

    const body = rendered.join('\n<hr class="qdoc-block-separator">\n');
    const linkResult = resolveLinks(body, renderer.anchors);
    const content = linkResult.html;
    const html = wrap(content);

    if (!quiet) {
        console.log(`file        : ${path.basename(sourceFile)}`);
        console.log(`comments    : ${blocks.length}`);
        console.log(`topics      : ${topicCount}`);
        console.log(`headings    : ${renderer.headings.length}`);
        console.log(`html bytes  : ${html.length}`);
        console.log(`images      : ${(content.match(/class="qdoc-(image|inlineimage)"/g) || []).length} resolved, ` +
            `${(content.match(/qdoc-placeholder[\s\S]{0,80}?\\image/g) || []).length} missing`);
        // One label per code block, and a block can now span several quoted files, so
        // this counts listings that resolved rather than individual snippets.
        console.log(`listings    : ${(content.match(/qdoc-code-source/g) || []).length} resolved`);
        console.log(`placeholders: ${(content.match(/class="qdoc-placeholder"/g) || []).length}`);
        console.log(`anchors     : ${renderer.anchors.size}`);
        console.log(`links       : ${(content.match(/class="qdoc-link/g) || []).length} total, ` +
            `${linkResult.resolved} resolved to this page`);
        console.log(`render notes: ${renderer.problems.length}`);
        for (const p of renderer.problems.slice(0, 8)) console.log(`  ~ ${p.message}`);
        console.log(`warnings    : ${problems.length}`);
        for (const p of problems.slice(0, 15)) console.log(`  ! ${p}`);
        if (problems.length > 15) console.log(`  … ${problems.length - 15} more`);
    }

    if (outPath) {
        fs.writeFileSync(outPath, html);
        if (!quiet) console.log(`written     : ${outPath}`);
    }
    return { blocks: blocks.length, problems, html };
}

function resolveInclude(name, dirs) {
    const resolved = findQuoteFile(name, dirs);
    if (!resolved) return null;
    try {
        return { text: fs.readFileSync(resolved, 'utf8'), path: resolved };
    } catch {
        return null;
    }
}

function wrap(body) {
    const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'preview.css'), 'utf8');
    // A neutral palette stands in for the VS Code theme variables when the output
    // is opened in an ordinary browser.
    const shim = `
:root {
  --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --vscode-font-size: 14px;
  --vscode-foreground: #1f1f1f;
  --vscode-editor-background: #ffffff;
  --vscode-editor-font-family: "SF Mono", Menlo, Consolas, monospace;
  --vscode-editor-font-size: 12.5px;
  --vscode-textLink-foreground: #0b5fbd;
  --vscode-descriptionForeground: #6b6b6b;
  --vscode-panel-border: #d6d6d6;
  --vscode-textCodeBlock-background: #f5f5f5;
  --vscode-editorWarning-foreground: #a86800;
  --vscode-editorError-foreground: #c02b2b;
}`;
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>QDoc Preview</title>
<style>${shim}
${css}</style></head>
<body><div class="qdoc-root"><main class="qdoc-content">
${body}
</main></div></body></html>`;
}

if (require.main === module) main(process.argv);
module.exports = { main };
