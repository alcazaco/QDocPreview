# Contributing to QDocPreview

Thanks for your interest in improving QDocPreview. This document tells you
everything you need to change the code, run the tests, and package the
extension — whether you are a person or an LLM working on someone's behalf.

## Prerequisites

- **Node.js 16 or later.** That's it. The repository has **zero npm
  dependencies** and **no build step**: the sources are plain CommonJS,
  run as-is.
- No Qt checkout, no `qdoc` binary, and no `npm install` are needed. The
  test suite carries its own pinned slice of Qt (`test/fixtures/qt/`).

If you don't have a standalone `node`, `tools/node.sh` runs any script with
the Node.js bundled inside VS Code (`ELECTRON_RUN_AS_NODE`). It honours a
`NODE` environment variable, then `node` on `PATH`, then falls back to the
standard macOS VS Code install locations:

```bash
./tools/node.sh test/run-tests.js
```

Everywhere this document says `node`, `./tools/node.sh` works too.

## How the extension works, in one paragraph

QDocPreview renders QDoc markup without invoking `qdoc` (which has no
single-file mode and takes ~10 s per run). It parses `.qdocconf` files to
find macros, snippet paths, and image roots, parses the QDoc markup into a
tree, and renders that tree to HTML in a webview. A linter reports the same
problems QDoc would, mapped to configurable rules. Fidelity to QDoc's actual
behaviour — established by reading QDoc's C++ sources, not the manual — is
the project's core principle; see "Conventions" below.

## Code map

| Path | What it is |
| --- | --- |
| `src/extension.js` | Entry point: activation, command registration, event listeners |
| `src/extension-helpers.js` | Activation gating; kept free of `vscode` imports so it is testable |
| `src/config/confParser.js` | `.qdocconf` grammar: `include()`, `=`/`+=`, `$VAR`, `{a,b}` keys |
| `src/config/confIndex.js` | Discovery of `.qdocconf` paths in the workspace, cached |
| `src/config/confResolver.js` | Matches a source file to the `.qdocconf` that documents it |
| `src/doc/comments.js` | Extracts `/*! */` and `//!` blocks; decides what kind of file this is |
| `src/doc/commands.js` | QDoc command tables, transcribed from QDoc's sources |
| `src/doc/macros.js` | Macro table, argument substitution |
| `src/doc/parser.js` | Markup → tree. The biggest file and the heart of the extension |
| `src/doc/quoter.js` | `\snippet`, `\quotefromfile`, image and file search |
| `src/doc/rules.js` | Lint rule ids, default levels, message → rule mapping |
| `src/diagnostics.js` | The linter (VS Code Problems panel integration) |
| `src/render/html.js` | Tree → HTML |
| `src/render/anchors.js` | Same-page cross-references for `\l` targets |
| `src/preview/panel.js` | The webview: shell written once per file, then incremental updates |
| `media/preview.css`, `media/preview.js` | Webview stylesheet and script |
| `syntaxes/qdoc.tmLanguage.json` | TextMate grammar for `.qdoc` files |
| `language-configuration.json` | Brackets/comments configuration for the `qdoc` language |
| `tools/package-vsix.js` | Dependency-free `.vsix` packager (see "Packaging") |
| `tools/node.sh` | Runs a script on whatever Node.js exists (see "Prerequisites") |
| `tools/sync-rule-settings.js` | Rewrites the rules/configVars settings in `package.json` from `src/doc/rules.js` |
| `tools/scan-qdoc-warnings.js`, `tools/build-warning-catalogue.js` | Keep the lint rules in step with QDoc's diagnostics |
| `test/run-tests.js` | The self-test suite (~200 tests, plain `assert`) |
| `test/render-cli.js`, `test/lint-cli.js` | Command-line render/lint, useful while developing |
| `test/harness/` | Integration harnesses (see "Running tests") |
| `test/harness/vscode-stub.js` | Hand-written stub of the `vscode` API surface the extension uses |
| `test/fixtures/qt/` | Pinned slice of four Qt repositories the sweeps run against (provenance in its README) |
| `test/fixtures/broken-project/` | A deliberately broken project, for the lint harness |

Only `extension.js`, `preview/panel.js`, `diagnostics.js`, and
`config/confIndex.js` require `vscode`. Everything else runs standalone,
which is what makes the CLIs and the test suite possible without an
extension host.

## Running tests

The full self-test suite:

```bash
npm test
```

(equivalently `node test/run-tests.js`). It has no dependencies and needs no
configuration. Run it before and after your change.

### Harnesses

Five integration harnesses cover what a unit test cannot. All of them run
anywhere, with no Qt checkout and nothing to configure:

```bash
node test/harness/activate.js          # extension activates, every declared command registers, disposes cleanly
node test/harness/activate.js --vsix   # same, from a freshly packaged .vsix — catches files missing from the archive
node test/harness/incremental.js       # edits update the preview incrementally, preserving scroll position
node test/harness/lint.js              # inline markers, status bar, and Problems panel agree
node test/harness/corpus.js            # renders every doc comment in eight Qt modules; asserts against baseline.json
node test/harness/examples.js          # image resolution in Qt's \example documentation
```

`corpus.js` and `examples.js` sweep `test/fixtures/qt/`, a pinned slice of
four Qt repositories laid out like a checkout. Over the fixtures, `corpus.js`
asserts per-module diagnostic totals against `test/harness/baseline.json`;
when a parser change legitimately moves the numbers, re-record with:

```bash
node test/harness/corpus.js --update
```

and commit the updated `baseline.json` together with the change that explains
it. `corpus.js` is the test that decides whether a new lint rule is precise
enough to keep. Given a path to a real Qt checkout
(`node test/harness/corpus.js /path/to/qt6`) it reports instead of asserting,
because those numbers move whenever Qt does.

`test/harness/modules.js` is the single list of swept modules; a module added
there needs a matching directory in the fixture tree.

### Trying a change by hand

```bash
node test/render-cli.js <source-file> <qdocconf> --out preview.html
node test/lint-cli.js <qdocconf> <file-or-dir>...
```

Both CLIs read `QT_INSTALL_DOCS` from the environment; the fixture tree can
supply it:

```bash
export QT_INSTALL_DOCS=$PWD/test/fixtures/qt/qtbase/doc
```

To run your working copy inside VS Code, symlink the repository into the
extensions directory and use **Developer: Reload Window** after each edit:

```bash
ln -s "$PWD" ~/.vscode/extensions/qdocpreview
```

## Packaging

The repository carries its own packager — `vsce` needs an npm toolchain, and
this project has none:

```bash
npm run package
```

(equivalently `node tools/package-vsix.js`). It reads `.vscodeignore` and
writes `qdocpreview-<version>.vsix` to the repository root using nothing but
Node's standard library. Verify the archive is complete — that the ignore
list didn't drop a file the extension needs — with:

```bash
node test/harness/activate.js --vsix
```

Install it with:

```bash
code --install-extension qdocpreview-<version>.vsix
```

## Releasing a new version

1. Bump `version` in `package.json`.
2. Add a section for the release at the top of `CHANGELOG.md`. Keep entries
   brief and user-facing: what changed for someone using the extension, not
   implementation detail.
3. Run the full suite and all five harnesses; everything must pass.
4. Package: `npm run package`.
5. Verify the archive: `node test/harness/activate.js --vsix`.
6. Move the `.vsix` into `Releases/` (git-ignored; releases are published
   as GitHub Releases, not committed).
7. Tag the release commit: `git tag v<version>`.

## Conventions

- **No dependencies.** Not in `dependencies`, not in `devDependencies`, not
  in the test suite. Extend `test/harness/vscode-stub.js` rather than
  reaching for a mocking library. This is a deliberate, settled decision —
  it keeps the extension installable and hackable with nothing but VS Code
  itself.
- **Fidelity to QDoc.** Where QDoc's behaviour is surprising, the extension
  reproduces it anyway, and the reasons are documented in code comments with
  references to QDoc's sources (`qttools/src/qdoc/`). Do not "simplify" such
  behaviour without reading the cited QDoc code first — every one of those
  quirks was found the hard way. When in doubt, verify against QDoc's C++,
  not the QDoc manual.
- **Tests accompany changes.** A parser or renderer change comes with a test
  in `test/run-tests.js`, and a lint-rule change proves itself against the
  corpus sweep (false-positive rate over eight Qt modules).
- **Plain CommonJS, no build step.** Keep it that way; `main` points
  straight at `src/extension.js`.
