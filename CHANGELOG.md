# Changelog

## Unreleased

- **Every `\brief` is checked for its full stop again — now as a style rule.**
  1.0.1 narrowed the check to the briefs a build prints; that let stopless
  briefs on pages, groups, functions and properties pass. A brief is a
  sentence wherever it appears, so the check is back on all of them. The rule
  stays at `info`, because a build itself only warns for the briefs it prints
  — the rest cannot fail CI.

- **The template pipeline's publication keys are no longer reported as
  unknown.** `pipeline`, `publicationlayout`, `<Format>.publicationlayout`,
  `<Format>.extension` and `template.package` are the settings of QDoc's new
  publication resolver. The 6.12 branch and dev contain it — no release yet — but
  no build calls it, so a stock `qdoc` still ignores these keys; the linter now
  accepts them in advance. A misspelling such as `pipline` is still caught, with a suggestion.

## 1.0.1

- **A `\page`, `\group` or `\qmlmodule` brief is no longer checked for its full
  stop.** A build prints — and checks — a brief only for the C++ aggregates, QML
  types, example pages, C++ modules and concepts; a plain page's brief is never
  examined, however it ends. Verified against qdoc 6.12 and 6.13-dev.

- **A `\target` repeated in another comment is no longer a duplicate.** QDoc's
  duplicate check lives in its comment parser, one map per comment, so the same
  name in two comments of one file builds silently — which is how
  `linux.qdoc` includes the same `.qdocinc` on two pages. A name repeated
  *within* one comment still warns, once, and the message now points at the
  real line of the first occurrence instead of "line 1".

## 1.0.0

- **Significant linter improvements**. This release is devoted to linter
  improvements, so the extension does not report false-positives.
  The linter ignores `\internal` items. Introduced a new setting,
  `qdocPreview.diagnostics.skipInternal`, on by default; turn it off to
  lint internal documentation as strictly as public. Linter now
  runs only against QDoc content included in .qdocconf files, that saves
  quite a lot of time.

  The extension's items in the Problems panel are now labelled `QDocLint`

- **"Lint All QDoc Comments in Folder" now leaves its results in the Problems
  panel.** The command reported how many files had problems and then the panel
  was empty: it reads each file without opening it in an editor, and VS Code
  disposes such files moments later, which the extension took as a closed
  document and discarded the findings for. A folder lint's results now stay
  until the file is edited, deleted or renamed.

- Improved the search of included files.

- Several render fixes:

  - Several `\sa` commands in one comment now render as one
    "See also" list. A `\sa` written mid-comment now also appears at the end,
    where a build puts it. Entries keep their written order, and a target repeated
    across two commands appears once.
  - A deprecated note now renders the same way as QDoc does.
  - `\badcode` renders as an ordinary code listing again.


## 0.9.7

- **Opening a `.qdocconf` on its own now lints it** live as you type.


- **Missing `\end...` commands are now caught for every block.** An unclosed
  `\list`, `\table`, `\div`, `\quotation`, `\legalese`, `\sidebar`,
  `\footnote`, `\details`, `\toc`, or `\if` is reported as an error anchored
  on the opening command — QDoc itself names only the innermost one. A
  mismatched close (`\endtable` while a `\list` is still open) reports
  `Missing '\endlist' before '\endtable'`, and a stray `\endcode`, `\endraw`,
  `\endomit`, `\endcompareswith`, `\endif`, or `\else` with nothing to close
  is reported as unexpected. Fragments (`.qdocinc`) are exempt, since their
  includer legitimately opens and closes blocks around them.
- Stray `\end...` warnings are now governed by the `misplaced-command` rule,
  as documented, instead of falling through to `invalid-argument`.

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
