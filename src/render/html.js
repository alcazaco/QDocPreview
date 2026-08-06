'use strict';
/**
 * Renders the parse tree to HTML for the preview webview.
 *
 * This is not QDoc's HTML. The preview aims for a faithful reading of the markup
 * rather than byte-identical output, so:
 *
 *   - Links render inert, carrying no `href` at all. The written target is kept in
 *     the `title` attribute and a `data-target` hook, so hovering still tells you
 *     where the link points.
 *   - Topic commands are turned into a synthesized page header.
 *   - Anything requiring QDoc's project-wide node tree renders as a placeholder.
 */

const { slugify } = require('../doc/parser');
const { TOPIC_TITLES } = require('../doc/commands');
const { resolveQuote } = require('../doc/quoter');
const { AnchorIndex, keysForTopic, canonicalName, nameKeys } = require('./anchors');
const { ruleForMessage } = require('../doc/rules');

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/'/g, '&#39;');
}

/**
 * @typedef {object} RenderContext
 * @property {(src: string) => (string|null)} resolveImage maps an image name to a
 *   URI the webview may load, or null when it cannot be found
 * @property {(src: string) => (string|null)} [resolveRawImage] the same, for a `src`
 *   inside raw HTML, which names a file in QDoc's output directory rather than one
 *   in `imagedirs`
 * @property {string[]} exampleDirs directories searched for snippets
 * @property {Map<string, string|null>} [fileSearchCache] remembers basename
 *   lookups across renders; lives on the resolver's config entry
 * @property {boolean} showUnsupported
 * @property {boolean} showTopicHeaders
 * @property {string} [configLabel] name of the qdocconf in effect
 */

class Renderer {
    /** @param {RenderContext} context */
    constructor(context) {
        this.ctx = context;
        this.headings = [];
        this.usedIds = new Set();
        /**
         * Anchors this page offers, so links between members of the same type can be
         * made live once every comment has been rendered.
         */
        this.anchors = new AnchorIndex();
        /**
         * Problems found while resolving files, reported alongside the parser's
         * so the linter can surface a missing image or snippet.
         * @type {Array<{message: string, offset: number|undefined, severity: string}>}
         */
        /**
         * Problems found while resolving files and checking generated text. Each is
         * tagged with a rule so the linter can act on them individually.
         * @type {Array<{message: string, offset: number|undefined, severity: string, rule: string}>}
         */
        this.problems = [];
        /** Parameter names referenced with `\a` in the block being rendered. */
        this.documentedParameters = new Set();
        /** Where each of those names appeared. */
        this.parameterOffsets = new Map();
        /** `\target` and `\keyword` names seen across the whole page. */
        this.seenTargets = new Map();
        /**
         * Segments of each quote session met so far, so a `\quotefromfile` split
         * across several listings reads and walks its file once.
         *
         * Held by the renderer rather than written onto the parse tree: the tree is
         * the parser's output and stays free of render state.
         * @type {WeakMap<object, string[]>}
         */
        this.quoteSegments = new WeakMap();
        /** Failures already reported for a session, by reason. @type {WeakMap<object, Set<string>>} */
        this.reportedQuoteFailures = new WeakMap();
    }

    /**
     * Records a problem, tagging it with the rule it belongs to so the linter can
     * apply the level configured for that rule.
     */
    report(message, offset, severity = 'warning') {
        this.problems.push({ message, offset, severity, rule: ruleForMessage(message) });
    }

    /**
     * Renders one parsed documentation block.
     * @param {ReturnType<import('../doc/parser').parseDoc>} doc
     * @param {number} index position of the block in the file
     */
    renderBlock(doc, index) {
        const parts = [];
        parts.push(`<section class="qdoc-block" id="qdoc-block-${index}" data-line="${doc.line || 0}">`);
        this.documentedParameters = new Set();
        this.parameterOffsets = new Map();
        this.currentBlockLine = doc.line || 0;

        if (this.ctx.showTopicHeaders) parts.push(this.renderTopicHeader(doc));
        parts.push(this.renderMetaBadges(doc));
        if (doc.brief && doc.brief.length) {
            parts.push(`<p class="qdoc-brief">${this.inline(doc.brief)}</p>`);
            this.checkBrief(doc);
        }
        parts.push(this.blocks(doc.body));
        this.checkSeeAlso(doc);
        this.checkDocumentedParameters(doc);
        parts.push('</section>');
        return parts.join('\n');
    }

    /**
     * QDoc appends a full stop to a `\brief` that lacks one and warns about it
     * (`htmlgenerator.cpp`). Only `.` satisfies it, so a brief ending in `!` or `?`
     * is reported too — which is what the build does.
     */
    checkBrief(doc) {
        const text = plainText(doc.brief);
        if (!text || text.endsWith('.')) return;
        this.report("'\\brief' statement does not end with a full stop.", doc.briefOffset, 'warning');
    }

    /** A `\sa` entry pointing at the thing being documented adds nothing. */
    checkSeeAlso(doc) {
        const own = new Set();
        for (const topic of doc.topics || []) {
            const canonical = canonicalName(
                topic.command === 'qmlproperty' || topic.command === 'qmlattachedproperty'
                    ? topic.arg.replace(/^\S+\s+/, '')
                    : topic.arg
            );
            if (canonical) for (const key of nameKeys(canonical)) own.add(key);
        }
        if (!own.size) return;

        const walk = (nodes) => {
            for (const node of nodes || []) {
                if (node.type === 'seealso') {
                    for (const link of node.links) {
                        if (own.has(canonicalName(link.target))) {
                            this.report(`Redundant link to self in \\sa command for ${link.target}`, node.offset, 'warning');
                        }
                    }
                }
                if (node.children) walk(node.children);
            }
        };
        walk(doc.body);
    }

    /**
     * Checks `\a` names against the parameter list, as `Generator` does with
     * "No such parameter". Only possible where the signature is known: a `\fn`,
     * `\qmlmethod` or `\macro` topic, or the declaration inferred for a topicless
     * comment. Anything else is skipped rather than guessed at.
     */
    checkDocumentedParameters(doc) {
        if (!this.documentedParameters.size) return;

        const signature = signatureFor(doc);
        if (!signature) return;
        // Templates, variadics and function-pointer parameters need a real C++
        // parser. Attempting them produced nonsense owners such as `Model>::data()`
        // and a flood of false reports, so anything that complex is left alone.
        if (/[<>]|\.\.\.|\(\s*\*/.test(signature)) return;
        const allowed = parameterNames(signature);
        // An empty parameter list may mean the signature was not parseable, so only
        // report when some names were recognised.
        if (!allowed.size) return;

        const owner = canonicalName(signature) || 'this function';
        for (const name of this.documentedParameters) {
            if (name && !allowed.has(name)) {
                this.report(`No such parameter '${name}' in ${owner}()`, this.parameterOffsets.get(name), 'warning');
            }
        }
    }

    // ------------------------------------------------------------ page header

    renderTopicHeader(doc) {
        if (!doc.topics.length) {
            if (doc.title) return `<h1 class="qdoc-title">${escapeHtml(doc.title)}</h1>`;
            // In a C++ source a comment without a topic command documents the
            // declaration that follows it, which is how QDoc's ClangCodeParser
            // ties the two together. Show that declaration as the heading.
            if (doc.followingDeclaration) {
                // Index the inferred signature as well. Most Qt C++ members are
                // documented without a topic command, so without this a link such as
                // `\l setBuffer()` in the class comment would find nothing.
                const keys = nameKeys(canonicalName(doc.followingDeclaration));
                const id = keys.length ? this.uniqueId(`m-${slugify(keys[0])}`) : null;
                if (id) this.anchors.addAll(keys, id);
                const idAttr = id ? ` id="${escapeAttr(id)}"` : '';

                // No caption: the signature says what this documents on its own.
                return (
                    `<h2 class="qdoc-signature qdoc-signature-inferred"${idAttr}>` +
                    `<code>${escapeHtml(doc.followingDeclaration)}</code></h2>`
                );
            }
            return '';
        }

        const out = [];

        // `\qmlpropertygroup` is not a topic in QDoc, so it arrives as a meta
        // command. Showing it as a heading keeps the group's name visible above the
        // properties it introduces.
        const group = (doc.metas.get('qmlpropertygroup') || [])[0];
        if (group) out.push(`<h1 class="qdoc-title">${escapeHtml(group)}</h1>`);

        for (const topic of doc.topics) {
            const { command, arg } = topic;
            const suffix = TOPIC_TITLES.get(command);

            // Anchor the heading and register every name a link might use for it.
            const keys = keysForTopic(command, arg);
            const anchorId = keys.length ? this.uniqueId(`m-${slugify(keys[0])}`) : null;
            if (anchorId) this.anchors.addAll(keys, anchorId);
            const idAttr = anchorId ? ` id="${escapeAttr(anchorId)}"` : '';

            if (command === 'page' || command === 'module' || command === 'group' ||
                command === 'example' || command === 'qmlmodule' || command === 'externalpage' ||
                command === 'attribution') {
                // `\page file.html [attribute]` keeps the whole line, so fall back
                // to just the file name when there is no `\title`.
                const title = doc.title || arg.split(/\s+/)[0];
                // The id has to be emitted here too: the anchor was registered
                // above, so omitting it left links pointing at nothing.
                out.push(`<h1 class="qdoc-title"${idAttr}>${escapeHtml(title)}</h1>`);
                if (doc.subtitle) {
                    out.push(`<p class="qdoc-subtitle">${escapeHtml(doc.subtitle)}</p>`);
                }
                if (command !== 'page' || !doc.title) {
                    out.push(
                        `<p class="qdoc-topicline"><span class="qdoc-cmd">\\${command}</span> ${escapeHtml(arg)}</p>`
                    );
                }
                continue;
            }

            if (command === 'fn' || command === 'macro' || command === 'qmlmethod' ||
                command === 'qmlattachedmethod' || command === 'qmlsignal' ||
                command === 'qmlattachedsignal') {
                out.push(
                    `<h2 class="qdoc-signature"${idAttr}><code>${escapeHtml(arg)}</code></h2>` +
                        (suffix ? `<p class="qdoc-kind">${escapeHtml(suffix)}</p>` : '')
                );
                continue;
            }

            if (command === 'qmlproperty' || command === 'qmlattachedproperty') {
                // The argument is `<type> <name>`. Rendered as `name : type`, which
                // is how the published documentation presents a QML property.
                const match = /^(\S+)\s+(.+)$/.exec(arg);
                const body = match
                    ? `<code>${escapeHtml(match[2])}</code>` +
                      ` <span class="qdoc-type-sep">:</span> ` +
                      `<code class="qdoc-type">${escapeHtml(match[1])}</code>`
                    : `<code>${escapeHtml(arg)}</code>`;
                out.push(
                    `<h2 class="qdoc-member"${idAttr}>${body}` +
                        (suffix ? ` <span class="qdoc-kind-inline">${escapeHtml(suffix)}</span>` : '') +
                        '</h2>'
                );
                continue;
            }

            if (command === 'enum' || command === 'typedef' || command === 'typealias' ||
                command === 'property' || command === 'variable' || command === 'qmlenum') {
                out.push(
                    `<h2 class="qdoc-member"${idAttr}><code>${escapeHtml(arg)}</code>` +
                        (suffix ? ` <span class="qdoc-kind-inline">${escapeHtml(suffix)}</span>` : '') +
                        '</h2>'
                );
                continue;
            }

            // Type-level topics: `\class QString` reads as "QString Class".
            const title = suffix ? `${arg} ${suffix}` : arg;
            out.push(`<h1 class="qdoc-title"${idAttr}>${escapeHtml(title)}</h1>`);
        }
        return out.join('\n');
    }

    renderMetaBadges(doc) {
        const badges = [];
        const meta = doc.metas;
        const first = (key) => (meta.get(key) || [])[0];

        if (meta.has('internal')) badges.push(['internal', 'Internal']);
        if (meta.has('deprecated')) {
            const since = first('deprecated');
            badges.push(['deprecated', since ? `Deprecated since ${since}` : 'Deprecated']);
        }
        if (meta.has('preliminary')) badges.push(['preliminary', 'Preliminary']);
        if (meta.has('since')) badges.push(['since', `Since ${first('since')}`]);
        if (meta.has('inmodule')) badges.push(['module', first('inmodule')]);
        if (meta.has('inqmlmodule')) badges.push(['module', `import ${first('inqmlmodule')}`]);
        if (meta.has('nativetype')) badges.push(['inherits', `Native type ${first('nativetype')}`]);
        if (meta.has('qtvariable')) badges.push(['module', `QT += ${first('qtvariable')}`]);
        if (meta.has('inheaderfile')) badges.push(['header', `#include <${first('inheaderfile')}>`]);
        if (meta.has('inherits')) badges.push(['inherits', `Inherits ${first('inherits')}`]);
        if (meta.has('relates')) badges.push(['relates', `Relates to ${first('relates')}`]);
        if (meta.has('threadsafe')) badges.push(['thread', 'Thread safe']);
        if (meta.has('reentrant')) badges.push(['thread', 'Reentrant']);
        if (meta.has('nonreentrant')) badges.push(['thread', 'Non-reentrant']);
        if (meta.has('readonly')) badges.push(['flag', 'read-only']);
        if (meta.has('required')) badges.push(['flag', 'required']);
        if (meta.has('qmldefault')) badges.push(['flag', 'default property']);
        if (meta.has('abstract') || meta.has('qmlabstract')) badges.push(['flag', 'abstract']);
        if (meta.has('overload')) {
            // `\overload primary` designates the overload that carries the family's
            // documentation; `\overload someFunction()` names the one to link to.
            const target = first('overload');
            if (target === 'primary') badges.push(['flag', 'primary overload']);
            else if (target) badges.push(['flag', `overloads ${target}`]);
            else badges.push(['flag', 'overload']);
        }
        if (meta.has('default')) badges.push(['flag', `default: ${first('default')}`]);
        for (const group of meta.get('ingroup') || []) badges.push(['group', group]);

        if (!badges.length) return '';
        return (
            '<p class="qdoc-badges">' +
            badges
                .map(([kind, text]) => `<span class="qdoc-badge qdoc-badge-${kind}">${escapeHtml(text)}</span>`)
                .join(' ') +
            '</p>'
        );
    }

    // ------------------------------------------------------------ block level

    blocks(nodes) {
        return (nodes || []).map((node) => this.block(node)).join('\n');
    }

    block(node) {
        switch (node.type) {
            case 'para':
                return `<p>${this.inline(node.children)}</p>`;

            case 'heading': {
                const id = this.uniqueId(node.id || slugify(node.text));
                this.headings.push({ level: node.level, text: node.text, id });
                // `\l {Some Section}` links by title, so register the text as well.
                this.anchors.add(node.text, id);
                this.anchors.add(slugify(node.text), id);
                const tag = `h${Math.min(node.level + 1, 6)}`;
                // A section title is a paragraph in QDoc, so it may hold formatting.
                // `text` remains the plain form the anchors above are keyed on.
                const body = node.children ? this.inline(node.children) : escapeHtml(node.text);
                return `<${tag} id="${escapeAttr(id)}" class="qdoc-section">${body}</${tag}>`;
            }

            case 'code':
                return this.codeBlock(node.text, node.lang, node.bad);

            case 'quote':
                return this.quoteBlock(node);

            case 'codegroup':
                return this.codeGroup(node);

            case 'list':
                return this.list(node);

            case 'table':
                return this.table(node);

            case 'valuelist':
                return this.valueList(node);

            case 'admonition': {
                const label = {
                    note: 'Note',
                    warning: 'Warning',
                    important: 'Important',
                }[node.kind];
                const body = this.blocks(node.children);
                if (label) {
                    return (
                        `<div class="qdoc-admonition qdoc-${node.kind}">` +
                        `<span class="qdoc-admonition-label">${label}:</span> ${stripOuterPara(body)}</div>`
                    );
                }
                return `<div class="qdoc-admonition qdoc-${node.kind}">${body}</div>`;
            }

            case 'details':
                return (
                    `<details class="qdoc-details"><summary>${this.inline(node.summary)}</summary>` +
                    `${this.blocks(node.children)}</details>`
                );

            case 'div':
                return `<div class="qdoc-div" data-attrs="${escapeAttr(node.attrs || '')}">${this.blocks(node.children)}</div>`;

            case 'raw':
                return this.rawHtml(node.html);

            case 'hr':
                return '<hr>';

            case 'image':
                return this.image(node);

            case 'caption':
                return `<p class="qdoc-caption">${escapeHtml(node.text)}</p>`;

            case 'seealso': {
                // `Generator::generateAlsoList()` appends `TextUtils::separator()` after
                // each entry, outside the link, and the closing full stop comes from it
                // too — so two entries read "A and B." and three "A, B, and C.".
                const count = node.links.length;
                const links = node.links
                    .map(
                        (l, i) =>
                            this.link(l.target, escapeHtml(l.text || l.target)) +
                            listSeparator(i, count)
                    )
                    .join('');
                return `<p class="qdoc-seealso"><span class="qdoc-seealso-label">See also</span> ${links}</p>`;
            }

            case 'toc':
                // `\toc`..`\endtoc` feeds the project-wide `<project>_toc.xml`;
                // `HtmlGenerator` skips from `TableOfContentsLeft` straight to
                // `TableOfContentsRight`, so the page shows nothing. The children are
                // still walked, to register the links they name.
                this.blocks(node.children);
                return '';

            case 'compares':
                return (
                    `<div class="qdoc-compares"><p class="qdoc-compares-kind">Compares ${escapeHtml(node.kind)}</p>` +
                    `<pre>${escapeHtml(node.text)}</pre></div>`
                );

            case 'badmarkup':
                return this.badMarkup(node, false);

            case 'sectionmarker':
                // The name a caller passes to `\include`. Rendered as a quiet rule so
                // the boundaries of each includable part are visible without competing
                // with the documentation itself.
                return (
                    `<div class="qdoc-section-marker" title="Included with \\include ` +
                    `&lt;file&gt; ${escapeAttr(node.name)}">` +
                    `<span class="qdoc-section-marker-name">${escapeHtml(node.name)}</span></div>`
                );

            case 'placeholder':
                if (node.problem) {
                    this.report(node.problem, node.offset, 'warning');
                    // Say what is actually wrong. The generic "not available in
                    // preview" note belongs to commands the preview cannot support,
                    // not to a file it simply could not find.
                    return this.placeholder(`\\${node.command} ${node.args}`, node.problem);
                }
                return this.placeholder(node.command, node.args);

            case 'anchor':
                // `\target` and `\keyword` are exactly what links point at.
                this.anchors.add(node.name, node.id);
                this.anchors.add(node.id, node.id);
                return `<span class="qdoc-anchor" id="${escapeAttr(node.id)}"></span>`;

            default:
                return '';
        }
    }

    list(node) {
        const items = node.items
            .map((item) => {
                const body = this.blocks(item.children);
                if (item.tag) {
                    return `<dt>${escapeHtml(item.tag)}</dt><dd>${body}</dd>`;
                }
                return `<li>${collapseSingleParagraph(body)}</li>`;
            })
            .join('\n');

        if (node.style === 'bullet') return `<ul>${items}</ul>`;
        const typeAttr = {
            numeric: '1',
            'lower-alpha': 'a',
            'upper-alpha': 'A',
            'lower-roman': 'i',
            'upper-roman': 'I',
        }[node.style];
        const start = node.start && node.start !== 1 ? ` start="${node.start}"` : '';
        return `<ol type="${typeAttr || '1'}"${start}>${items}</ol>`;
    }

    table(node) {
        const rows = node.rows
            .map((row) => {
                const tag = row.header ? 'th' : 'td';
                const cells = row.cells
                    .map((cell) => {
                        const attrs = [];
                        if (cell.span && cell.span.colspan > 1) attrs.push(`colspan="${cell.span.colspan}"`);
                        if (cell.span && cell.span.rowspan > 1) attrs.push(`rowspan="${cell.span.rowspan}"`);
                        const open = attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
                        return `${open}${collapseSingleParagraph(this.blocks(cell.children))}</${tag}>`;
                    })
                    .join('');
                return `<tr>${cells}</tr>`;
            })
            .join('\n');
        const caption = node.caption ? `<caption>${escapeHtml(node.caption)}</caption>` : '';
        return `<table class="qdoc-table">${caption}${rows}</table>`;
    }

    valueList(node) {
        const rows = node.items
            .map((item) => {
                const since = item.since
                    ? ` <span class="qdoc-badge qdoc-badge-since">since ${escapeHtml(item.since)}</span>`
                    : '';
                return (
                    `<tr><td class="qdoc-value-name"><code>${escapeHtml(item.name)}</code>${since}</td>` +
                    `<td>${collapseSingleParagraph(this.blocks(item.children))}</td></tr>`
                );
            })
            .join('\n');
        return `<table class="qdoc-table qdoc-valuelist"><tr><th>Constant</th><th>Description</th></tr>${rows}</table>`;
    }

    codeBlock(text, lang, bad) {
        const cls = ['qdoc-code'];
        if (bad) cls.push('qdoc-badcode');
        const body = highlight(text, lang);
        const label = bad ? '<span class="qdoc-code-label">avoid</span>' : '';
        return `<div class="${cls.join(' ')}">${label}<pre><code>${body}</code></pre></div>`;
    }

    /**
     * Renders a run of adjacent code constructs as the single listing QDoc makes of it.
     *
     * QDoc concatenates the marked-up text onto one atom, so there is one block however
     * many commands produced it. The parts are resolved here rather than while parsing,
     * because that is where the files are read.
     */
    codeGroup(node) {
        const chunks = [];
        const paths = [];
        const failures = [];
        let lang = null;

        for (const part of node.parts) {
            if (part.kind === 'dots' || part.kind === 'codeline') {
                // `case CMD_DOTS`/`CMD_CODELINE`: a trailing blank line is dropped before
                // the gap is written, so the gap does not float away from the code.
                if (chunks.length && chunks[chunks.length - 1].endsWith('\n')) {
                    chunks[chunks.length - 1] = chunks[chunks.length - 1].slice(0, -1);
                }
                chunks.push(part.kind === 'dots' ? `${' '.repeat(part.indent)}...` : '');
                continue;
            }
            if (part.kind === 'text') {
                chunks.push(part.text);
                if (!lang) lang = part.lang || null;
                continue;
            }
            const result = this.resolveQuotePart(part);
            if (!result.ok) {
                failures.push({ part, reason: result.reason });
                continue;
            }
            // A group that only skips prints nothing. An empty chunk would show as a
            // blank line and would defeat the gap's trailing-newline chop above.
            if (!result.text.trim()) continue;
            chunks.push(result.text);
            if (!paths.includes(result.path)) paths.push(result.path);
            // The language belongs to the atom, and only its creator sets one:
            // `concatenateString()` cannot change it. So the first part decides.
            if (!lang) lang = part.lang || result.lang || null;
        }

        // Nothing resolved: show what was asked for rather than an empty listing.
        if (!chunks.length) {
            return failures.map((f) => this.placeholder(writtenQuote(f.part), f.reason)).join('\n');
        }

        const source = paths.length
            ? `<div class="qdoc-code-source">${escapeHtml(paths.map(shortenPath).join(', '))}</div>`
            : '';
        return source + this.codeBlock(chunks.join('\n'), lang, false);
    }

    /**
     * Resolves one quote, reporting a failure at the place it was written.
     *
     * A `\quotefromfile` split across several listings resolves once per listing, so
     * a file that cannot be read would otherwise be reported once per listing too.
     * The complaint is about the command, and there is only one command, so it is
     * made once per session and reason.
     */
    resolveQuotePart(node) {
        const result = resolveQuote(
            node,
            this.ctx.exampleDirs || [],
            this.quoteSegments,
            this.ctx.fileSearchCache
        );
        if (result.ok) return result;

        const seen = node.session ? this.reportedQuoteFailures : null;
        const key = node.session ? result.reason : null;
        if (!seen || !seen.has(node.session) || !seen.get(node.session).has(key)) {
            this.report(result.reason, node.offset, 'warning');
            if (seen) {
                if (!seen.has(node.session)) seen.set(node.session, new Set());
                seen.get(node.session).add(key);
            }
        }
        return result;
    }

    quoteBlock(node) {
        const result = this.resolveQuotePart(node);
        if (!result.ok) {
            return this.placeholder(writtenQuote(node), result.reason);
        }
        // A group that only skips, or whose patterns never matched, is a listing with
        // no content. Emitting the source label over an empty block would be worse
        // than emitting nothing.
        if (!result.text.trim()) return '';
        const source = `<div class="qdoc-code-source">${escapeHtml(shortenPath(result.path))}</div>`;
        // An explicit `[language]` on the command beats the one the file extension
        // implies, which is the whole point of the argument.
        return source + this.codeBlock(result.text, node.lang || result.lang, false);
    }

    /**
     * Renders an image.
     *
     * The `alt` attribute is always written, because that is the text screen
     * readers use. What the setting controls is whether the description is *also*
     * shown to a sighted reader, which is useful while writing but noise when
     * reading:
     *
     *   caption — a visible line under the image (default)
     *   hover   — a `title` tooltip only
     *   hidden  — nothing visible
     */
    image(node) {
        const alt = node.alt || '';
        const command = node.inline ? '\\inlineimage' : '\\image';

        // Reported independently of whether the file exists, as QDoc does: the
        // description is checked while parsing, the file while generating.
        if (node.missingAltText && this.ctx.reportMissingAltText) {
            this.report(
                `${command} ${node.src} is without a textual description, ` +
                    'QDoc will not generate an alt text for the image.',
                node.offset,
                'warning'
            );
        }

        const uri = this.ctx.resolveImage ? this.ctx.resolveImage(node.src) : null;
        if (!uri) {
            this.report(`Missing image: ${node.src}`, node.offset, 'warning');
            return this.placeholder(`${command} ${node.src}`, 'image not found in imagedirs');
        }

        const mode = this.ctx.altTextDisplay || 'caption';
        const cls = node.inline ? 'qdoc-inlineimage' : 'qdoc-image';
        const title = mode === 'hover' && alt ? ` title="${escapeAttr(alt)}"` : '';
        const img = `<img class="${cls}" src="${escapeAttr(uri)}" alt="${escapeAttr(alt)}"${title}>`;

        // An inline image sits inside a paragraph, so it cannot carry a caption.
        // The description becomes a tooltip instead, unless it is meant to be
        // hidden entirely.
        if (node.inline) {
            if (mode === 'hidden' || !alt) return img;
            return mode === 'hover'
                ? img
                : `<span class="qdoc-inlineimage-wrap" title="${escapeAttr(alt)}">${img}</span>`;
        }

        let caption = '';
        if (mode === 'caption') {
            if (alt) {
                caption = `<figcaption class="qdoc-alt">${escapeHtml(alt)}</figcaption>`;
            } else if (node.missingAltText) {
                // Make the omission visible; this is the cue to add a description.
                caption =
                    '<figcaption class="qdoc-alt qdoc-alt-missing">no alt text</figcaption>';
            }
        }
        return `<figure class="qdoc-figure">${img}${caption}</figure>`;
    }

    /**
     * Emits raw HTML — a `\raw` block, or a macro defined only for the HTML format,
     * such as `\youtube` — with any image it names pointed at a file that exists.
     *
     * QDoc copies an `Atom::RawString` out untouched (`htmlgenerator.cpp`, `case
     * Atom::RawString`), and can afford to: it writes the page next to the `images`
     * directory the raw HTML refers to. A preview renders from nowhere in
     * particular, so a relative `src` would resolve against the webview's own origin
     * and load nothing. Rewriting it is a host concern, not a divergence from QDoc.
     *
     * Everything else in the string is left exactly as written, including a `src`
     * that cannot be resolved: the author asked for this HTML verbatim.
     */
    rawHtml(html) {
        const resolve = this.ctx.resolveRawImage;
        if (!resolve || !html || !html.includes('src')) return html;

        return html.replace(
            /(\ssrc\s*=\s*)("([^"]*)"|'([^']*)')/gi,
            (whole, prefix, quoted, double, single) => {
                const src = double !== undefined ? double : single;
                const uri = resolve(src);
                return uri ? `${prefix}"${escapeAttr(uri)}"` : whole;
            }
        );
    }

    /**
     * Marks markup the parser could not make sense of, at the place it appears.
     *
     * Distinct from `placeholder()`: that one means "the preview cannot do this",
     * whereas this means "this looks wrong". The written text is shown so a typo such
     * as `\\macOS` is visible for what it is, with the explanation in the tooltip.
     */
    badMarkup(node, inline) {
        // A rule turned off should leave no trace in the preview either.
        if (this.ctx.showProblem && !this.ctx.showProblem(node)) return '';
        const severity = node.severity === 'error' ? 'error' : 'warning';
        const label = node.text ? escapeHtml(node.text) : '';
        const title = escapeAttr(node.message || 'Problem in this markup');

        if (inline) {
            return (
                `<span class="qdoc-bad qdoc-bad-${severity}" title="${title}">` +
                `${label || '&#9888;'}</span>`
            );
        }
        return (
            `<div class="qdoc-bad-block qdoc-bad-${severity}" role="note" title="${title}">` +
            (label ? `<code>${label}</code> ` : '') +
            `<span class="qdoc-bad-message">${escapeHtml(node.message || '')}</span></div>`
        );
    }

    placeholder(command, detail) {
        if (!this.ctx.showUnsupported) return '';
        const label = command.startsWith('\\') ? command : `\\${command}${detail ? ` ${detail}` : ''}`;
        const note = command.startsWith('\\') && detail ? ` — ${detail}` : '';
        return (
            '<div class="qdoc-placeholder" role="note">' +
            `<code>${escapeHtml(label)}</code><span class="qdoc-placeholder-note">${escapeHtml(note || ' — not available in preview')}</span>` +
            '</div>'
        );
    }

    // ----------------------------------------------------------- inline level

    inline(nodes) {
        return (nodes || []).map((node) => this.inlineNode(node)).join('');
    }

    inlineNode(node) {
        switch (node.type) {
            case 'text':
                return escapeHtml(node.value);

            case 'code':
                return `<code class="qdoc-inline-code">${escapeHtml(node.text)}</code>`;

            case 'format': {
                const inner = this.inline(node.children);
                switch (node.style) {
                    case 'bold':
                        return `<b>${inner}</b>`;
                    case 'italic':
                        return `<i>${inner}</i>`;
                    case 'parameter':
                        // `\a` names what a parameter is called; remembered so it can be
                        // checked against the signature once the block is rendered.
                        this.documentedParameters.add(
                            node.children.map((c) => c.value || '').join('').trim()
                        );
                        if (node.offset !== undefined) {
                            this.parameterOffsets.set(
                                node.children.map((c) => c.value || '').join('').trim(),
                                node.offset
                            );
                        }
                        return `<i class="qdoc-parameter">${inner}</i>`;
                    case 'teletype':
                        return `<code>${inner}</code>`;
                    case 'subscript':
                        return `<sub>${inner}</sub>`;
                    case 'superscript':
                        return `<sup>${inner}</sup>`;
                    case 'underline':
                        return `<u>${inner}</u>`;
                    case 'uicontrol':
                        return `<span class="qdoc-uicontrol">${inner}</span>`;
                    case 'trademark':
                        return `${inner}<sup class="qdoc-tm">&trade;</sup>`;
                    case 'index':
                        return inner;
                    case 'span':
                        return `<span class="${escapeAttr(node.cls || '')}">${inner}</span>`;
                    case 'notranslate':
                        // Marks the text as not translatable and, unlike `\c` and
                        // `\tt`, styles it in no way at all.
                        return `<span class="qdoc-notranslate">${inner}</span>`;
                    default:
                        return inner;
                }
            }

            case 'link':
                return this.link(node.target, this.inline(node.children), node.params);

            case 'image':
                return this.image(node);

            case 'anchor':
                this.noteTarget(node);
                this.anchors.add(node.name, node.id);
                this.anchors.add(node.id, node.id);
                return `<span class="qdoc-anchor" id="${escapeAttr(node.id)}"></span>`;

            case 'badmarkup':
                return this.badMarkup(node, true);

            case 'parameter':
                // An argument the including file supplies. Shown as itself, since
                // there is nothing to substitute when the fragment is read alone.
                return (
                    `<span class="qdoc-include-argument" title="Argument ${node.index} of ` +
                    `\\include, supplied by the including file">\\${node.index}</span>`
                );

            case 'unresolvedmacro': {
                // Defined in the `.qdocconf`, but its value reads a variable only the
                // build sets, so there is nothing to expand to. Showing the name makes
                // the difference from a genuinely empty value visible, and naming the
                // variable says how to fill it in.
                const missing = (node.variables || []).map((v) => `$${v}`).join(', ');
                const hint = missing
                    ? `\\${node.name} expands to ${missing}, which the documentation ` +
                      'build supplies. Set it under qdocPreview.configVars to see the value.'
                    : `\\${node.name} is defined with an empty value.`;
                return (
                    `<span class="qdoc-unresolved-macro" title="${escapeAttr(hint)}">` +
                    `\\${escapeHtml(node.name)}</span>`
                );
            }

            case 'br':
                return '<br>';

            case 'raw':
                return this.rawHtml(node.html);

            default:
                return '';
        }
    }

    /**
     * Links render inert. Resolving a QDoc target needs the whole project's node
     * tree, so the preview shows where the link points instead of following it.
     */
    link(target, innerHtml, params) {
        const hint = params ? `${params}: ${target}` : target;
        // No `href`: an anchor with one pointing at `#` navigates to the top of the
        // document, which scrolled the preview away from what you were reading.
        // Suppressing that in script is not an option either, because the webview's
        // Content-Security-Policy allows only nonce-tagged scripts, so an inline
        // `onclick` never runs. Leaving the attribute off means there is nothing to
        // navigate to in the first place, whether or not the script loads.
        return (
            `<a class="qdoc-link" title="${escapeAttr(hint)}" ` +
            `data-target="${escapeAttr(target)}">${innerHtml}</a>`
        );
    }

    /**
     * Records a link target, reporting a name used twice on the page. A repeat makes
     * one of them unreachable, so QDoc warns; the parser only sees a single comment,
     * which is why this lives here.
     */
    noteTarget(node) {
        if (!node.name) return;
        if (this.seenTargets.has(node.name)) {
            this.report(`Duplicate target name '${node.name}'. The previous occurrence is here: ` +
                    `line ${this.seenTargets.get(node.name) + 1}`, node.offset, 'warning');
            return;
        }
        this.seenTargets.set(node.name, this.currentBlockLine || 0);
    }

    uniqueId(base) {
        let id = base || 'section';
        let n = 2;
        while (this.usedIds.has(id)) id = `${base}-${n++}`;
        this.usedIds.add(id);
        return id;
    }
}

// -------------------------------------------------------------------- helpers

/** The plain text of an inline run, for checks that look at wording. */
function plainText(nodes) {
    let out = '';
    for (const node of nodes || []) {
        if (node.type === 'text') out += node.value;
        else if (node.type === 'code') out += node.text;
        else if (node.children) out += plainText(node.children);
    }
    return out.trim();
}

/**
 * The signature a block documents, when one is known: the argument of a
 * function-like topic, or the declaration inferred for a topicless comment.
 */
function signatureFor(doc) {
    for (const topic of doc.topics || []) {
        if (
            topic.command === 'fn' ||
            topic.command === 'macro' ||
            topic.command === 'qmlmethod' ||
            topic.command === 'qmlattachedmethod' ||
            topic.command === 'qmlsignal' ||
            topic.command === 'qmlattachedsignal'
        ) {
            return topic.arg;
        }
    }
    // Only for a comment with no topic at all; otherwise the declaration below is
    // unrelated to what this comment documents.
    if (!(doc.topics || []).length && doc.followingDeclaration) return doc.followingDeclaration;
    return null;
}

/**
 * Parameter names in a signature. Takes the last identifier of each comma-separated
 * parameter, which is where the name sits in both C++ and QML declarations.
 */
function parameterNames(signature) {
    const names = new Set();
    const open = signature.indexOf('(');
    if (open === -1) return names;

    let depth = 0;
    let end = -1;
    for (let i = open; i < signature.length; i++) {
        if (signature[i] === '(') depth++;
        else if (signature[i] === ')') {
            depth--;
            if (depth === 0) {
                end = i;
                break;
            }
        }
    }
    if (end === -1) return names;

    // Split on top-level commas, so `QMap<K, V> m` stays one parameter.
    const parameters = [];
    let current = '';
    let nesting = 0;
    for (const ch of signature.slice(open + 1, end)) {
        if ('<([{'.includes(ch)) nesting++;
        else if ('>)]}'.includes(ch)) nesting--;
        if (ch === ',' && nesting === 0) {
            parameters.push(current);
            current = '';
        } else current += ch;
    }
    parameters.push(current);

    for (const parameter of parameters) {
        // Drop a default value, then take the trailing identifier.
        const withoutDefault = parameter.split('=')[0];
        const identifiers = withoutDefault.match(/[A-Za-z_][A-Za-z0-9_]*/g);
        if (!identifiers || !identifiers.length) continue;
        const name = identifiers[identifiers.length - 1];
        // A bare type such as `int` or `QString` names nothing.
        if (/^(int|bool|char|short|long|float|double|void|unsigned|signed|const|auto)$/.test(name)) {
            continue;
        }
        if (withoutDefault.trim() === name && /^[A-Z]/.test(name)) continue;
        names.add(name);
    }
    return names;
}

/** `<p>x</p>` -> `x`, so list items and table cells stay compact. */
function collapseSingleParagraph(html) {
    const trimmed = html.trim();
    const m = /^<p>([\s\S]*)<\/p>$/.exec(trimmed);
    if (m && !m[1].includes('<p>')) return m[1];
    return trimmed;
}

function stripOuterPara(html) {
    return collapseSingleParagraph(html);
}

/**
 * Punctuation following item `index` of an English list of `count` items, mirroring
 * `TextUtils::separator()` and the `TextUtils::comma()` it delegates to.
 *
 * QDoc writes its "See also" list as prose rather than as an enumeration: two items
 * are joined with "and", three or more take the Oxford comma, and the list closes
 * with a full stop.
 */
function listSeparator(index, count) {
    // `separator()`: the last item ends the sentence.
    if (index === count - 1) return '.';
    // `comma()`: a pair needs no comma.
    if (count === 2) return ' and ';
    if (index === 0 || index < count - 2) return ', ';
    return ', and ';
}

/** The command a quote node or part was written as, for a placeholder that failed. */
function writtenQuote(node) {
    if (node.mode === 'snippet') return `\\snippet ${node.file} ${node.identifier}`;
    return `\\${node.mode === 'open' ? 'quotefromfile' : node.mode} ${node.file}`;
}

/** Trims a long path for display, accepting either separator. */
function shortenPath(p) {
    const parts = String(p).split(/[/\\]/);
    return parts.length > 4 ? `…/${parts.slice(-3).join('/')}` : String(p);
}

const CPP_KEYWORDS = new Set([
    'alignas', 'alignof', 'auto', 'bool', 'break', 'case', 'catch', 'char', 'class',
    'concept', 'const', 'consteval', 'constexpr', 'constinit', 'const_cast',
    'continue', 'co_await', 'co_return', 'co_yield', 'decltype', 'default',
    'delete', 'do', 'double', 'dynamic_cast', 'else', 'enum', 'explicit',
    'export', 'extern', 'false', 'float', 'for', 'friend', 'goto', 'if',
    'inline', 'int', 'long', 'mutable', 'namespace', 'new', 'noexcept',
    'nullptr', 'operator', 'private', 'protected', 'public', 'register',
    'reinterpret_cast', 'requires', 'return', 'short', 'signed', 'sizeof',
    'static', 'static_assert', 'static_cast', 'struct', 'switch', 'template',
    'this', 'thread_local', 'throw', 'true', 'try', 'typedef', 'typeid',
    'typename', 'union', 'unsigned', 'using', 'virtual', 'void', 'volatile',
    'while', 'emit', 'signals', 'slots', 'Q_OBJECT', 'Q_PROPERTY', 'override',
    'final',
]);

const QML_KEYWORDS = new Set([
    'import', 'as', 'property', 'signal', 'function', 'readonly', 'default',
    'alias', 'var', 'let', 'const', 'int', 'real', 'string', 'bool', 'color',
    'true', 'false', 'null', 'undefined', 'if', 'else', 'for', 'while',
    'return', 'on', 'component', 'required', 'pragma', 'enum',
]);

/**
 * Minimal syntax highlighting. Enough to make code blocks readable without
 * pulling in a dependency; it deliberately does not try to be a real lexer.
 */
function highlight(text, lang) {
    const escaped = escapeHtml(text);
    if (!lang) return escaped;

    const keywords =
        lang === 'cpp' ? CPP_KEYWORDS : lang === 'qml' || lang === 'javascript' ? QML_KEYWORDS : null;

    // Split off strings and comments first so keywords inside them are left be.
    const pattern = /(&quot;(?:[^&\\]|\\.|&(?!quot;))*&quot;|&#39;(?:[^&\\]|\\.)*&#39;|\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)/g;
    const segments = escaped.split(pattern);

    return segments
        .map((segment, index) => {
            if (index % 2 === 1) {
                const isComment =
                    segment.startsWith('//') || segment.startsWith('/*') || segment.startsWith('#');
                return `<span class="${isComment ? 'hl-comment' : 'hl-string'}">${segment}</span>`;
            }
            let out = segment;
            if (keywords) {
                out = out.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, (word) =>
                    keywords.has(word) ? `<span class="hl-keyword">${word}</span>` : word
                );
            }
            out = out.replace(/\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g, '<span class="hl-number">$1</span>');
            return out;
        })
        .join('');
}

module.exports = { Renderer, escapeHtml, escapeAttr, highlight };
