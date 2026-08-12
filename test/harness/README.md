# Harnesses

Checks that need more than a unit test: either the extension host, or a slice of Qt
to measure against. `test/run-tests.js` covers everything that runs in isolation;
these cover what does not.

They spent a long time as throwaway scripts in `/tmp`, which meant rewriting them
from memory each time a regression came back. Each one now says in its header which
regression it exists to catch. Extend these rather than starting a new script.

There is no `node` on this machine; the shim finds the copy inside VS Code:

```bash
tools/node.sh test/harness/lint.js
```

| Harness | What it checks |
| --- | --- |
| `activate.js` | The extension activates outside VS Code, registers every command `package.json` declares, and disposes cleanly. `--vsix` does it from a freshly packaged archive, which is the only way to catch a file left out of it. |
| `incremental.js` | An edit updates the preview by message, not by reassigning `webview.html` — which reloads the webview and throws the scroll position away. |
| `lint.js` | The preview's inline markers, the status bar and the Problems panel all describe the same problems, on the same lines, at the levels the rules are set to. |
| `corpus.js` | Renders every documentation comment in eight Qt modules: crashes, and how often each warning fires. **The test that decides whether a new lint rule is precise enough to keep.** |
| `scan.js` | What the folder lint reads, before and after following the `.qdocconf` files, per repository, with the dropped files bucketed. **The measurement that says whether the selection is right rather than merely smaller.** |
| `examples.js` | How many images in Qt's `\example` documentation the resolver finds, with and without the derived `<example>/doc/images` roots. |

All six run anywhere, with no Qt checkout and nothing to configure. `document.js`
holds the shared pieces: the stub installer, a `TextDocument` over a real file,
`qtRoot()`, and `settingsFor()`, which builds settings through the extension's own
reader so a harness cannot test a configuration VS Code would never produce.

`vscode-stub.js` implements only what the extension calls. Add to it rather than
reaching for a mocking library — this repository has no dependencies.

## The Qt the sweeps read

`corpus.js` and `examples.js` read `test/fixtures/qt`, a pinned slice of four Qt
repositories laid out the way a checkout is. See its README for what is in it and
why it was chosen. They used to read `~/src/qt6`, which meant they only ran on a
machine that had one, and that a corrected `\sa` in Qt moved their numbers without
anything in the extension having changed.

Over the fixtures, `corpus.js` is a test: per-module totals and per-message counts
live in `baseline.json`, and any difference fails with a line per change. When a
parser change explains the difference, re-record it:

```bash
tools/node.sh test/harness/corpus.js --update
```

`examples.js` fails if any image goes unresolved under the widened search.

Volume still finds things 136 files cannot, so a real checkout stays one argument
away — and over a checkout `corpus.js` reports rather than asserts, because those
numbers move whenever Qt does:

```bash
tools/node.sh test/harness/corpus.js ~/src/qt6
```

Either tree is **only ever read**. Neither harness needs `QT_INSTALL_DOCS` set: both
take it from the tree they are reading, since an installed Qt has an older macro set
and invents warnings. `render-cli.js` and `lint-cli.js` still read the environment,
so set it when driving those by hand:

```bash
export QT_INSTALL_DOCS=$PWD/test/fixtures/qt/qtbase/doc
```

`modules.js` names the eight modules and the configuration that documents each. It is
the one list; a module added there is swept, and the fixture tree needs a matching
directory.
