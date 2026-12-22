// Phone notifications boot surface: service worker registration and app-icon badge updates.
import { sessionUnread } from "../sessions/stream/store.js";

const supported =
    "serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis;

let registering = null;

/** The service worker that shows notifications. Push needs a secure page: https, or localhost. */
export function registerWorker() {
    if (!supported || !isSecureContext) {
        return Promise.resolve(null);
    }

    registering ??= navigator.serviceWorker.register("/sw.js").catch(() => null);

    return registering;
}

/** The count on the icon, null until this page sets it: the service worker may have set one meanwhile. */
let badged = null;
/** What the count was worked out from: it changes only with these, while streaming updates the store many times a second. */
let countedFrom = null;

/** The home-screen icon counts the sessions that need you: a call waits for approval, or the chat has news. */
export function updateBadge(state) {
    if (!("setAppBadge" in navigator) || !state.me) {
        return;
    }

    if (
        countedFrom?.sessions === state.sessions &&
        countedFrom.chatRead === state.chatRead &&
        countedFrom.conversationId === state.conversationId
    ) {
        return;
    }

    countedFrom = {
        sessions: state.sessions,
        chatRead: state.chatRead,
        conversationId: state.conversationId,
    };
    const count = state.sessions.filter(
        (session) => session.waiting || sessionUnread(session, state),
    ).length;

    if (count === badged) {
        return;
    }

    badged = count;
    (count === 0 ? navigator.clearAppBadge() : navigator.setAppBadge(count)).catch(() => {});
}
