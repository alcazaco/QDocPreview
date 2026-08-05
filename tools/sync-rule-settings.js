'use strict';
/**
 * Rewrites the `qdocPreview.diagnostics.rules` setting in `package.json` from the
 * rule registry.
 *
 *   node tools/sync-rule-settings.js [--check]
 *
 * The setting lists every rule, grouped by default level, so VS Code's settings UI
 * can describe them. Keeping that by hand meant a rule added to `src/doc/rules.js`
 * was configurable but undocumented, and one renamed left a stale entry the editor
 * would then reject.
 *
 * It also fills in the default of `qdocPreview.configVars` from `BUILD_VARIABLES`,
 * so the settings UI lists the variables the documentation build supplies and a real
 * value can be typed straight in.
 *
 * `--check` reports a mismatch without writing, for the tests.
 */

const fs = require('fs');
const path = require('path');

const { RULES } = require('../src/doc/rules');
const { BUILD_VARIABLES } = require('../src/config/confParser');

const SETTING = 'qdocPreview.diagnostics.rules';
const VARS_SETTING = 'qdocPreview.configVars';
const manifestPath = path.resolve(__dirname, '..', 'package.json');

/** Levels loudest first, which is the order a reader wants them in. */
const GROUPS = [
    ['error', '**error**'],
    ['warning', '**warning**'],
    ['info', '**info**'],
    ['hint', '**hint**'],
    ['off', '**off by default**'],
];

function description() {
    const lines = [
        'Level for each linting rule, overriding its default. Set a rule to `off` to silence it.',
        '',
        // Loudest first, then `off`, matching the order the groups appear in below.
        `Levels: ${GROUPS.map(([level]) => `\`${level}\``).join(', ')}.`,
        '',
        'Rules, grouped by the level they use unless you change it:',
    ];
    for (const [level, heading] of GROUPS) {
        const rules = RULES.filter((rule) => rule.level === level);
        if (!rules.length) continue;
        lines.push('', heading, '');
        for (const rule of rules) lines.push(`- \`${rule.id}\` — ${rule.title}`);
    }
    lines.push(
        '',
        'Example:',
        '',
        '```json',
        '{',
        '  "brief-punctuation": "warning",',
        '  "sa-missing-comma": "off"',
        '}',
        '```'
    );
    return lines.join('\n');
}

/** The description of the `configVars` setting, listing what the defaults are for. */
function variablesDescription() {
    return [
        'Variables substituted in `.qdocconf` files, for values the Qt build system',
        'normally supplies and a preview cannot know.',
        '',
        'The listed variables are the ones Qt\'s own configurations reference. They',
        'default to empty, which renders as nothing and is reported as nothing — fill',
        'one in to see its real value. `QT_VER` and `QT_VERSION_TAG` are derived from',
        '`QT_VERSION` when only that is given.',
        '',
        '`QT_INSTALL_DOCS` belongs in `qdocPreview.qtInstallDocs` instead, since it',
        'decides whether Qt\'s global macros load at all.',
    ].join('\n');
}

function main(argv) {
    const raw = fs.readFileSync(manifestPath, 'utf8');
    const manifest = JSON.parse(raw);
    const schema = manifest.contributes.configuration.properties[SETTING];
    if (!schema) throw new Error(`${SETTING} is not declared in package.json`);

    const vars = manifest.contributes.configuration.properties[VARS_SETTING];
    if (!vars) throw new Error(`${VARS_SETTING} is not declared in package.json`);

    const wanted = {
        markdownDescription: description(),
        propertyNames: RULES.map((rule) => rule.id),
        varsDescription: variablesDescription(),
        varsDefault: JSON.stringify(BUILD_VARIABLES),
    };
    const current = {
        markdownDescription: schema.markdownDescription,
        propertyNames: (schema.propertyNames && schema.propertyNames.enum) || [],
        varsDescription: vars.markdownDescription,
        varsDefault: JSON.stringify(vars.default || {}),
    };
    const same =
        current.markdownDescription === wanted.markdownDescription &&
        current.propertyNames.join('\n') === wanted.propertyNames.join('\n') &&
        current.varsDescription === wanted.varsDescription &&
        current.varsDefault === wanted.varsDefault;

    if (argv.includes('--check')) {
        if (same) {
            console.log('package.json matches the rule registry and the variable table.');
            return 0;
        }
        console.log('package.json is out of step with src/doc/rules.js or confParser.js.');
        console.log('Run: node tools/sync-rule-settings.js');
        return 1;
    }

    if (same) {
        console.log('package.json already matches the rule registry and the variable table.');
        return 0;
    }

    schema.markdownDescription = wanted.markdownDescription;
    schema.propertyNames = { enum: wanted.propertyNames };
    vars.markdownDescription = wanted.varsDescription;
    vars.default = { ...BUILD_VARIABLES };
    // Two spaces and a trailing newline, as the rest of the file is written.
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(
        `package.json: ${RULES.length} rules documented, ` +
            `${Object.keys(BUILD_VARIABLES).length} build variables listed`
    );
    return 0;
}

if (require.main === module) process.exitCode = main(process.argv);
module.exports = { description, variablesDescription, SETTING, VARS_SETTING };
