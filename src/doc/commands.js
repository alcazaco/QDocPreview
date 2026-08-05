'use strict';
/**
 * QDoc command tables.
 *
 * The names come from the tables in QDoc itself: `cmds[]` in
 * qdoc/src/qdoc/docparser.cpp for markup commands, and the `COMMAND_*`
 * constants in cppcodeparser.cpp / codeparser.cpp for topic and meta commands.
 * Keeping the three sets separate matters because the parser has to know whether
 * a backslash word introduces markup, names the thing being documented (topic),
 * or annotates it (meta).
 */

/**
 * Inline formatting commands: each takes a single argument and wraps it.
 * Maps command name -> the logical style the renderer applies.
 */
const INLINE_FORMATS = new Map([
    ['b', 'bold'],
    ['bold', 'bold'],
    ['i', 'italic'],
    ['e', 'italic'],
    ['a', 'parameter'],
    ['c', 'teletype'],
    ['tt', 'teletype'],
    ['sub', 'subscript'],
    ['sup', 'superscript'],
    ['underline', 'underline'],
    ['uicontrol', 'uicontrol'],
    ['tm', 'trademark'],
    ['index', 'index'],
]);

/** Commands that open a block terminated by a matching `\end...`. */
const BLOCK_PAIRS = new Map([
    ['list', 'endlist'],
    ['table', 'endtable'],
    ['code', 'endcode'],
    ['badcode', 'endcode'],
    ['qml', 'endqml'],
    ['cpp', 'endcpp'],
    ['cpptext', 'endcpptext'],
    ['div', 'enddiv'],
    ['quotation', 'endquotation'],
    ['legalese', 'endlegalese'],
    ['sidebar', 'endsidebar'],
    ['footnote', 'endfootnote'],
    ['details', 'enddetails'],
    ['omit', 'endomit'],
    ['raw', 'endraw'],
    ['link', 'endlink'],
    ['compareswith', 'endcompareswith'],
    ['toc', 'endtoc'],
    ['section1', 'endsection1'],
    ['section2', 'endsection2'],
    ['section3', 'endsection3'],
    ['section4', 'endsection4'],
]);

/** Commands whose body is verbatim text rather than QDoc markup. */
const VERBATIM_BLOCKS = new Set(['code', 'badcode', 'qml', 'cpp', 'cpptext', 'raw', 'omit']);

/** Admonition-style blocks rendered as a callout. */
const ADMONITIONS = new Map([
    ['note', 'note'],
    ['warning', 'warning'],
    ['important', 'important'],
    ['legalese', 'legalese'],
    ['quotation', 'quotation'],
    ['sidebar', 'sidebar'],
    ['footnote', 'footnote'],
]);

/**
 * Commands driving the quoter: they pull text out of an example or snippet file.
 * The parser records them and `quoter.js` resolves the file contents.
 */
const QUOTE_COMMANDS = new Set([
    'snippet',
    'quotefile',
    'quotefromfile',
    'printline',
    'printto',
    'printuntil',
    'skipline',
    'skipto',
    'skipuntil',
    'dots',
    'codeline',
]);

/**
 * Topic commands: they say what entity a comment documents. Taken from the
 * `COMMAND_*` topic constants in cppcodeparser.cpp.
 */
// Exactly `CppCodeParser::topic_commands` (qdoc/src/qdoc/cppcodeparser.h).
// Note what is NOT here: `\attribution`, `\cmakepackage`, `\qtvariable` and the
// other CMake commands are meta commands, and `\qmlclass` no longer exists.
const TOPIC_COMMANDS = new Set([
    'class',
    'concept',
    'dontdocument',
    'enum',
    'example',
    'externalpage',
    'fn',
    'group',
    'headerfile',
    'macro',
    'module',
    'namespace',
    'page',
    'property',
    'qmlattachedmethod',
    'qmlattachedproperty',
    'qmlattachedsignal',
    'qmlbasictype',
    'qmlenum',
    'qmlmethod',
    'qmlmodule',
    'qmlproperty',
    'qmlpropertygroup',
    'qmlsignal',
    'qmlsingletontype',
    'qmltype',
    'qmluncreatabletype',
    'qmlvaluetype',
    'struct',
    'typealias',
    'typedef',
    'union',
    'variable',
]);

/**
 * Meta commands: annotations that modify the documented entity rather than
 * producing body text.
 */
// `CodeParser::common_meta_commands` plus `CppCodeParser::meta_commands`
// (qdoc/src/qdoc/codeparser.h, cppcodeparser.h). The exact strings matter: several
// QML annotations drop the `qml` prefix, so the command is `\inherits`, not
// `\qmlinherits`.
const META_COMMANDS = new Set([
    'abstract',
    'attribution',
    'cmakecomponent',
    'cmakepackage',
    'cmaketargetitem',
    'compares',
    'compareswith',
    'default',
    'deprecated',
    'inheaderfile',
    'inherits', // COMMAND_QMLINHERITS
    'ingroup',
    'inmodule',
    'inpublicgroup',
    'inqmlmodule',
    'instantiates', // COMMAND_QMLINSTANTIATES
    'internal',
    'modulestate',
    'nativetype', // COMMAND_QMLNATIVETYPE
    'nextpage',
    'noautolist',
    'nonreentrant',
    'obsolete',
    'overload',
    'preliminary',
    'previouspage',
    'qmlabstract',
    'qmldefault',
    'qmlenumeratorsfrom',
    'qtcmakepackage',
    'qtcmaketargetitem',
    'qtvariable',
    'readonly', // COMMAND_QMLREADONLY
    'reentrant',
    'reimp',
    'relates',
    'required', // COMMAND_QMLREQUIRED
    'since',
    'startpage',
    'subtitle',
    'threadsafe',
    'wrapper',
    // `\brief`, `\title` and `\meta` live in the markup table but behave as
    // annotations, so they are routed here too.
    'brief',
    'title',
    'meta',
]);

/**
 * Commands the preview cannot honour because they need QDoc's full node tree
 * (every documented entity across the whole project). Rendered as placeholders.
 */
const UNSUPPORTED_COMMANDS = new Set(['generatelist', 'annotatedlist', 'sincelist']);

/** Human-readable titles for the synthesized topic header. */
const TOPIC_TITLES = new Map([
    ['class', 'Class'],
    ['struct', 'Struct'],
    ['union', 'Union'],
    ['namespace', 'Namespace'],
    ['concept', 'Concept'],
    ['headerfile', 'Header File'],
    ['module', 'Module'],
    ['group', 'Group'],
    ['example', 'Example'],
    ['qmltype', 'QML Type'],
    ['qmlclass', 'QML Type'],
    ['qmlsingletontype', 'QML Type'],
    ['qmluncreatabletype', 'QML Type'],
    ['qmlvaluetype', 'QML Value Type'],
    ['qmlbasictype', 'QML Value Type'],
    ['qmlmodule', 'QML Module'],
    ['enum', 'Enum'],
    ['typedef', 'Typedef'],
    ['typealias', 'Type Alias'],
    ['property', 'Property'],
    ['variable', 'Variable'],
    ['macro', 'Macro'],
    ['qmlproperty', 'QML Property'],
    ['qmlattachedproperty', 'Attached Property'],
    ['qmlsignal', 'QML Signal'],
    ['qmlattachedsignal', 'Attached Signal'],
    ['qmlmethod', 'QML Method'],
    ['qmlattachedmethod', 'Attached Method'],
    ['qmlenum', 'QML Enum'],
]);

/** Every command name the parser recognises as markup (not topic/meta). */
const MARKUP_COMMANDS = new Set([
    'a', 'annotatedlist', 'b', 'badcode', 'bold', 'br', 'brief', 'c', 'caption',
    'code', 'codeline', 'compareswith', 'details', 'div', 'dots', 'e', 'else',
    'endcode', 'endcompareswith', 'enddetails', 'enddiv', 'endfootnote', 'endif',
    'endlegalese', 'endlink', 'endlist', 'endmapref', 'endomit', 'endquotation',
    'endraw', 'endsection1', 'endsection2', 'endsection3', 'endsection4',
    'endsidebar', 'endtable', 'footnote', 'generatelist', 'header', 'hr', 'i',
    'if', 'image', 'important', 'include', 'inlineimage', 'index', 'input',
    'keyword', 'l', 'legalese', 'li', 'link', 'list', 'meta', 'note',
    'notranslate', 'o', 'omit', 'omitvalue', 'overload', 'printline', 'printto',
    'printuntil', 'quotation', 'quotefile', 'quotefromfile', 'raw', 'row', 'sa',
    'section1', 'section2', 'section3', 'section4', 'sidebar', 'sincelist',
    'skipline', 'skipto', 'skipuntil', 'snippet', 'span', 'sub', 'sup', 'table',
    'tableofcontents', 'target', 'title', 'tm', 'toc', 'tocentry', 'endtoc',
    'tt', 'uicontrol', 'underline', 'unicode', 'value', 'warning', 'qml',
    'endqml', 'cpp', 'endcpp', 'cpptext', 'endcpptext',
]);

/**
 * Commands QDoc still accepts but warns about, with the replacement it suggests.
 * Wording matches `docparser.cpp` and `cppcodeparser.cpp` so the advice is the same
 * one the documentation build gives.
 */
const DEPRECATED_COMMANDS = new Map([
    ['bold', "'\\bold' is deprecated. Use '\\b'"],
    ['i', "'\\i' is deprecated. Use '\\e' for italic or '\\li' for list item"],
    ['o', "'\\o' is deprecated. Use '\\li'"],
    [
        'instantiates',
        '\\instantiates is deprecated and will be removed in a future version. ' +
            'Use \\nativetype instead.',
    ],
    // Has produced no output since qdoc3 in Qt 4.x, and its documentation has been
    // removed. `\toc`..`\endtoc` with `\tocentry` is the replacement.
    [
        'tableofcontents',
        '\\tableofcontents is deprecated and will be removed in a future version.',
    ],
]);

/** Arguments `\compareswith` accepts (`cppcodeparser.cpp`). */
const COMPARISON_CATEGORIES = new Set(['strong', 'weak', 'partial', 'equality']);

/**
 * True when `pattern` silences `message` the way QDoc's `spurious` variable does:
 * the match has to cover the entire message (`Location::emitMessage`).
 */
function isSuppressedWarning(message, pattern) {
    if (!pattern || !message) return false;
    const match = pattern.exec(message);
    return Boolean(match) && match.index === 0 && match[0].length === message.length;
}

module.exports = {
    isSuppressedWarning,
    DEPRECATED_COMMANDS,
    COMPARISON_CATEGORIES,
    INLINE_FORMATS,
    BLOCK_PAIRS,
    VERBATIM_BLOCKS,
    ADMONITIONS,
    QUOTE_COMMANDS,
    TOPIC_COMMANDS,
    META_COMMANDS,
    UNSUPPORTED_COMMANDS,
    TOPIC_TITLES,
    MARKUP_COMMANDS,
};
