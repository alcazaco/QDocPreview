'use strict';
/**
 * The linter's rules.
 *
 * Every diagnostic carries a rule id, and each rule has a level that the user can
 * change. That replaces the old three-way `diagnostics` setting, which bundled
 * unrelated checks together and gave no way to silence just one of them.
 *
 * Levels, from quietest: `off`, `hint`, `info`, `warning`, `error`. The default is
 * chosen from how QDoc treats the problem and how often it fires in practice — a
 * check that is right but extremely common in Qt starts at `info` so it does not
 * drown the genuinely broken things.
 */

const LEVELS = ['off', 'hint', 'info', 'warning', 'error'];

/**
 * @typedef {object} Rule
 * @property {string} id
 * @property {string} level default level
 * @property {string} title short description, shown in the settings
 */

/** @type {Rule[]} */
const RULES = [
    // ---- markup ----
    {
        id: 'unknown-command',
        level: 'warning',
        title: 'A command or macro QDoc does not know, usually a typo such as \\macOS',
    },
    {
        id: 'deprecated-command',
        level: 'info',
        title: 'A command QDoc still accepts but advises replacing, such as \\bold or \\i',
    },
    {
        id: 'unterminated-block',
        level: 'error',
        title: "A missing '}', ']', \\endcode, \\endlist or other terminator",
    },
    {
        id: 'misplaced-command',
        level: 'warning',
        title: '\\li outside a list or table, a stray \\end…, \\target outside a table cell',
    },
    {
        id: 'invalid-argument',
        level: 'warning',
        title: 'A command argument QDoc cannot use, or a required one that is missing',
    },
    {
        id: 'list-style',
        level: 'warning',
        title: 'An unrecognised \\list style hint',
    },
    {
        id: 'sa-missing-comma',
        level: 'warning',
        title: '\\sa entries must be separated by commas',
    },
    {
        id: 'sa-trailing-punctuation',
        level: 'hint',
        title:
            'A full stop or semicolon closing a \\sa list. QDoc drops it and then reports a ' +
            'missing comma, which points at the wrong fix',
    },
    {
        id: 'sa-empty',
        level: 'hint',
        title: '\\sa naming no targets at all, which renders nothing',
    },
    {
        id: 'duplicate-target',
        level: 'warning',
        title: 'The same \\target or \\keyword name twice, making one unreachable',
    },
    {
        id: 'macro-arguments',
        level: 'warning',
        title: 'A macro invoked with too few arguments, or one with no definition',
    },
    {
        id: 'code-language',
        level: 'warning',
        title: 'A \\code language not listed in codelanguages',
    },
    {
        id: 'brief-punctuation',
        level: 'info',
        title:
            'A \\brief that does not end with a full stop. Checked on every brief as a style ' +
            'rule: a build itself only warns where it prints one (classes, QML types, examples, ' +
            'C++ modules and concepts), so the rest cannot fail CI — but a brief is a sentence ' +
            'wherever it appears',
    },
    {
        id: 'deprecated-punctuation',
        level: 'info',
        title:
            'A \\deprecated or \\obsolete note that does not end with a full stop. The note is ' +
            'a sentence, so it ends like one — but QDoc does not check this, so it is quiet by ' +
            'default and reported only where the note plainly ends on its own line',
    },
    {
        id: 'missing-topic-command',
        level: 'info',
        title: 'A .qdoc comment documenting nothing, with no \\class, \\page or similar',
    },
    {
        id: 'no-such-parameter',
        level: 'warning',
        title: '\\a naming something absent from the signature. Only checked on simple signatures',
    },
    {
        id: 'redundant-sa-self',
        level: 'info',
        title:
            '\\sa pointing at the thing being documented. Cannot tell overloads apart without ' +
            "QDoc's node tree, so it starts quieter",
    },
    {
        id: 'expanded-text',
        level: 'off',
        title:
            'Problems inside text pulled in by a macro or \\include. Not written in this file, ' +
            'so off by default',
    },

    // ---- files the documentation refers to ----
    { id: 'missing-image', level: 'warning', title: 'An \\image not found in imagedirs' },
    {
        id: 'missing-snippet',
        level: 'warning',
        title: 'A \\snippet whose file or marker does not exist',
    },
    { id: 'missing-include', level: 'warning', title: 'An \\include target that cannot be found' },
    {
        id: 'missing-alt-text',
        level: 'warning',
        title: 'An \\image with no textual description',
    },
    { id: 'quote-command', level: 'warning', title: 'A \\printto or \\skipto that matched nothing' },

    // ---- the configuration ----
    {
        id: 'config-syntax',
        level: 'warning',
        title: 'A problem reading the .qdocconf: bad include(), missing =, unterminated string',
    },
    {
        id: 'config-missing-path',
        level: 'warning',
        title: 'A directory named by the .qdocconf that does not exist',
    },
    {
        id: 'config-undefined-variable',
        level: 'info',
        title:
            'A $variable the .qdocconf expands but nothing defines. The build passes several of ' +
            'these in, so this is usually a preview limitation rather than a fault in the ' +
            'documentation; set them under qdocPreview.configVars',
    },
    {
        id: 'config-unknown-variable',
        level: 'info',
        title:
            'A configuration variable QDoc never reads, usually a typo. QDoc itself accepts ' +
            'any key silently; custom variables expanded as $name elsewhere are accepted',
    },
    {
        id: 'config-unknown-output-format',
        level: 'warning',
        title: 'An outputformats value no generator produces, so the build silently skips it',
    },
    {
        id: 'config-invalid-regex',
        level: 'warning',
        title:
            'An internalfilepatterns entry that reads as a regular expression but does not ' +
            'compile, so QDoc drops the pattern',
    },
];

const BY_ID = new Map(RULES.map((r) => [r.id, r]));

/**
 * The rules whose QDoc counterpart is emitted while *generating* output.
 *
 * This is the set that cannot fire for anything marked `\internal`.
 * `Generator::generateDocumentation()` returns as soon as it meets a node with a
 * non-null url — which `Node::setStatus` gives every internal node — and it does so
 * before recursing into children, so neither an internal class nor any of its
 * members ever reaches `generateBody()`.
 *
 * Which side of the line a rule falls on is decided by where QDoc emits its
 * counterpart, not by where this project happens to check it:
 *
 *   brief-punctuation       htmlgenerator.cpp, generateBrief()
 *   no-such-parameter       generator.cpp, generateBody()
 *   missing-image           htmlgenerator.cpp, generateAtom() — the file is resolved here
 *   redundant-sa-self       models the `Can't link to` family, htmlgenerator.cpp
 *   deprecated-punctuation  no QDoc counterpart; the note it checks is the sentence
 *                           generateStatus() prints, which is generated output too
 *
 * Everything QDoc reports from `DocParser` or the quoter is parse-time, still fires
 * for internal documentation, and stays out of this set.
 */
const GENERATE_TIME_RULES = new Set([
    'brief-punctuation',
    'no-such-parameter',
    'missing-image',
    'redundant-sa-self',
    'deprecated-punctuation',
]);

/**
 * The rules whose verdict comes out of the configuration's directories.
 *
 * Meaningless for a file no configuration claims. QDoc only reads the files a
 * configuration declares through `sourcedirs`, `headerdirs`, `sources` or `headers`;
 * anything else is never parsed, so no warning about it can exist. The preview still
 * has to show *something* for such a file, and the nearest configuration by layout is
 * the best guess for macros and tab width — but its `imagedirs` and `exampledirs`
 * belong to a different module, and judging one module's snippets against another's
 * search path invents problems (`qqnxwindow.cpp`: no qdocconf in Qt documents the
 * QNX plugin).
 *
 * `code-language` is not here: without a configuration `codelanguages` is empty and
 * the check is already inert.
 */
const CONFIG_DERIVED_RULES = new Set([
    'missing-image',
    'missing-snippet',
    'quote-command',
    'missing-include',
]);

/**
 * Which rule a message belongs to, matched on its wording.
 *
 * Kept in one place rather than threaded through every call site: the checks are
 * spread across the parser, the quoter and the renderer, and a single table is far
 * easier to audit against `docs/qdoc-warnings.md`. First match wins, so order
 * matters — put the specific patterns above the general ones.
 *
 * @type {Array<[RegExp, string]>}
 */
const MESSAGE_RULES = [
    [/^Missing '[}\]]'$|^Missing '\\end/, 'unterminated-block'],
    [/is deprecated/, 'deprecated-command'],
    [/^Unknown macro |^Unknown command /, 'unknown-command'],
    [/^Unrecognized list style/, 'list-style'],
    [/^Unrecognized markup language/, 'code-language'],
    [/^Missing comma in/, 'sa-missing-comma'],
    [/is not needed in '\\sa'/, 'sa-trailing-punctuation'],
    [/^'\\sa' has no link targets/, 'sa-empty'],
    [/^Duplicate \w+ name/, 'duplicate-target'],
    [/^Macro .*(too few arguments|does not have a default definition)/, 'macro-arguments'],
    // Before the `\brief` pattern below, which would otherwise swallow it.
    [/note does not end with a full stop/, 'deprecated-punctuation'],
    [/does not end with a full stop/, 'brief-punctuation'],
    [/^No such (template )?parameter/, 'no-such-parameter'],
    [/^Redundant link to self/, 'redundant-sa-self'],
    [/no topic command/, 'missing-topic-command'],
    [/without a textual description/, 'missing-alt-text'],
    [/^Missing image:/, 'missing-image'],
    [/snippet marker|in exampledirs|^Empty qdoc snippet/, 'missing-snippet'],
    [/qdoc include file|^Cannot find '.*' in '/, 'missing-include'],
    [
        /didn't match here|^Missing pattern after|^Invalid regular expression|failed at end of file|without a preceding '\\quotefromfile'/,
        'quote-command',
    ],
    [/^Cannot find file or directory/, 'config-missing-path'],
    [/variable '.*' undefined/, 'config-undefined-variable'],
    [/^Unknown configuration variable /, 'config-unknown-variable'],
    [/^QDoc: Unknown output format /, 'config-unknown-output-format'],
    [/^Invalid regex pattern in internalfilepatterns/, 'config-invalid-regex'],
    [
        /^Cannot open |^Expected '=' or|^Unexpected character|^Unterminated string|^Unexpected '='|^Bad include syntax|^Too many nested includes|^Cannot resolve \$/,
        'config-syntax',
    ],
    [
        /outside of '|within '|^Unexpected '\\|^Command '.*' outside|^Cannot nest|outside table item/,
        'misplaced-command',
    ],
    [
        /^Expected an argument|^Expected '\{'|^Invalid Unicode|^Invalid argument to|^Missing argument to|^Missing format name|^Unbalanced parentheses/,
        'invalid-argument',
    ],
];

/** The rule a message belongs to, falling back to a generic markup warning. */
function ruleForMessage(message) {
    for (const [pattern, id] of MESSAGE_RULES) {
        if (pattern.test(message)) return id;
    }
    return 'invalid-argument';
}

/** VS Code severities, by level. Resolved by the caller to avoid importing `vscode`. */
const SEVERITY_ORDER = { error: 0, warning: 1, info: 2, hint: 3 };

class Rules {
    /**
     * @param {Record<string, string>} [overrides] rule id -> level, from settings
     * @param {object} [options]
     * @param {'downgrade'|'show'|'hide'} [options.suppressedByConfig] what to do with a
     *   warning the `.qdocconf` silences through `spurious`
     */
    constructor(overrides = {}, options = {}) {
        this.levels = new Map(RULES.map((r) => [r.id, r.level]));
        for (const [id, level] of Object.entries(overrides || {})) {
            if (BY_ID.has(id) && LEVELS.includes(level)) this.levels.set(id, level);
        }
        this.suppressedByConfig = options.suppressedByConfig || 'downgrade';
    }

    /** The configured level for a rule; unknown ids are treated as warnings. */
    levelOf(id) {
        return this.levels.get(id) || 'warning';
    }

    enabled(id) {
        return this.levelOf(id) !== 'off';
    }

    /**
     * Resolves a problem to the level it should be reported at, or null to drop it.
     *
     * A warning the build silences through `spurious` is still worth seeing — the aim
     * is documentation in good order, not a quiet log — so by default it is reported
     * one step quieter and labelled, rather than hidden.
     *
     * @param {{rule?: string, suppressed?: boolean}} problem
     * @returns {{level: string, suppressed: boolean}|null}
     */
    resolve(problem) {
        const id = problem.rule || 'unknown-command';
        let level = this.levelOf(id);
        if (level === 'off') return null;

        const suppressed = Boolean(problem.suppressed);
        if (suppressed) {
            if (this.suppressedByConfig === 'hide') return null;
            if (this.suppressedByConfig === 'downgrade') {
                level = level === 'error' ? 'warning' : level === 'warning' ? 'info' : 'hint';
            }
        }
        return { level, suppressed };
    }
}

module.exports = {
    RULES,
    LEVELS,
    BY_ID,
    SEVERITY_ORDER,
    MESSAGE_RULES,
    GENERATE_TIME_RULES,
    CONFIG_DERIVED_RULES,
    Rules,
    ruleForMessage,
};
