// A session's actions from its row in the session list, for touch screens, which cannot hover to show them.
import { archiveAction, pinAction, renameAction, unreadAction } from "../list/session-actions.js";
import { isSessionUnread, markSessionRead } from "../list/session-state.js";
import { selectFromList } from "../list/sessions.js";
import { closeSheet, store } from "../stream/store.js";
import { html, Icon, Sheet } from "../../shell/ui.js";

/** One row in `SessionSheet`: keeps the label in the first element's text for screen readers and tests. */
function sheetAction(icon, label, run, sub = "", disabled = false) {
    return html`<button
        type="button"
        class="list-item session-sheet-item"
        disabled=${disabled || undefined}
        onClick=${run}
    >
        <span class="session-sheet-main">
            <${Icon} name=${icon} size=${16} />
            <span>${label}</span>
        </span>
        ${sub && html`<span class="muted small">${sub}</span>`}
    </button>`;
}

/**
 * What a finger held on a row offers: pin it, mark it unread (or read), rename it, archive it or bring it back, or
 * select it to act on more at once.
 */
export function SessionSheet({ id }) {
    const session = store.state.sessions.find((each) => each.id === id);

    if (!session) {
        return null;
    }

    const then = (run) => () => {
        closeSheet();
        run();
    };

    const pin = pinAction(session, { mode: "global" });
    const unread =
        !session.archived && isSessionUnread(session, store.state)
            ? {
                  icon: "check",
                  label: "Mark read",
                  run: () => markSessionRead(session),
              }
            : unreadAction(session);
    const rename = session.bot === undefined ? renameAction(session) : null;
    const archive = archiveAction(session);

    return html`<${Sheet} title=${session.title ?? "New session"} onClose=${closeSheet}>
        <div class="sheet-list">
            ${pin && sheetAction(pin.icon, pin.active ? "Unpin from the top" : "Pin to the top", then(pin.run), "", pin.disabled)}
            ${unread && sheetAction(unread.icon, unread.label, then(unread.run), "this browser")}
            ${rename && sheetAction(rename.icon, rename.label, then(rename.run), "", rename.disabled)}
            ${archive && sheetAction(archive.icon, archive.label, then(archive.run), "", archive.disabled)}
            ${sheetAction(
                "check",
                "Select",
                then(() => selectFromList(id)),
                "then tap others to add them",
            )}
        </div>
    <//>`;
}
