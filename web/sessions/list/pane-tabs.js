// Sidebar top-level pane switcher (Bots · Sessions · Routines · Vitals) and pane persistence.
import { useEffect } from "preact/hooks";
import { paneActivity } from "../../bots/profile-session-list.js";
import { html, Icon } from "../../shell/ui.js";
import { RoutinesPane } from "../../triggers/routines-pane.js";
import { VITALS_ICON, VitalsPane } from "../../triggers/vitals-pane.js";
import { readBrowserPreference, store } from "../stream/store.js";
import { isGroupUnread } from "./seen.js";
import { failedRun, isSessionUnread } from "./session-state.js";

export const PANE_KEY = "nadi.sidebarPane";
const paneListeners = new Set();

/** Persist and broadcast pane changes so hidden desktop/mobile sidebars stay in sync. */
export function broadcastPane(next) {
    try {
        localStorage.setItem(PANE_KEY, next);
    } catch {
        // Kept for this page only.
    }

    for (const listener of paneListeners) {
        listener(next);
    }
}

export function useSyncedPane(setPaneState) {
    useEffect(() => {
        paneListeners.add(setPaneState);

        return () => paneListeners.delete(setPaneState);
    }, [setPaneState]);
}

export function readPane() {
    try {
        const stored = readBrowserPreference(localStorage, PANE_KEY);

        return stored === "sessions" || stored === "routines" || stored === "vitals"
            ? stored
            : "bots";
    } catch {
        return "bots";
    }
}

export function resolvePaneChoice(chosenPane, guest, ownerRoutines) {
    if (guest) {
        return "sessions";
    }

    return (chosenPane === "routines" || chosenPane === "vitals") && !ownerRoutines
        ? "bots"
        : chosenPane;
}

export function ownerTabView(pane, ownerRoutines) {
    if (!ownerRoutines) {
        return null;
    }

    if (pane === "routines") {
        return html`<${RoutinesPane} />`;
    }

    return pane === "vitals" ? html`<${VitalsPane} />` : null;
}

export function syncedPaneForSession({ openSession, listed, ownerRoutines }) {
    if (listed) {
        return "bots";
    }

    return openSession.routine !== undefined && ownerRoutines ? "routines" : "sessions";
}

/** Sidebar tabs: bots, sessions, and (unscoped owner only) routines + vitals. */
export function PaneTabs({ pane, onPane, showRoutines }) {
    const dots = paneActivity(store.state, {
        isUnread: isSessionUnread,
        isFailed: failedRun,
        isGroupUnread,
    });
    const tabs = [
        ["bots", "bot", "Bots"],
        ["sessions", "terminal", "Sessions"],
        ...(showRoutines
            ? [
                  ["routines", "clock", "Routines"],
                  ["vitals", VITALS_ICON, "Vitals", true],
              ]
            : []),
    ];

    return html`<div class="pane-tabs" role="tablist" aria-label="Show" data-part="pane-tabs">
        ${tabs.map(
            ([key, icon, label, isPath]) => html`<button
                role="tab"
                class=${`pane-tab ${pane === key ? "on" : ""}`}
                aria-selected=${pane === key}
                title=${label}
                aria-label=${label}
                onClick=${() => onPane(key)}
            >
                ${isPath ? html`<${Icon} path=${icon} size=${17} />` : html`<${Icon} name=${icon} size=${17} />`}
                ${pane !== key && dots.has(key) && html`<span class="pane-dot"></span>`}
            </button>`,
        )}
    </div>`;
}
