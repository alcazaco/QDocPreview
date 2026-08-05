'use strict';
/**
 * The Qt modules the sweeps cover, each paired with the configuration that
 * documents it.
 *
 * Shared by `corpus.js`, which renders them, and `tools/vendor-qt-fixtures.js`,
 * which builds the fixture tree from them. The two used to hold separate copies of
 * this list, and a module added to one but not the other was vendored without ever
 * being swept.
 *
 * Paths are relative to a Qt checkout, or to `test/fixtures/qt`, which mirrors its
 * layout.
 */
const MODULES = [
    // `qtbase/doc/global` holds the shared `.qdocinc` fragments every module pulls in.
    ['qtbase/doc/global', 'qtbase/src/corelib/doc/qtcore.qdocconf'],
    ['qtbase/src/corelib', 'qtbase/src/corelib/doc/qtcore.qdocconf'],
    ['qtbase/src/gui', 'qtbase/src/gui/doc/qtgui.qdocconf'],
    ['qtbase/src/widgets', 'qtbase/src/widgets/doc/qtwidgets.qdocconf'],
    ['qtdeclarative/src/quick', 'qtdeclarative/src/quick/doc/qtquick.qdocconf'],
    ['qtdeclarative/src/qml', 'qtdeclarative/src/qml/doc/qtqml.qdocconf'],
    ['qtdoc/doc/src', 'qtdoc/doc/config/qtdoc.qdocconf'],
    ['qttools/src/qdoc/qdoc/doc', 'qttools/src/qdoc/qdoc/doc/config/qdoc.qdocconf'],
];

module.exports = { MODULES };
