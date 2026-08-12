'use strict';
/**
 * Which comments in a file document something a build treats as internal.
 *
 * `\internal` is not only a property of the comment that carries it: QDoc marks the
 * node `Status::Internal`, and `Node::isInternal()` (node.cpp) also answers true for
 * a node whose *parent* is internal. So a member of an `\internal` class is internal
 * too, though its own comment says nothing.
 *
 * A member's class is usually documented in another comment in the same file — the
 * `\class` comment at the top of a `.cpp`, with the members below it — which is what
 * makes this answerable without QDoc's project-wide node tree. A class documented in
 * a different file is out of reach, and treated as not internal.
 *
 * Kept free of `vscode` so the linter, the CLIs and the unit tests can all use it.
 */

const { canonicalName, nameKeys, ownerKeys, keysForTopic } = require('../render/anchors');

/**
 * Topics that document a type, and so can own members.
 *
 * `\headerfile` is included because it is an `Aggregate` in QDoc too, but it never
 * matches an owner in practice: a header's members are qualified by their class, not
 * by the header.
 */
const TYPE_TOPICS = new Set([
    'class',
    'struct',
    'union',
    'namespace',
    'headerfile',
    'qmltype',
    'qmlclass',
    'qmlsingletontype',
    'qmluncreatabletype',
    'qmlvaluetype',
    'qmlbasictype',
]);

/**
 * The name a comment documents, reduced to index form, or `''`.
 *
 * A comment with no topic command documents the declaration that follows it, which
 * is how most Qt C++ members are written; `extractDocBlocks` has already found it.
 */
function documentedName(block, doc) {
    const topics = doc.topics || [];
    if (topics.length) {
        const keys = keysForTopic(topics[0].command, topics[0].arg);
        return keys.length ? keys[0] : '';
    }
    return canonicalName((block && block.followingDeclaration) || '');
}

/**
 * The names of every type in this file that a build treats as internal.
 *
 * @param {Array<{block: object, doc: object}>} parsed every comment in the file
 * @returns {Set<string>}
 */
function internalScopeIndex(parsed) {
    const names = new Set();
    for (const { block, doc } of parsed || []) {
        if (!doc || !doc.metas || !doc.metas.has('internal')) continue;

        const topics = doc.topics || [];
        if (!topics.length || !TYPE_TOPICS.has(topics[0].command)) continue;

        // `Node::isInternal()` exempts an abstract parent, so members of an abstract
        // internal base type are still generated — and still warned about. That
        // exemption is what makes QDoc's "Cannot link to property in internal type"
        // reachable at all, so it is not a detail to round off.
        if (doc.metas.has('abstract') || doc.metas.has('qmlabstract')) continue;

        // Registered under every short form as well: a member may be written
        // `Foo::bar` where the class was documented as `NS::Foo`.
        const name = documentedName(block, doc);
        for (const key of nameKeys(name)) names.add(key);
    }
    return names;
}

/**
 * Whether a build treats what this comment documents as internal — either because
 * the comment says `\internal`, or because a type it is nested in does.
 *
 * @param {object} block from `extractDocBlocks`
 * @param {object} doc from `parseDoc`
 * @param {Set<string>} index from `internalScopeIndex`
 */
function isInternalScope(block, doc, index) {
    if (doc && doc.isInternal) return true;
    if (!index || !index.size) return false;
    for (const owner of ownerKeys(documentedName(block, doc))) {
        if (index.has(owner)) return true;
    }
    return false;
}

module.exports = { internalScopeIndex, isInternalScope, documentedName, TYPE_TOPICS };
