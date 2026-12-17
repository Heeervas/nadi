// This session's git worktree: its branch and release state.
import { actions, attempt, closeSheet, notify, store } from "../../sessions/stream/store.js";
import { html, Sheet, shortPath } from "../../shell/ui.js";

export function WorktreeSheet() {
    const { view, server } = store.state;
    const worktree = view.conversation?.worktree;

    if (!worktree) {
        return html`<${Sheet} title="Worktree" onClose=${closeSheet}>
            <p class="muted">This session works in its folder, not in a worktree.</p>
        <//>`;
    }

    if (worktree.release) {
        return html`<${Sheet} title="Read-only history" onClose=${closeSheet}>
            <p>${worktree.release === "released" ? "Worktree released." : "Release pending."} The branch <span class="mono">${worktree.branch}</span> stays.</p>
        <//>`;
    }

    const remove = () =>
        attempt(async () => {
            await actions.removeWorktree(false);
            closeSheet();
            notify("info", `Worktree released. The branch ${worktree.branch} stays.`);
        });

    return html`<${Sheet} title="Worktree" onClose=${closeSheet}>
        <p>
            This session works on the branch <span class="mono">${worktree.branch}</span>, in a checkout of its own: its changes stay apart from <span class="mono">${shortPath(worktree.source, server?.home)}</span>.
        </p>
        <p class="muted small">
            Commit your changes and move any ignored files first. Releasing deletes the checkout and makes this session read-only. The branch and its commits stay without merging.
        </p>
        <button class="button wide" onClick=${remove}>Release worktree</button>
    <//>`;
}
