// What a connection made again (a phone unlocked, a restart) fetches besides the stream, and when: after the open chat
// shows, and only what the server's stamps in `hello` (`revs`, `Revisions`) say is not what this tab last fetched.

/** How long after the open chat's view the rest waits, so its rows are drawn first; and for a view that never comes. */
const AFTER_VIEW_MS = 50;
const NO_VIEW_MS = 2000;

let owner = null;
let stamps = {};
let fetched = {};
/** A hello came since the page last came back: without one, its stamps may be from before the pause. */
let heard = false;
let awaiting = false;
let timer;
const queue = new Map();

function drain() {
    const runs = [...queue.values()];

    timer = undefined;
    queue.clear();
    runs.forEach((run) => run());
}

const plan = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(drain, ms);
};

/** Take a hello's stamps, for the person (`who`) it is for: what another one fetched counts for nothing. */
export function heardStamps(revs, who) {
    if (who !== owner) {
        fetched = {};
        owner = who;
    }

    stamps = revs ?? {};
    heard = true;
}

/** Run `fetch`, and note the stamp it was asked at once this tab took what came (`took`). */
export async function stamped(name, fetch, took = () => true) {
    const [who, stamp] = [owner, stamps[name]];
    const found = await fetch();

    if (who === owner && took(found)) {
        fetched[name] = stamp;
    }

    return found;
}

/** Whether what this tab last fetched is still what the server has. */
export const unchanged = (name) =>
    heard && stamps[name] !== undefined && stamps[name] === fetched[name];

/** A connection starts, or says hello: with a chat open, what waits (`afterView`) waits for its view. */
export function connecting(chatOpen) {
    awaiting = chatOpen;

    if (queue.size > 0) {
        plan(chatOpen ? NO_VIEW_MS : AFTER_VIEW_MS);
    }
}

/** The open chat's view came, or the word that there is none. */
export function viewed() {
    if (awaiting) {
        awaiting = false;

        if (queue.size > 0) {
            plan(AFTER_VIEW_MS);
        }
    }
}

/** Run `run` once the open chat shows; one asked again under the same `name` replaces it. */
export function afterView(name, run) {
    queue.set(name, run);

    if (timer === undefined) {
        plan(awaiting ? NO_VIEW_MS : AFTER_VIEW_MS);
    }
}

/** Each time the page comes back, run `run` after the chat shows, unless a hello since says `name` is unchanged. */
export function onWake(name, run) {
    document.addEventListener("visibilitychange", () =>
        afterView(name, () => unchanged(name) || run()),
    );
}

if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
        heard = heard && document.visibilityState !== "visible";
    });
}
