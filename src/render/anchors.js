'use strict';
/**
 * Cross-references within one preview.
 *
 * QDoc resolves a link target against every documented entity in the project, which
 * a preview cannot do. But a class or QML type is normally documented in a single
 * file, and the preview renders every comment in that file onto one page — so a link
 * from the `\class` comment to one of its members points at something already on
 * screen. Those links can be made live.
 *
 * This index maps the ways an author writes such a target onto the anchor the
 * renderer gave it. Anything not found stays inert, as before.
 *
 * Only same-page targets are resolved. `\l QWidget` from inside QString's
 * documentation still goes nowhere, because QWidget is not in this file.
 *
 * The matching rules follow `Tree::findNodeForTarget()` in
 * qdoc/src/qdoc/tree.cpp: QDoc splits a target on `::` and matches the whole path
 * against each enclosing scope, walking outwards. Two consequences are reproduced
 * here — an unqualified name resolves against the enclosing type, and a qualified
 * one never degrades to its last component.
 *
 * What a single file cannot offer, and QDoc can: members inherited from base
 * classes. QDoc prioritises the class hierarchy for class and QML-type contexts
 * (see the `prioritizeHierarchy` branch), so `\l someInheritedMethod()` resolves
 * there but stays inert here.
 */

/** Targets that are never member references. */
const EXTERNAL = /^(https?|ftp|mailto|file):/i;

/**
 * Reduces a written name to the form used as an index key: no parameter list, no
 * trailing `const`, whitespace collapsed.
 *
 * For a function signature the name is the last token before the parameter list, so
 * `qsizetype QString::size() const` yields `QString::size` and
 * `QString::QString(const char *)` yields `QString::QString`.
 */
function canonicalName(text) {
    if (!text) return '';
    let name = String(text).replace(/\s+/g, ' ').trim();

    // Drop the parameter list and anything after it.
    const paren = name.indexOf('(');
    if (paren !== -1) name = name.slice(0, paren).trim();

    // A conversion operator's name includes the type it converts to, space and all:
    // QDoc names `QFlags<Enum>::operator Int() const` `operator Int`, so the
    // final-token rule below must not run on it — the last token is the type, not
    // the name.
    const operatorAt = name.search(/\boperator\b/);
    if (operatorAt !== -1) {
        const qualifier = name.slice(0, operatorAt);
        const cut = qualifier.lastIndexOf('::');
        // Keep the enclosing type, drop any return type or template preamble before
        // it: `template <typename Enum> QFlags<Enum>::operator Int`.
        const scope = cut === -1 ? '' : qualifier.slice(0, cut + 2).split(' ').pop();
        return `${scope}${name.slice(operatorAt)}`.replace(/^[*&]+/, '').trim();
    }

    // What remains may still carry a return type or template preamble; the name is
    // the final token.
    const parts = name.split(' ');
    name = parts[parts.length - 1] || '';

    return name.replace(/^[*&]+/, '').trim();
}

/**
 * Every key a member should answer to, most specific first.
 *
 * `QtQuick::DragHandler::yAxis.minimum` also answers to
 * `DragHandler::yAxis.minimum`, `yAxis.minimum` and `minimum`, because authors
 * write the short form when linking within a type.
 */
function nameKeys(canonical) {
    if (!canonical) return [];
    const keys = [canonical];

    // Progressively drop leading namespace and class qualifiers.
    let rest = canonical;
    let cut = rest.indexOf('::');
    while (cut !== -1) {
        rest = rest.slice(cut + 2);
        if (rest) keys.push(rest);
        cut = rest.indexOf('::');
    }

    // A grouped QML property answers to its own leaf name too.
    const last = keys[keys.length - 1];
    if (last && last.includes('.')) {
        const leaf = last.slice(last.lastIndexOf('.') + 1);
        if (leaf) keys.push(leaf);
    }
    return keys;
}

/**
 * The name a link or `\sa` target names, reduced only as far as QDoc reduces one.
 *
 * A target is not a declaration: it has no return type to shed, so
 * `canonicalName`'s final-token rule must not run on it — `{Customizing Pane}`
 * names a page, not the `Pane` type. `findNodeForTarget()` (qdocdatabase.cpp)
 * looks the **whole** string up as a node name across the search order, then falls
 * back to `findPageNodeByTitle()` — which is how a multi-word title finds its
 * `\page`. The only reduction QDoc makes is chopping off a parameter list, in
 * `findFunctionNode()`, so that is the only one made here.
 */
function targetName(text) {
    const written = String(text || '').replace(/\s+/g, ' ').trim();
    if (!written) return '';
    // A signature still sheds its parameters; anything else stands as written.
    return written.includes('(') ? canonicalName(written) : written;
}

/**
 * The types a member is nested in, innermost first.
 *
 * The mirror image of `nameKeys`, which sheds *leading* qualifiers and throws the
 * prefix away: this sheds trailing ones and keeps it, so `NS::Foo::bar` yields
 * `['NS::Foo', 'NS']`. A member with no qualifier at all belongs to nothing and
 * yields an empty list.
 *
 * Every ancestor is listed, not just the immediate one. QDoc's `isInternal()`
 * consults only the immediate parent (node.cpp), but a class inside an internal
 * namespace is itself filtered out before the generator recurses into it, so in
 * terms of what a build produces the whole chain counts.
 */
function ownerKeys(canonical) {
    if (!canonical) return [];
    const owners = [];
    let rest = String(canonical);
    let cut = rest.lastIndexOf('::');
    while (cut !== -1) {
        rest = rest.slice(0, cut);
        if (rest) owners.push(rest);
        cut = rest.lastIndexOf('::');
    }
    return owners;
}

/**
 * The keys a topic contributes.
 *
 * @param {string} command topic command, without the backslash
 * @param {string} arg its argument, as written
 */
function keysForTopic(command, arg) {
    if (!arg) return [];

    // `\qmlproperty` and friends are `<type> <name>`; the name is what links point
    // at. Function-like topics go through canonicalName, which drops the signature.
    let text = arg;
    if (command === 'qmlproperty' || command === 'qmlattachedproperty') {
        const match = /^\S+\s+(.+)$/.exec(arg.trim());
        if (match) text = match[1];
    }

    const canonical = canonicalName(text);
    return nameKeys(canonical);
}

class AnchorIndex {
    constructor() {
        /** @type {Map<string, string>} key -> element id */
        this.byKey = new Map();
    }

    /** Registers `key` unless something already claims it: first wins, so a more
     * specific declaration is not displaced by a later bare name. */
    add(key, id) {
        if (!key || !id) return;
        if (!this.byKey.has(key)) this.byKey.set(key, id);
    }

    addAll(keys, id) {
        for (const key of keys) this.add(key, id);
    }

    /**
     * The anchor for a written link target, or null when this page does not hold it.
     *
     * @param {string} target
     * @returns {string|null}
     */
    lookup(target) {
        if (!target) return null;
        const raw = String(target).trim();
        if (!raw || EXTERNAL.test(raw) || raw.startsWith('#')) return null;
        // A page or file reference is not a member of this type.
        if (raw.includes('/') || /\.html?$/i.test(raw)) return null;

        // Exact text first: this is what `\target` and section titles register.
        if (this.byKey.has(raw)) return this.byKey.get(raw);

        const canonical = targetName(raw);
        // A qualified target must never be reduced to a bare name. QDoc splits the
        // target on `::` and matches the whole path against each enclosing scope in
        // turn (`Tree::findNodeForTarget` → `matchPathAndTarget`); no step drops a
        // qualifier. So `\l QByteArray::at()` fails to resolve rather than landing on
        // the `at` registered by `QString::at`, and failing to resolve is what this
        // returning null reproduces.
        //
        // Shedding *leading* qualifiers approximates the one place QDoc does it: it
        // tries `path[0]::path[1]` as a QML module plus type, which is how
        // `QtQuick::TableModel::rows` reaches a `TableModel::rows` declaration. QDoc
        // restricts that to QML types; here it applies generally, so a contrived
        // C++ target such as `QtQuick::QString::at` resolves where QDoc would not.
        // Harmless in practice, and it keeps the QML case working.
        const qualified = canonical.includes('::');

        for (const key of nameKeys(canonical)) {
            if (qualified && !key.includes('::')) break;
            if (this.byKey.has(key)) return this.byKey.get(key);
        }
        return null;
    }

    get size() {
        return this.byKey.size;
    }
}

/** Reverses the escaping `escapeAttr` applies, to recover a written target. */
function unescapeAttr(text) {
    return String(text)
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&gt;/g, '>')
        .replace(/&lt;/g, '<')
        .replace(/&amp;/g, '&');
}

/**
 * Gives every resolvable link an `href`, after all anchors are known.
 *
 * Links are emitted during rendering, before later comments in the file have been
 * seen, so resolution has to happen at the end. The markup matched here is produced
 * by this renderer and has a fixed shape, so a textual pass is safe and avoids
 * rendering everything twice.
 *
 * @param {string} html rendered body
 * @param {AnchorIndex} anchors
 * @returns {{html: string, resolved: number}}
 */
function resolveLinks(html, anchors) {
    if (!anchors || !anchors.size) return { html, resolved: 0 };
    let resolved = 0;

    const output = html.replace(
        /<a class="qdoc-link" title="([^"]*)" data-target="([^"]*)">/g,
        (whole, title, target) => {
            const id = anchors.lookup(unescapeAttr(target));
            if (!id) return whole;
            resolved++;
            return (
                `<a class="qdoc-link qdoc-link-resolved" href="#${id}" ` +
                `title="${title}" data-target="${target}">`
            );
        }
    );
    return { html: output, resolved };
}

module.exports = {
    AnchorIndex,
    canonicalName,
    targetName,
    nameKeys,
    ownerKeys,
    keysForTopic,
    resolveLinks,
    unescapeAttr,
};
