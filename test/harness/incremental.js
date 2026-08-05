'use strict';
/**
 * Checks that editing a file updates the preview *incrementally*.
 *
 *   node test/harness/incremental.js
 *
 * Reassigning `webview.html` reloads the webview and throws the scroll position
 * away, which made the preview jump to the top on every keystroke. The fix was to
 * write the shell once per file and send later renders as a message. This harness
 * counts the assignments, because that regression is invisible in unit tests and
 * obvious the moment anyone actually uses the preview.
 */

const path = require('path');

const { installStub, openDocument, fixtures } = require('./document');
const stub = installStub();
const { PreviewPanel } = require('../../src/preview/panel.js');
const { ConfResolver } = require('../../src/config/confResolver.js');

const project = path.join(fixtures, 'broken-project');
const conf = path.join(project, 'doc', 'rules.qdocconf');

/** A webview that records what it is given. */
function recordingWebview(log) {
    return {
        _html: '',
        set html(value) {
            log.assignments++;
            this._html = value;
        },
        get html() {
            return this._html;
        },
        asWebviewUri: (uri) => ({ toString: () => `res://${uri.fsPath}` }),
        cspSource: 'res:',
        onDidReceiveMessage() {},
        postMessage(message) {
            log.messages.push(message);
            return Promise.resolve(true);
        },
    };
}

async function main() {
    const log = { assignments: 0, messages: [] };
    const webview = recordingWebview(log);
    const panel = { webview, onDidDispose() {}, reveal() {}, dispose() {}, title: '' };
    stub.window.createWebviewPanel = () => panel;

    const resolver = new ConfResolver({ configsFor: async () => [conf] });
    const preview = new PreviewPanel({ extensionPath: path.resolve(__dirname, '..', '..'), subscriptions: [] }, resolver);

    let failures = 0;
    const check = (label, ok, detail = '') => {
        console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
        if (!ok) failures++;
    };

    const first = openDocument(path.join(project, 'src', 'thing.cpp'));
    preview.show(first, 2);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterShow = log.assignments;

    for (let i = 0; i < 3; i++) await preview.update(first);

    console.log('after showing one file and editing it three times');
    check('the shell was written once', afterShow === 1, `${afterShow}`);
    check('edits did not rewrite the shell', log.assignments === afterShow, `${log.assignments}`);
    check('edits arrived as messages', log.messages.length >= 3, `${log.messages.length}`);
    check(
        'messages are renders',
        log.messages.every((m) => m.type === 'render'),
        [...new Set(log.messages.map((m) => m.type))].join(', ')
    );

    const last = log.messages[log.messages.length - 1];
    check('the render carries a body and a status', Boolean(last.body && last.status));
    check('the body is a fragment, not a document', !/<html/i.test(last.body));
    check('the shell has the content host', /id="qdoc-content-host"/.test(webview.html));
    check('the shell has the status host', /id="qdoc-status-host"/.test(webview.html));
    check('the shell records the file', /data-qdoc-uri="[^"]+"/.test(webview.html));

    console.log('\nafter switching to another file');
    await preview.update(openDocument(path.join(project, 'src', 'rules.cpp')));
    check('the shell was rewritten', log.assignments > afterShow, `${log.assignments}`);

    console.log(`\n${failures ? `${failures} failure(s)` : 'all checks passed'}`);
    return failures;
}

if (require.main === module) {
    main()
        .then((failures) => {
            process.exitCode = failures ? 1 : 0;
        })
        .catch((error) => {
            console.error(`FAILED: ${error.stack.split('\n').slice(0, 4).join('\n')}`);
            process.exitCode = 1;
        });
}
