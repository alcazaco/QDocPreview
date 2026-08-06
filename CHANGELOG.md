# Changelog

## 0.9.6

- **Windows is now supported properly.** Opening a preview in a Qt checkout
  with Windows (CRLF) line endings used to freeze VS Code on "Activating
  Extensions"; the `.qdocconf` parser now handles them. Configuration
  matching, `excludefiles`/`excludedirs`, and wildcard patterns also behave
  correctly with Windows paths and drive letters.
- If rendering a preview fails, the panel now shows the error instead of
  staying blank.
- A recursive macro or a `\include` that includes itself is reported as a
  problem instead of freezing the preview.
- Faster repeated `\snippet` and `\include` lookups on large trees.
- The extension's Marketplace page now shows the README screenshots.

## 0.9.5 — Initial public release

First public release of QDocPreview. The version number continues from the
extension's pre-public development.

- **Live preview** for QDoc documentation, side by side with the editor,
  updating as you type and following the editor's color theme. Handles `.qdoc`
  pages, `.qdocinc` fragments, and QDoc comments in C++ and QML sources.
- **No `qdoc` binary and no documentation build needed** — the extension
  renders straight from the file you are editing.
- **Reads your `.qdocconf`**, so `\image`, `\snippet`, `\include`, and macros
  such as `\macos` and `\QtVersion` resolve the way they will in the real
  build.
- **Linting** in the Problems panel: 25 configurable rules covering unknown
  commands and macros, broken image/snippet/include references, unterminated
  constructs, misplaced commands, `\sa` and `\a` mistakes, missing alt text,
  deprecated commands, and problems in the `.qdocconf` itself.
- **Scroll sync** — the preview follows the cursor; double-click the preview
  to jump back to the source.
- **Stays dormant in unrelated projects**: it activates only where there is
  something Qt-shaped to work on.
- No runtime dependencies and no build step.
