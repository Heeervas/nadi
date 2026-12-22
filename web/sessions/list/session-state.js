// Shared session status, priority counts, navigation helper, and sidebar section header.
import { goHome } from "../../shell/back.js";
import { html, Icon } from "../../shell/ui.js";
import {
    collab,
    isUnread,
    navigate,
    registerWorkspaceAttention,
    sessionUnread,
    setChatReadAt,
    setUnread,
    store,
} from "../stream/store.js";
import { finishedUnseen, markSeen } from "./seen.js";
import { atWork, isDelegation } from "./session-kind.js";

export { atWork };

/**
 * Back to the session list, where it is not beside the conversation: back past the sessions opened from it, as a
 * phone's back would go, or to it in this session's place when history does not lead there.
 */
export const toSessions = () => goHome(() => navigate(null, { replace: true }));

/** Failed subagents nobody has dealt with (seen or dismissed), of a session's counts or the rail's totals. */
export const failing = (counts) => (counts.failed ?? 0) - (counts.dealt ?? 0);

/** A failed run this browser has not seen yet, or marked unread: its cross is solid, and it needs you. */
export const failedRun = (session, state = store.state) =>
    session.failed === true && (isUnread(session.id) || finishedUnseen(session, state));

/** A finished unseen run that warrants attention (excludes silent automated delegations). */
export function unseenResult(session, state = store.state) {
    if (!session || session.archived || !finishedUnseen(session, state)) {
        return false;
    }

    if (
        isDelegation(session) &&
        !session.failed &&
        session.delegationReview !== true &&
        session.wroteLast !== true
    ) {
        return false;
    }

    return true;
}

/**
 * Single canonical unread predicate across all three browser-local signals:
 * explicit unread mark, finished-unseen model/script run, or collaborative chat unread.
 */
export function isSessionUnread(session, state = store.state) {
    if (!session || session.archived) {
        return false;
    }

    return (
        isUnread(session.id) ||
        unseenResult(session, state) ||
        (collab() && session.id !== state.conversationId && sessionUnread(session, state))
    );
}

/** Mark a session fully read across manual mark, finished-unseen, and collaborative chat state. */
export function markSessionRead(session) {
    if (!session) {
        return;
    }

    if (isUnread(session.id)) {
        setUnread(session.id, false);
    }

    markSeen(session.id);

    if (session.chatAt !== undefined) {
        setChatReadAt(session.id, session.chatAt);
    }
}

/** Whether a session demands attention or is actively working right now. */
export function isSessionUrgent(session, sessions = store.state.sessions, state = store.state) {
    if (!session || session.archived) {
        return false;
    }

    return (
        session.waiting === true ||
        atWork(session) ||
        linkedAtWork(sessions).has(session.id) ||
        failedRun(session, state)
    );
}

/** Whether a session should peek past collapse/recent caps (urgent or unread). */
export function isSessionHot(session, sessions = store.state.sessions, state = store.state) {
    return isSessionUrgent(session, sessions, state) || isSessionUnread(session, state);
}

/**
 * What a session asks of you: a call to answer, a failed run to see, or failed subagents nobody dealt with. The ask
 * tool's questions: once the list carries one as `waiting` (and its `approval`), it is an "ask" here too, with nothing
 * else to change; one that waits some other way would be one more case before the rest.
 */
export function needOf(session, state = store.state) {
    if (session.waiting) {
        return "ask";
    }

    if (failedRun(session, state)) {
        return "failed";
    }

    return failing(session.subagents ?? {}) > 0 ? "agents" : null;
}

/** How many sessions need you, as the Priority tab and the rail say: bots' too. Archived sessions are left out. */
export function needsYouCount(sessions = store.state.sessions, state = store.state) {
    return sessions.reduce(
        (sum, session) => sum + (!session.archived && needOf(session, state) ? 1 : 0),
        0,
    );
}

registerWorkspaceAttention(
    (session, state) =>
        isSessionHot(session, state.sessions, state) || needOf(session, state) !== null,
);

const teams = new WeakMap();

/**
 * The sessions whose linked sessions, at any depth, are at work: one that started them waits for their reports, so it
 * is at work too, though nothing runs in it until they answer (pi-pocket 71416647). Once per list of sessions.
 */
export function linkedAtWork(sessions = store.state.sessions) {
    let team = teams.get(sessions);

    if (team !== undefined) {
        return team;
    }

    const byId = new Map(sessions.map((session) => [session.id, session]));

    team = new Set();

    for (const session of sessions) {
        if (session.archived || !atWork(session)) {
            continue;
        }

        let parent = session.linkedFrom?.id;

        while (parent !== undefined && !team.has(parent)) {
            team.add(parent);
            parent = byId.get(parent)?.linkedFrom?.id;
        }
    }

    teams.set(sessions, team);

    return team;
}

/**
 * The square at the start of a session's row: its folder's color, in the shape of where the session is. The first that
 * holds wins: a call waiting for you, Pi or its subagents at work, or its linked sessions, a failed run (solid while new, drawn once seen),
 * finished since this browser last looked or marked unread (solid), and read or never run (hollow).
 */
export function stateMark(
    session,
    working,
    marked,
    sessions = store.state.sessions,
    state = store.state,
) {
    const fresh =
        marked ||
        unseenResult(session, state) ||
        (collab() && session.id !== state.conversationId && sessionUnread(session, state));

    if (session.waiting) {
        return { shape: "waiting", label: "Waiting for approval" };
    }

    if (session.busy || working) {
        return { shape: "working", label: "Working" };
    }

    if (linkedAtWork(sessions).has(session.id)) {
        return { shape: "working", label: "Its linked sessions are working" };
    }

    if (session.failed) {
        return fresh
            ? { shape: "failed", label: "Failed, not read" }
            : { shape: "failed seen", label: "Failed" };
    }

    return fresh ? { shape: "fresh", label: "Not read" } : { shape: "seen", label: "" };
}

/** A row's state for themes (`data-state`), by its square's shape: a documented name that stays when the squares change. */
export const ROW_STATES = {
    waiting: "waiting",
    working: "working",
    failed: "failed",
    fresh: "done",
    seen: "idle",
};

/** A session's square, as its row in the list draws it (the home screen's Jump back in too). */
export function sessionMark(session, sessions = store.state.sessions) {
    const counts = session.subagents ?? {};

    return stateMark(
        session,
        (counts.working ?? 0) + (counts.waiting ?? 0) > 0,
        isUnread(session.id),
        sessions,
    );
}

/**
 * a section's head in the sidebar, as an editor's side bar has them: its name and count fold what is under it
 * (kept with the folded day groups), and a plus adds to it.
 */
export function SectionHead({ name, count, part, folded, onFold, add, onAdd, addControl, action }) {
    return html`<div class="sessions-head">
        ${
            onFold === undefined
                ? html`<span class="section-fold" data-part=${part}>
                      <span class="sessions-name">${name}</span>
                      <span class="sessions-count">${count}</span>
                  </span>`
                : html`<button
            class="section-fold"
            data-part=${part}
            aria-expanded=${!folded}
            title=${folded ? `Show ${name.toLowerCase()}` : `Hide ${name.toLowerCase()}`}
            onClick=${onFold}
        >
            <${Icon} name="chevron" size=${12} />
            <span class="sessions-name">${name}</span>
            <span class="sessions-count">${count}</span>
        </button>`
        }
        ${action}${
            addControl ??
            (onAdd &&
                html`<button class="new-button" title=${add} aria-label=${add} onClick=${onAdd}>
                    <${Icon} name="plus" size=${15} />
                </button>`)
        }
    </div>`;
}
