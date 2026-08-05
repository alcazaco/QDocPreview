'use strict';
/*
 * Webview-side script: keeps the preview aligned with the editor's cursor and
 * lets a double-click in the preview jump back to the source.
 */
(function () {
    // A failure here used to abort the whole script, taking scroll sync and
    // double-click-to-source with it. Degrade instead: the preview stays readable
    // without the host bridge.
    let vscode = null;
    try {
        vscode = acquireVsCodeApi();
    } catch (err) {
        console.warn('QDocPreview: host API unavailable,', err && err.message);
    }

    const contentHost = document.getElementById('qdoc-content-host');
    const statusHost = document.getElementById('qdoc-status-host');

    /** @type {HTMLElement[]} */
    let blocks = [];
    /** Block the cursor was last in, so a move inside it changes nothing. */
    let currentBlock = null;
    let currentLine = 0;
    /** Whether a cursor position has been received yet. */
    let synced = false;

    function collectBlocks() {
        blocks = Array.prototype.slice.call(document.querySelectorAll('.qdoc-block'));
    }
    collectBlocks();

    // Ordinary re-renders are swapped in without a reload, so this only matters
    // when the webview itself is recreated, such as after a window reload. The
    // offset is stored against the document it belongs to, otherwise switching files
    // would restore the previous file's position.
    const documentKey = (document.body.getAttribute('data-qdoc-uri') || '');
    const previous = vscode && vscode.getState();
    if (previous && previous.uri === documentKey && typeof previous.scrollY === 'number') {
        window.scrollTo(0, previous.scrollY);
    }

    let saveTimer = null;
    window.addEventListener('scroll', function () {
        if (!vscode) return;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(function () {
            vscode.setState({ uri: documentKey, scrollY: window.scrollY });
        }, 150);
    });

    /** The block that documents `line`. */
    function blockForLine(line) {
        let chosen = blocks.length ? blocks[0] : null;
        for (const block of blocks) {
            if (Number(block.getAttribute('data-line') || '0') <= line) chosen = block;
            else break;
        }
        return chosen;
    }

    /**
     * Marks the block the cursor is in, scrolling only when the cursor has moved to
     * a different block.
     *
     * Moving around inside one comment, or editing it, must leave the view alone so
     * the change can be watched. That matters most in a `.qdoc` file, which is a
     * single block: scrolling to "the current block" there meant scrolling to the
     * top of the document on every keystroke.
     */
    function focusLine(line, options) {
        currentLine = line;
        const chosen = blockForLine(line);
        if (!chosen) return;

        // The first sync only marks. There is no previous block to have moved away
        // from, and the reader may already have scrolled somewhere deliberately.
        const firstSync = !synced;
        synced = true;

        const changed = chosen !== currentBlock;
        currentBlock = chosen;

        for (const block of blocks) block.classList.toggle('is-current', block === chosen);

        if (firstSync || !changed || (options && options.noScroll)) return;

        // Even then, leave a block that is already on screen where it is.
        const rect = chosen.getBoundingClientRect();
        const visible = rect.bottom > 48 && rect.top < window.innerHeight - 40;
        if (!visible) chosen.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }

    window.addEventListener('message', function (event) {
        const message = event.data;
        if (!message) return;
        if (message.type === 'cursor') {
            focusLine(message.line);
        } else if (message.type === 'render') {
            applyRender(message);
        }
    });

    /**
     * Swaps in freshly rendered content without touching the scroll offset.
     *
     * `innerHTML` replaces the nodes in place, so the document keeps its height and
     * position. Any script in the markup would not execute, which is the behaviour
     * wanted for `\raw` content anyway.
     */
    function applyRender(message) {
        const offset = window.scrollY;
        if (statusHost && typeof message.status === 'string') {
            statusHost.innerHTML = message.status;
        }
        if (contentHost && typeof message.body === 'string') {
            contentHost.innerHTML = message.body;
        }
        collectBlocks();
        // The previously marked element no longer exists, so re-mark it, but never
        // scroll: the reader is watching this spot change.
        currentBlock = null;
        focusLine(currentLine, { noScroll: true });
        // Editing above the cursor can change the document height; restore the
        // offset in case the browser clamped it during the swap.
        if (window.scrollY !== offset) window.scrollTo(0, offset);
    }

    // Double-clicking a block asks the extension to move the editor's cursor.
    // Delegated, so it keeps working after content is replaced.
    document.addEventListener('dblclick', function (event) {
        if (!vscode) return;
        const target = event.target;
        const block = target && target.closest ? target.closest('.qdoc-block') : null;
        if (!block) return;
        vscode.postMessage({ type: 'revealLine', line: Number(block.getAttribute('data-line') || '0') });
    });

    document.addEventListener('click', function (event) {
        const anchor = event.target && event.target.closest ? event.target.closest('a') : null;
        if (!anchor) return;
        const href = anchor.getAttribute('href');

        // A QDoc link carries no `href`, so there is nothing to intercept: it cannot
        // navigate and cannot scroll the page.
        if (href === null) return;

        // The table of contents and `\target` anchors are real in-page links and
        // should still jump. Scrolling is done here rather than left to the browser
        // so the movement is smooth and consistent.
        if (href.startsWith('#') && href.length > 1) {
            const target = document.getElementById(href.slice(1));
            if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
        event.preventDefault();
    });
})();
