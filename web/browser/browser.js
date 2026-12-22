// The Browser panel's state, for everything that opens it: whether it is open, and opening an address in it. The
// panel itself is browser-panel.js.

import { panelChange } from "../sessions/settings/shelf-state.js";
import { api, attempt, notify, store } from "../sessions/stream/store.js";

const OPEN_KEY = "nadi.browser";

/** The browser is on while its extension is: the owner turns it off in Extensions. */
export const browserAvailable = () =>
    store.state.server?.extensions?.includes("pocket-browser") === true;

/**
 * Show or hide the panel. Kept per tab, so a reload after a live edit keeps it open. It takes the People panel's and
 * the Files tile's place.
 */
export function setBrowserOpen(open) {
    if (open) {
        const { sheet } = store.state;

        store.set({ ...panelChange("browser"), sheet: sheet?.type === "viewer" ? null : sheet });
    } else {
        sessionStorage.setItem(OPEN_KEY, "0");
        store.set({ browserOpen: false, drawer: false });
    }
}

export const toggleBrowser = () => setBrowserOpen(!store.state.browserOpen);

export const browserApi = (action, body) =>
    api(`c/${store.state.conversationId}/browser/${action}`, body);

/** Open the panel, and an address in it. */
export function openInBrowser(url) {
    setBrowserOpen(true);

    if (url) {
        return attempt(() => browserApi("navigate", { url }).then(reportNavigation));
    }

    return undefined;
}

export function reportNavigation(result) {
    if (result?.error) {
        notify(
            "error",
            /CONNECTION_REFUSED/.test(result.error)
                ? `Nothing answers at that address (${result.error}). Is the server running?`
                : `Could not open it: ${result.error}`,
        );
    }
}

/** The address as the address bar shows it: without http:// and a lone trailing slash. */
export function displayUrl(url) {
    if (!url || url === "about:blank") {
        return "";
    }

    return url.replace(/^https?:\/\//, "").replace(/^([^/?#]+)\/$/, "$1");
}
