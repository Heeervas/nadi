// Memoization wrapper and single-pass lens/flag helpers for `SessionRow` in `sessions.js`.
import { prefetchDevice, toggleLinkedFold } from "../stream/store.js";
import { Component, h } from "preact";
import { isDelegation } from "./session-kind.js";
import { atWork, needsYouCount, unseenResult } from "./session-state.js";

const sameBranches = (a, b) => a === b || (a.length === b.length && a.every((v, i) => v === b[i]));

export function sameRowProps(a, b) {
    const keys = Object.keys(a);

    return (
        keys.length === Object.keys(b).length &&
        keys.every((k) =>
            k === "branches" ? sameBranches(a.branches, b.branches) : Object.is(a[k], b[k]),
        )
    );
}

export const memoSessionRow = (RowComponent) =>
    class SessionRow extends Component {
        shouldComponentUpdate(next) {
            return !sameRowProps(this.props, next);
        }
        render(props) {
            return h(RowComponent, props);
        }
    };

export function sessionLensStats(sessions, linkedWorking, useForkGrouping) {
    const nonEmpty = [];
    const forkParents = new Set();
    let working = 0;
    let delegations = 0;
    let groups = 0;

    for (const s of sessions) {
        if (!s.routineEmptyHome) {
            nonEmpty.push(s);
            working += Number(!s.archived && (atWork(s) || linkedWorking.has(s.id)));
        }

        delegations += Number(!s.archived && isDelegation(s));
        groups += Number(s.groupRoom !== undefined);

        if (useForkGrouping && !s.archived && s.forkedFrom !== undefined) {
            forkParents.add(s.forkedFrom.id);
        }
    }

    const needCount = needsYouCount(nonEmpty);

    return {
        needCount,
        forkParents,
        lensCounts: { attention: needCount, working, delegations, groups },
    };
}

export const createRowHandlers = (ref) => ({
    onPick: (event, id) => ref.current.pick(event, id),
    onSelect: (event, id) => {
        // A press reads what this device kept of its session, for the switch that likely follows.
        prefetchDevice(id);
        ref.current.select(event, id);
    },
    onReview: (id) => ref.current.review(id),
    onAnswer: (id, askId, allow) => ref.current.answer(id, askId, allow),
    onDismiss: (id) => ref.current.dismissOne(id),
    onRead: (id) => ref.current.readOne(id),
    onToggleForks: (id, open) => ref.current.toggleForks(id, open),
    onToggleFold: (id) =>
        toggleLinkedFold(id, {
            defaultFolded: ref.current.quietDelegations,
            autoSig: ref.current.actionableAncestors.get(id) ?? null,
        }),
});

export const rowStoreFlags = (session, ctx) => {
    const open = session.id === ctx.conversationId && !session.archived;

    return {
        open,
        moving: ctx.moving[session.id] !== undefined,
        marked: ctx.isUnread(session.id),
        chatUnread: ctx.hasCollab && ctx.sessionUnread(session) && !open,
        unseen: unseenResult(session),
        pinned: ctx.pinnedSet.has(session.id),
        linkedBusy: ctx.linkedWorking.has(session.id),
        foldResults: ctx.isFolded ? (ctx.foldMarks?.results.get(session.id) ?? 0) : 0,
        foldTrouble: ctx.isFolded ? ctx.foldMarks?.troubles.get(session.id) : undefined,
        home: ctx.server?.home,
        meId: ctx.me?.id,
        hasCollab: ctx.hasCollab,
        steers: ctx.steers,
    };
};

export const shouldSyncOpenSession = (pane, switched, openSession) =>
    openSession !== undefined &&
    !openSession.archived &&
    pane !== "sessions" &&
    (pane !== "vitals" || switched) &&
    (pane !== "routines" || switched || openSession.routine !== undefined);

export const routineToolKey = (tool) =>
    tool?.kind === "routine"
        ? `routine:${tool.home}`
        : tool?.kind === "hook"
          ? `hook:${tool.id}`
          : tool?.kind === "calendar"
            ? "calendar"
            : null;
