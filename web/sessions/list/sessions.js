// The sidebar: the rail (Pi, the tools, and you; folded, numbered sessions too) and the session list beside it, in the
// sidebar, the drawer, and a phone's home screen; and the order and archiving of sessions.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Avatar } from "../../bots/avatar.js";
import { Face, faceOf } from "../../faces/face.js";
import { useBack } from "../../shell/back.js";
import { isUnscopedOwner } from "../../access/gate-ui.js";
import { foldedMatch } from "../transcript/format/fold-case.js";
import { wholeOnTile } from "../../shell/peeks.js";
import { RoutinesPane } from "../../triggers/routines-pane.js";
import { sessionForest, unfolded } from "./session-tree.js";
import { globalSessionRows, inBotList, paneActivity } from "../../bots/profile-session-list.js";
import { paneRow } from "../panes/panes.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    chatReadStored,
    collab,
    editSidebar,
    navigate,
    notify,
    isUnread,
    mayAllow,
    openSheet,
    foldsNow,
    holdsOpen,
    readBrowserPreference,
    scoped,
    sessionUnread,
    setChatReadAt,
    setUnread,
    store,
    toggleFoldedLinked,
    workspaceOrder,
} from "../stream/store.js";
import {
    analyzeBulkArchive,
    archiveAction,
    archiveLabel,
    bulkArchiveConfirmText,
    BulkSelectBar,
    BulkSelectCheckbox,
    canBulkSelectSession,
    pinAction,
    renameAction,
    SessionActionBar,
    setArchived,
    toggleChatArchive,
    undoWord,
    unreadAction,
} from "./session-actions.js";
import {
    displaySessionTitle,
    forkBranch,
    groupDirectForks,
    isActiveSession,
    isDelegation,
    displayBotOf,
    ownerBotOf,
    parentIdOf,
    sessionTitleStatusClass,
    sessionVisualState,
    sheenDelayStyle,
    workingSheenClass,
} from "./session-kind.js";
import {
    ForkPill,
    ForkTwigs,
    SessionKindMark,
    SessionNamingCues,
    SessionStateBadge,
} from "./session-row-parts.js";
import {
    finishedUnseen,
    fromServer,
    isGroupUnread,
    markSeen,
    restoreSeen,
    seenSnapshot,
} from "./seen.js";
import { isPinned, prefs, setPrefs } from "../../appearance/theme.js";
import {
    APPLE,
    apartFromViews,
    html,
    Icon,
    shortPath,
    Slide,
    timeAgo,
    useSlide,
} from "../../shell/ui.js";
import { cutWhole } from "../transcript/cut.js";
import { botDoing, botFaceState, BotList } from "./bot-list.js";
import { SidebarGroupFaces } from "./sidebar-unified.js";
import {
    Drawer as RailDrawer,
    RailNav,
    ResizeHandle,
    subagentTotals,
    toggleBoard,
} from "./rail.js";
import {
    atWork,
    failedRun,
    failing,
    isSessionHot,
    isSessionUnread,
    linkedAtWork,
    needOf,
    needsYouCount,
    ROW_STATES,
    SectionHead,
    sessionMark,
    stateMark,
    toSessions,
} from "./session-state.js";

export {
    botDoing,
    botFaceState,
    RailNav,
    ResizeHandle,
    sessionMark,
    subagentTotals,
    toggleBoard,
    toSessions,
};

/** The session list on its way: rows shaped like sessions, lit in turn. */
function LoadingSessions() {
    return html`<div role="status" aria-label="Loading sessions">
        ${[72, 54, 64, 46, 58].map(
            (width, index) =>
                html`<div
                    class="session-placeholder"
                    aria-hidden="true"
                    style=${`--width: ${width}%; --delay: ${index * 0.12}s`}
                >
                    <span></span>
                </div>`,
        )}
    </div>`;
}

/** `text` cut to `length` characters at most, with an ellipsis: a title or a command in a notice. */
const truncate = (text, length) => (text.length > length ? `${cutWhole(text, length - 1)}…` : text);

const CLOSED_KEY = "nadi.closedGroups";

const readClosed = () => {
    try {
        return new Set(JSON.parse(readBrowserPreference(localStorage, CLOSED_KEY) ?? "[]"));
    } catch {
        return new Set();
    }
};

/** The fold's name for a screen reader: how many, and what its dot says (`aria-expanded` says whether they show). */
function foldLabel(kids, trouble) {
    const count = `${kids} linked ${kids === 1 ? "session" : "sessions"}`;

    return trouble === "waiting"
        ? `${count}, one needs you`
        : trouble === "failed"
          ? `${count}, one failed`
          : count;
}

/**
 * Whether a session folded away under each row waits for you or failed, by row id: the fold shows it, as a folded group
 * does. The first such session under a row, in list order, is the one told. noid: one pass over the group, not one per
 * folded row (the main bot draws the whole list again on every change).
 */
function hiddenTroubles(group) {
    const troubles = new Map();
    const above = [];

    for (const row of group.hidden) {
        const depth = row.branches.length;

        while (above.length > 0 && above.at(-1).depth >= depth) {
            above.pop();
        }

        const shape = sessionMark(row.session).shape;

        if (shape === "waiting" || shape === "failed") {
            for (const each of above) {
                if (!troubles.has(each.id)) {
                    troubles.set(each.id, shape);
                }
            }
        }

        above.push({ id: row.session.id, depth });
    }

    return troubles;
}

/** Unique delegated descendants with an unopened result under each folded row, by row id. */
function hiddenResults(group) {
    const counts = new Map();
    const above = [];

    for (const row of group.hidden) {
        const depth = row.branches.length;

        while (above.length > 0 && above.at(-1).depth >= depth) {
            above.pop();
        }

        if (row.session.delegationReview === true) {
            for (const each of above) {
                counts.set(each.id, (counts.get(each.id) ?? 0) + 1);
            }
        }

        above.push({ id: row.session.id, depth });
    }

    return counts;
}

/** Folded-row troubles and unopened delegation results over `group.hidden`. */
function hiddenFoldMarks(group) {
    return { troubles: hiddenTroubles(group), results: hiddenResults(group) };
}

function SessionFoldButton({ sessionId, kids, folded, foldHeld, foldTrouble }) {
    if (kids <= 0) {
        return null;
    }

    const verb = folded ? "Show" : "Hide";
    const noun = kids === 1 ? "session" : "sessions";

    return html`<button
        class=${`session-fold ${folded ? "folded" : ""}`}
        data-part="session-fold"
        aria-expanded=${!folded}
        aria-label=${foldLabel(kids, foldTrouble)}
        title=${
            foldHeld
                ? "The open session is among them, so they show"
                : `${verb} ${kids} linked ${noun}`
        }
        disabled=${foldHeld}
        onClick=${() => toggleFoldedLinked(sessionId)}
    >
        ${
            foldTrouble &&
            html`<span class=${`group-trouble ${foldTrouble}`} aria-hidden="true"></span>`
        }
        <span class="session-fold-pill">
            ${kids}
            <${Icon} name="down" size=${10} />
        </span>
    </button>`;
}

function SessionResultCue({ session, folded, foldResults, editMode }) {
    if (editMode) {
        return null;
    }

    if (session.delegationReview === true) {
        return html`<span
            class="sk-badge is-result session-result-badge"
            data-part="session-result-badge"
            >Result in chat</span
        >`;
    }

    if (folded && foldResults > 0) {
        return html`<span
            class="sk-badge is-result session-fold-result"
            data-part="session-fold-result"
            >${foldResults} ${foldResults === 1 ? "result" : "results"}</span
        >`;
    }

    return null;
}

const DAY = 86_400_000;

/** Which day bucket a time falls in, in this device's time zone. */
function dayGroup(ms) {
    const today = new Date();

    today.setHours(0, 0, 0, 0);
    const start = today.getTime();

    if (ms >= start) {
        return "Today";
    }

    if (ms >= start - DAY) {
        return "Yesterday";
    }

    if (ms >= start - 6 * DAY) {
        return "This week";
    }

    if (ms >= start - 29 * DAY) {
        return "This month";
    }

    return "Earlier";
}

/** `~/Development/pi-pocket` with its last part bold, for a folder group's name. */
function FolderName({ path }) {
    const at = path.lastIndexOf("/");

    if (at <= 0) {
        return html`<b class="last">${path}</b>`;
    }

    // A long path gives way before its last part does.
    return html`<span class="first">${path.slice(0, at + 1)}</span>
        <b class="last">${path.slice(at + 1)}</b>`;
}

/** The text with what matched the search marked. */
function Highlight({ text, needle }) {
    if (!needle) {
        return text;
    }

    // the place in the text as written, which lowercasing may have moved.
    const found = foldedMatch(text, needle);

    if (found === null) {
        return text;
    }

    const [at, end] = found;

    return html`${text.slice(0, at)}
    <mark>${text.slice(at, end)}</mark>
    ${text.slice(end)}`;
}

// ─── Priority: sessions by what they ask of you ──────────────────────────────────────────────────────────────────────

/** Where a session goes in Priority: `needs`, `ready` (to read), `working`, or `quiet`. The first that holds wins. */
function slotOf(session, { state, answered }) {
    const need = needOf(session, state);
    const ask = session.approval;
    // A call answered from here is no longer yours while the list has not heard yet, unless more wait behind it.
    const answeredNow =
        need === "ask" && ask !== undefined && answered.has(ask.id) && ask.count <= 1;

    if (need !== null && !answeredNow) {
        return "needs";
    }

    if (!isDelegation(session) && isSessionUnread(session, state)) {
        return "ready";
    }

    return atWork(session) || linkedAtWork(state.sessions).has(session.id) ? "working" : "quiet";
}

/** The order of Needs you: calls waiting longest first, then failed runs, then failed subagents, newest first. */
const NEED_RANK = { ask: 0, failed: 1, agents: 2 };

/**
 * Priority's groups: Needs you, Ready to read, Working, and Quiet, each only while it holds a session. `held` is the
 * open session, the group it was in before it was opened, and whether it waited on a call then or since (`asked`):
 * reading it there does not move it until another opens.
 */
function priorityGroups(shown, ctx, held) {
    const slots = { needs: [], ready: [], working: [], quiet: [] };

    for (const session of shown) {
        let slot = slotOf(session, ctx);

        // Reading the open session moves it nowhere until another opens. A new need still comes first, and a call
        // answered goes where it goes now.
        if (
            session.id === held.id &&
            held.slot !== null &&
            slot !== held.slot &&
            slot !== "needs" &&
            !(held.slot === "needs" && held.asked)
        ) {
            slot = held.slot;
        }

        // A bot's, routine's or Group room's chat shown only above its own stays in Quiet unless it needs you.
        if (ctx.parentsOnly?.has(session.id) && slot !== "needs") {
            slot = "quiet";
        }

        slots[slot].push(session);
    }

    // Each session's kind of need once, not on every comparison.
    const ranks = new Map(
        slots.needs.map((session) => [session, NEED_RANK[needOf(session, ctx.state)] ?? 3]),
    );
    const rank = (session) => ranks.get(session);

    slots.needs.sort((a, b) => {
        const kinds = rank(a) - rank(b);

        if (kinds !== 0) {
            return kinds;
        }

        return rank(a) === 0
            ? (a.approval?.at ?? 0) - (b.approval?.at ?? 0)
            : (b.endedAt ?? b.updatedAt) - (a.endedAt ?? a.updatedAt);
    });

    const rowsOf = (list) => list.map((session) => ({ session, branches: [], descendants: 0 }));

    // Quiet is a tree, as Recent: a row that needs you, is unread or works leaves it for its own group.
    const treeOf = (list) => {
        const forest = sessionForest(list, { pinned: ctx.pinned });
        const rows = forest.roots.flatMap((root) => forest.rows.get(root.id));

        return { rows: unfolded(rows, ctx.folded), hidden: rows };
    };

    const groups = [];

    for (const [slot, label] of [
        ["needs", "Needs you"],
        ["ready", "Ready to read"],
        ["working", "Working"],
        ["quiet", "Quiet"],
    ]) {
        if (slots[slot].length > 0) {
            const { rows, hidden } =
                slot === "quiet"
                    ? treeOf(slots[slot])
                    : { rows: rowsOf(slots[slot]), hidden: rowsOf(slots[slot]) };

            groups.push({
                key: `priority:${slot}`,
                slot,
                label,
                total: hidden.length,
                rows,
                hidden,
            });
        }
    }

    return {
        groups,
        slots: new Map(
            groups.flatMap((group) => group.rows.map((row) => [row.session.id, group.slot])),
        ),
    };
}

/** Groups that start folded: the person's first unfolding is kept as `!key` in the same stored set as the folds. */
const FOLDED_AT_FIRST = new Set(["priority:quiet"]);

/** How long the focus waits for the next call's Review to draw after an answer, before the list takes it. */
const FOCUS_WAIT_MS = 1000;

/** The most rows Needs you shows before "Show N more": a flood of calls would push everything else away. */
const NEEDS_SHOWN = 6;

/** The rows of a group that show: Needs you cuts off after a few, but for the row whose call is open. */
function visibleRows(group, asking, all) {
    return group.slot !== "needs" || all || group.rows.length <= NEEDS_SHOWN
        ? group.rows
        : group.rows.filter((row, index) => index < NEEDS_SHOWN || row.session.id === asking);
}

/** Whether this person can dismiss what a row of Needs you asks: a failed run anyone sees; subagents, who steers. */
const dismissable = (session, need = needOf(session)) =>
    need === "failed" ||
    (need === "agents" && canSteer() && (session.failedAgents ?? []).length > 0);

/**
 * Sessions seen, and their marks cleared. Gives back what undoes it: it puts back only what is still as this made it,
 * so a session read since, here or in another tab, stays read.
 */
function seeAll(ids) {
    const seen = seenSnapshot(ids);
    const marked = ids.filter((id) => isUnread(id));

    for (const id of ids) {
        markSeen(id);
    }

    const set = seenSnapshot(ids);

    for (const id of marked) {
        setUnread(id, false);
    }

    return () => {
        const back = restoreSeen(seen, set);

        for (const id of marked.filter((each) => back.has(each) && !isUnread(each))) {
            setUnread(id, true);
        }
    };
}

/** A failed run seen, and its failed subagents dealt with: what leaves Needs you. Undone only for the run. */
async function dismissFailures(list) {
    const ids = list.filter((session) => failedRun(session)).map((session) => session.id);
    const undo = seeAll(ids);
    // Each session's failed subagents at once, up to the newest failure its row showed.
    const agents = canSteer()
        ? list.filter((session) => (session.failedAgents ?? []).length > 0)
        : [];
    const results = await Promise.allSettled(
        agents.map((session) =>
            api(`c/${session.id}/dismiss-failed`, { before: session.failedAgents[0].at }),
        ),
    );
    const refused = results.find((result) => result.status === "rejected");

    if (refused) {
        notify("error", refused.reason?.message ?? String(refused.reason));
    }

    const what =
        list.length === 1
            ? `“${truncate(list[0].title ?? "New session", 48)}”`
            : `${list.length} failed`;

    // A subagent's failure that was dealt with stays dealt with: there is no way back, so no undo.
    if (agents.length > 0 || ids.length === 0) {
        notify("info", `Dismissed ${what}.`);

        return;
    }

    notify("info", `Dismissed ${what}. ${undoWord()} to undo.`, undo);
}

/** Mark sessions read: a finished run seen, a mark cleared, new chat read. Says so in a notice that undoes it. */
function markRead(list, { say = true } = {}) {
    const chats = list
        .filter((session) => session.chatAt !== undefined && sessionUnread(session))
        .map((session) => [session.id, chatReadStored(session.id), session.chatAt]);
    const undo = seeAll(list.map((session) => session.id));

    for (const [id, , read] of chats) {
        setChatReadAt(id, read);
    }

    if (!say) {
        return;
    }

    // Undo puts back only what is still as this made it: a chat read since stays read too.
    notify("info", `Marked ${list.length} read. ${undoWord()} to undo.`, () => {
        undo();

        for (const [id, before, read] of chats) {
            if (chatReadStored(id) === read) {
                setChatReadAt(id, before);
            }
        }
    });
}

/** "2 working · 1 failed subagents": a session's subagents, for the ⑂ mark's tooltip. */
function subagentsTip(counts) {
    const shown = { ...counts, failed: failing(counts) };
    const kinds = ["working", "waiting", "failed"].filter((kind) => shown[kind] > 0);
    const total = kinds.reduce((sum, kind) => sum + shown[kind], 0);

    return `${kinds.map((kind) => `${shown[kind]} ${kind}`).join(" · ")} subagent${total === 1 ? "" : "s"}`;
}

/**
 * How long a finger rests on a row before its actions open; how far it may stray meanwhile (as far as a scroll, or the
 * drawer's drag); and how long before the row shows the press, so a scroll's start does not light it.
 */
const PRESS_MS = 450;
const PRESS_SLOP = 8;
const PRESS_SHOWS_MS = 100;

/** The list whose row a finger last held: Select in that row's sheet selects there. */
let pressedIn = null;

/**
 * Select a session in the list where its row was held, and let taps there select more (or let go), as Ctrl/⌘+click
 * does with a mouse. From the sheet a long press opens.
 */
export function selectFromList(id) {
    pressedIn?.current?.(id);
}

/** Decorative rails, limited to the last three levels of the presentation tree. */
function SessionBranches({ branches }) {
    if (branches.length === 0) {
        return null;
    }

    return html`<span class="session-branches" data-part="session-branches" aria-hidden="true">
        ${branches.slice(-3).map(
            (continues, index, visible) => html`<span
                class=${`${continues ? "continues" : ""} ${index === visible.length - 1 ? "elbow" : ""}`}
            ></span>`,
        )}
    </span>`;
}

/**
 * One session on one line: its folder's color in the shape of its state, its title, and on the right what goes on there (its working subagents,
 * who else is in it, Pi working, a call waiting for you), unread chat, and how long ago. Its folder and model are in
 * its tooltip.
 */
function SessionRow({
    session,
    ownerBot = null,
    branches,
    kids = 0,
    folded = false,
    foldHeld = false,
    foldMarks,
    forkCount = 0,
    forksOpen = false,
    forkTrouble = null,
    onToggleForks,
    index,
    number,
    needle,
    selected,
    editMode = false,
    selectable = true,
    pressing,
    folders,
    onPick,
    onSelect,
    slot,
    need = null,
    expanded = false,
    answering = false,
    glow = false,
    ownCall = false,
    onReview,
    onAnswer,
    onDismiss,
    onRead,
    detail,
}) {
    const { conversationId, server, me } = store.state;
    const open = session.id === conversationId && !session.archived;
    const marked = isUnread(session.id);
    const unread = collab() && sessionUnread(session) && !open;
    const moving = store.state.moving[session.id] !== undefined;
    const rawTitle = session.title ?? "New session";
    const title = displaySessionTitle(session);
    const path = shortPath(session.cwd, server?.home);
    const where = [
        session.worktree ? `${path} ⎇ ${session.worktree.branch}` : path,
        session.model,
    ].filter(Boolean);
    // A search can match the folder or model instead of the title: the row shows which.
    let hit =
        needle && !rawTitle.toLowerCase().includes(needle)
            ? [path, session.cwd, session.model].find((text) =>
                  text?.toLowerCase().includes(needle),
              )
            : undefined;

    // A path from the folder that matched: its start is the same in every row, and would push the match out of sight.
    if (hit && hit !== session.model) {
        const parts = hit.split("/");
        const at = parts.findLastIndex((part) => part.toLowerCase().includes(needle));

        hit = at > 0 ? `…/${parts.slice(at).join("/")}` : hit;
    }

    const counts = session.subagents ?? {};
    const live = (counts.working ?? 0) + (counts.waiting ?? 0);
    const failed = failing(counts);
    // Subagents at work, or failed ones nobody dealt with, but not over a call waiting for you: that says more.
    const fork = !session.waiting && (live > 0 || failed > 0);
    const person = collab() ? (session.people ?? []).find((each) => each.id !== me?.id) : undefined;
    const mark = stateMark(session, live > 0, marked);
    // Finished since this browser last looked: its result is unread, so its title reads bold.
    const unseen = finishedUnseen(session);
    const steers = canSteer();
    const visual = sessionVisualState(mark, { steers });
    const isInfinite = session.bot !== undefined;
    // In Priority's Needs you, what the session asks of you (`need`, from `needOf`): its row has a button at its right,
    // and says why in its tooltip.
    const ask = need === "ask" ? session.approval : undefined;
    const names = (session.failedAgents ?? []).map((agent) => agent.name);
    const why =
        need === "ask"
            ? ask && `${ask.tool} · ${ask.subject}`
            : need === "failed"
              ? `Run failed${session.failure ? `: ${session.failure}` : ""}`
              : need === "agents"
                ? failed === 1 && names.length > 0
                    ? `Subagent ${names[0]} failed`
                    : `${failed} subagents failed`
                : undefined;
    // A failed subagent is dealt with by someone who steers; a failed run is only seen, which anyone can do.
    const dismisses = need !== null && need !== "ask" && dismissable(session, need);
    // A row with a parent says how it hangs from it, as the lineage bar's edge pill does: nested or not.
    const edge =
        parentIdOf(session) !== undefined
            ? session.delegatedFrom
                ? `→ ${ownerBot?.bot.name ?? "Bot"}`
                : session.linkedFrom
                  ? "Linked"
                  : session.botStartedFrom
                    ? "Started"
                    : undefined
            : undefined;
    // The Folders tab names the folder above the row already: its model comes first. And why the row needs you.
    const tip = [
        rawTitle,
        ...(detail ? [detail] : []),
        ...(why ? [why] : []),
        ...(folders ? where.reverse() : where),
    ].join(" · ");
    // Archive, pin, rename, and mark-unread show on hover; an archived session only comes back, and only for people who steer.
    // In Priority a row that needs you has its button instead, and one to read marks itself read in pin's place.
    const beside = paneRow(session, editMode);
    const rowActions =
        slot === "needs" || editMode
            ? []
            : [
                  archiveAction(session),
                  slot === "ready"
                      ? unreadAction(session, { slot, onRead })
                      : pinAction(session, {
                            mode: "global",
                            className: "session-pin",
                        }),
                  slot !== "ready" && unreadAction(session, { className: "session-unread" }),
                  !session.archived && slot !== "ready" && renameAction(session),
              ].filter(Boolean);
    const sheenOn = visual.working && slot !== "needs";
    const rowStyle = `--i:${index};--linked-depth:${Math.min(branches.length, 3)}`;

    return html`<div
        class=${`session-row ${kids > 0 ? "with-fold" : ""} ${forkCount > 0 ? "has-forks" : ""} ${slot === "needs" ? "needs-you" : ""} ${expanded ? "asking" : ""} ${glow ? "glow" : ""} ${open ? "active" : ""} ${selected ? "selected" : ""} ${editMode ? "is-editing" : ""} ${editMode && !selectable ? "is-unselectable" : ""} ${pressing ? "pressing" : ""} ${moving ? "moving" : ""} ${marked ? "marked-unread" : ""} ${unseen ? "unseen" : ""} ${isInfinite ? "is-infinite-row" : ""} ${rowActions.length === 0 ? "no-acts" : ""}`}
        data-part="session-row"
        data-state=${ROW_STATES[mark.shape.split(" ")[0]]}
        data-id=${session.id}
        style=${rowStyle}
    >
        <${SessionBranches} branches=${branches} />
        <button
            class=${`session ${unread ? "unread" : ""} ${workingSheenClass(session, sheenOn)}`}
            data-part="session-button"
            style=${sheenOn ? sheenDelayStyle(session.id) : undefined}
            role=${editMode && selectable ? "checkbox" : undefined}
            aria-checked=${editMode && selectable ? (selected ? "true" : "false") : undefined}
            aria-disabled=${editMode && !selectable ? "true" : undefined}
            aria-current=${!editMode && open ? "page" : undefined}
            ...${beside.drag}
            onPointerDown=${(event) => onSelect(event, session.id)}
            onClick=${(event) => onPick(event, session.id)}
            onContextMenu=${(event) => event.ctrlKey && event.preventDefault()}
            title=${tip}
        >
            ${
                editMode &&
                html`<span class="session-bulk-slot">
                    ${selectable && html`<${BulkSelectCheckbox} checked=${selected} />`}
                </span>`
            }
            <span class="session-mark">
                ${
                    !editMode && selected
                        ? html`<span class="state-check" role="img" aria-label="Selected">
                            <${Icon} name="check" size=${9} />
                        </span>`
                        : html`<${SessionKindMark}
                            session=${session}
                            mark=${mark}
                            size=${14}
                            part="session-mark"
                        />`
                }
            </span>
            <span class=${`session-title ${hit ? "with-hit" : ""} ${ownerBot ? "with-bot" : ""}`}>
                ${
                    ownerBot &&
                    html`<span class="session-bot-face" aria-hidden="true">
                        <${Face}
                            ...${faceOf(ownerBot.bot)}
                            size=${18}
                            animated=${false}
                            label=${ownerBot.bot.name}
                        />
                    </span>`
                }
                ${
                    hit || detail
                        ? html`<span class=${`session-name ${sessionTitleStatusClass(session)}`}>
                              ${title}
                          </span>
                            <span class="session-hit">
                                ${hit ? html`<${Highlight} text=${hit} needle=${needle} />` : detail}
                            </span>`
                        : html`<span
                              class=${`session-name-plain ${sessionTitleStatusClass(session)}`}
                          >
                              <${Highlight} text=${title} needle=${needle} />
                          </span>`
                }
            </span>
            <span class="session-side">
                ${
                    fork &&
                    html`<span
                        class=${`session-fork ${live > 0 ? "" : "failed"}`}
                        title=${subagentsTip(counts)}
                    >
                        <${Icon} name="fork" size=${10} />${live > 0 ? live : failed}
                    </span>`
                }
                ${
                    slot !== "needs" &&
                    !fork &&
                    person &&
                    html`<${Avatar} person=${person} size=${18} />`
                }
                <${SessionNamingCues} session=${session} />
                ${slot === undefined && html`<${SessionStateBadge} visual=${visual} />`}
                <${SessionResultCue}
                    session=${session}
                    folded=${folded}
                    foldResults=${foldMarks?.results.get(session.id) ?? 0}
                    editMode=${editMode}
                />
                ${
                    slot !== "needs" &&
                    (unread || marked) &&
                    html`<span
                        class="unread-dot"
                        title=${marked ? "Marked unread" : "New chat messages"}
                    ></span>`
                }
                ${
                    edge &&
                    html`<span
                        class=${`lineage-node-edge session-edge ${edge.startsWith("→") ? "to-bot" : ""}`}
                        >${edge}</span
                    >`
                }
                ${
                    slot !== "needs" &&
                    !visual.badge &&
                    html`<span class="session-time">${timeAgo(session.updatedAt)}</span>`
                }
                ${
                    number !== undefined &&
                    number < 9 &&
                    html`<kbd class="session-num">${number + 1}</kbd>`
                }
            </span>
        </button>
        ${
            ask &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill attn"
                    data-part="session-review"
                    data-review=${session.id}
                    aria-expanded=${expanded}
                    title="See the call, then allow or deny it"
                    onClick=${() => onReview(session.id)}
                >
                    Review
                </button>
            </span>`
        }
        ${
            dismisses &&
            html`<span class="session-quick" data-part="session-quick">
                <button
                    class="quick-pill icon-only"
                    data-part="session-dismiss"
                    title=${`Dismiss: ${why}`}
                    aria-label=${`Dismiss: ${why}`}
                    onClick=${() => onDismiss(session.id)}
                >
                    <${Icon} name="close" size=${12} />
                </button>
            </span>`
        }
        ${
            slot !== "needs" &&
            rowActions.length > 0 &&
            html`<${SessionActionBar}
                session=${session}
                actions=${rowActions}
                className="session-actions"
                buttonClass="icon-button session-act"
                iconSize=${14}
                activeClass="on"
            />`
        }
        <${SessionFoldButton}
            sessionId=${session.id}
            kids=${kids}
            folded=${folded}
            foldHeld=${foldHeld}
            foldTrouble=${foldMarks?.troubles.get(session.id)}
        />
        ${
            kids === 0 &&
            forkCount > 0 &&
            html`<${ForkPill}
                count=${forkCount}
                expanded=${forksOpen}
                trouble=${forkTrouble}
                onToggle=${onToggleForks}
                sessionTitle=${title}
            />`
        }
        ${
            expanded &&
            ask &&
            html`<${NeedAsk}
                session=${session}
                ask=${ask}
                steers=${steers}
                ownCall=${ownCall}
                answering=${answering}
                onAnswer=${onAnswer}
            />`
        }
    </div>`;
}

/**
 * The call a row in Needs you waits on, open in the row: the tool and the whole command, who asks (Lancet Guard or a
 * bot), why, and how long ago, with Deny and Allow. The rules are its card's (`ApprovalCard`) and a peek tile's
 * (`PeekApproval`): only someone who steers answers; a command that does not show whole is not allowed from here (Open
 * shows it where it waits), and neither is a call that the "others" rule keeps from this person. "Always allow", for a
 * bot's call, is only on its card. A question (`form`) is only opened: its fields are on its card.
 */
function NeedAsk({ session, ask, steers, ownCall, answering, onAnswer }) {
    const whole = wholeOnTile(ask);
    const ago = timeAgo(fromServer(ask.at));
    const more = ask.count > 1 ? ` · +${ask.count - 1}` : "";
    // a bot's call asks as the bot the session is, or works for; Lancet Guard asks with ids of its own.
    const bot = ask.id.startsWith("noid:") ? (session.bot ?? session.worksFor) : undefined;
    const why = [bot && `${bot.name} asks`, ask.reason].filter(Boolean).join(" · ");
    const tooLong = ask.form || whole ? "" : `${why ? " · " : ""}too long to allow from here`;
    const answers = steers && !ask.form;

    return html`<div class="need-ask" data-part="session-ask">
        <div
            class=${`need-command ${whole ? "" : "long"}`}
            data-part="session-ask-command"
            title=${ask.subject}
        >
            <code>
                <span class="need-tool"><${Icon} name="shield" size=${11} />${ask.tool}</span>
                ${ask.subject}
            </code>
        </div>
        <div class="need-why" data-part="session-ask-reason">${why}${tooLong}</div>
        <div class="need-foot">
            <span
                class="need-when"
                title=${ask.count > 1 ? `${ask.count - 1} more waiting in this session` : undefined}
            >${ago === "now" ? "just now" : `${ago} ago`}${more}</span>
            ${
                answers &&
                html`<button
                    class="need-button"
                    data-part="session-deny"
                    disabled=${answering}
                    onClick=${() => onAnswer(session.id, ask.id, false)}
                >
                    Deny
                </button>`
            }
            ${
                answers && whole && !ownCall
                    ? html`<button
                          class="need-button primary"
                          data-part="session-allow"
                          disabled=${answering}
                          onClick=${() => onAnswer(session.id, ask.id, true)}
                      >
                          Allow
                      </button>`
                    : html`<button
                          class=${`need-button ${answers ? "" : "primary"}`}
                          data-part="session-ask-open"
                          title="See the whole call where it waits"
                          onClick=${() => navigate(ask.conversationId)}
                      >
                          Open
                      </button>`
            }
        </div>
    </div>`;
}

/** Sessions in groups: pinned, then by day or by folder. While searching, one flat list of matches. */
function groupsOf(shown, { tab, needle, home, pinned }) {
    if (needle !== "" || tab === "archived") {
        return [{ key: "flat", label: needle ? "Matches" : "Archived", rows: shown }];
    }

    const groups = [];
    const byId = new Map(shown.map((session) => [session.id, session]));
    // In the order they were pinned, as the workspace order (`sessionOrder`) and the launcher count them.
    const pins = pinned.map((id) => byId.get(id)).filter(Boolean);

    if (pins.length > 0) {
        groups.push({ key: "pinned", label: "Pinned", rows: pins });
    }

    const rest = shown.filter((session) => !pinned.includes(session.id));
    const byKey = new Map();

    for (const session of rest) {
        const key = tab === "folders" ? `dir:${session.cwd}` : `day:${dayGroup(session.updatedAt)}`;

        if (!byKey.has(key)) {
            byKey.set(key, {
                key,
                label:
                    tab === "folders"
                        ? html`<${FolderName} path=${shortPath(session.cwd, home)} />`
                        : dayGroup(session.updatedAt),
                rows: [],
            });
        }

        byKey.get(key).rows.push(session);
    }

    return [...groups, ...byKey.values()];
}

const TABS = [
    ["priority", "Priority"],
    ["recent", "Recent"],
    ["folders", "Folders"],
    ["archived", "Archived"],
];

/** The tab a browser starts on, from the choice it kept (`prefs().group`): Recent when it kept none. */
const TAB_OF_GROUP = { folder: "folders", priority: "priority" };
const tabOf = (group) => TAB_OF_GROUP[group] ?? "recent";
/** The choice a tab keeps (`prefs().group`): the other way round. */
const groupOf = (tab) =>
    Object.keys(TAB_OF_GROUP).find((group) => TAB_OF_GROUP[group] === tab) ?? "recent";

/**
 * What the full list searched for and how far it was scrolled, kept while the tab lives: on a phone the list goes when a
 * session opens, and back from the session shows it again as it was.
 */
const listKept = { query: "", scroll: 0 };

/** which list the sidebar shows, bots or sessions, as its tabs last chose. */
const PANE_KEY = "nadi.sidebarPane";

function readPane() {
    try {
        const stored = readBrowserPreference(localStorage, PANE_KEY);

        return stored === "sessions" || stored === "routines" ? stored : "bots";
    } catch {
        return "bots";
    }
}

/**
 * the sidebar's tabs, as Claude's chat and code ones: an icon each for the bots, sessions, and (owner only)
 * routines, the one shown pressed. A dot on one that is hidden says something there is at work or needs you.
 */
function PaneTabs({ pane, onPane, showRoutines }) {
    const dots = paneActivity(store.state, {
        isUnread: isSessionUnread,
        isFailed: failedRun,
        isGroupUnread,
    });
    const tabs = [
        ["bots", "bot", "Bots"],
        ["sessions", "terminal", "Sessions"],
        ...(showRoutines ? [["routines", "clock", "Routines"]] : []),
    ];

    return html`<div class="pane-tabs" role="tablist" aria-label="Show" data-part="pane-tabs">
        ${tabs.map(
            ([key, icon, label]) => html`<button
                role="tab"
                class=${`pane-tab ${pane === key ? "on" : ""}`}
                aria-selected=${pane === key}
                title=${label}
                aria-label=${label}
                onClick=${() => onPane(key)}
            >
                <${Icon} name=${icon} size=${17} />
                ${pane !== key && dots.has(key) && html`<span class="pane-dot"></span>`}
            </button>`,
        )}
    </div>`;
}

const LENS_CHIPS = [
    ["all", "All"],
    ["attention", "Attention"],
    ["working", "Working"],
    ["forks", "Forks"],
    ["delegations", "Delegations"],
    ["groups", "Groups"],
    ["routines", "Routines"],
];
/** Lenses on what only the unscoped owner has: routines, bots' hand-offs, and Group rooms. */
const OWNER_LENSES = new Set(["routines", "delegations", "groups"]);
/** A row with no fork branch (`forkBranch`). */
const NO_FORKS = Object.freeze({ forks: [], state: null, opens: false });
/** Group rooms show only in their own lens, and where they need you or work. */
const GROUP_ROOM_LENSES = new Set(["groups", "attention", "working"]);

/** "Sender → bot" for a delegation's row: the chat that handed it on, and the bot doing it. */
function delegationRoute(session, sessionsById, botsById) {
    const source = sessionsById.get(session.delegatedFrom?.id ?? session.linkedFrom?.id);
    const from = source && (ownerBotOf(source, botsById)?.bot.name ?? displaySessionTitle(source));
    const to = displayBotOf(session, botsById)?.bot.name;

    return from || to ? `${from ?? "…"} → ${to ?? "…"}` : undefined;
}

/** The Groups lens: one folding section per Group (its faces and name), its bots' rooms inside, newest first. */
function groupRoomSections(roots, forest, botsById) {
    const bots = new Map([...botsById].map(([id, anchor]) => [id, anchor.bot]));
    const sections = new Map();

    for (const room of roots) {
        const key = `group:${room.groupRoom.groupId}`;
        const section = sections.get(key) ?? { key, name: room.groupName ?? "Group", rows: [] };

        section.rows.push(...forest.rows.get(room.id));
        sections.set(key, section);
    }

    return [...sections.values()].map(({ key, name, rows }) => ({
        key,
        label: html`<${SidebarGroupFaces}
                members=${rows.map(({ session }) => session.groupRoom.botId)}
                botMap=${bots}
                size=${16}
            />
            <b>${name}</b>`,
        rows,
        total: rows.length,
        hidden: rows,
    }));
}

function AttentionShelf({ items, open, onToggle, botsById, conversationId, steers, sessions }) {
    if (items.length === 0) {
        return null;
    }

    return html`<section
        class=${`attention-shelf ${open ? "" : "closed"}`}
        data-part="attention-shelf"
        aria-label="Needs attention"
    >
        <button
            type="button"
            class="attention-shelf-head"
            aria-expanded=${open ? "true" : "false"}
            onClick=${onToggle}
        >
            <span class="attention-shelf-title">Needs you</span>
            <span class="attention-shelf-count">${items.length}</span>
            <${Icon} name="down" size=${11} />
        </button>
        ${
            open &&
            html`<div class="attention-shelf-list">
                ${items.map((session) => {
                    const mark = sessionMark(session, sessions);
                    const visual = sessionVisualState(mark, { steers });
                    const ownerBot = displayBotOf(session, botsById);
                    const title = displaySessionTitle(session);
                    const current = session.id === conversationId;

                    return html`<button
                        key=${session.id}
                        type="button"
                        class=${`attention-shelf-row ${current ? "active" : ""} ${workingSheenClass(session, visual.working)}`}
                        data-id=${session.id}
                        style=${visual.working ? sheenDelayStyle(session.id) : undefined}
                        title=${session.title ?? title}
                        onClick=${() => navigate(session.id)}
                    >
                        <${SessionKindMark}
                            session=${session}
                            mark=${mark}
                            size=${13}
                            part="attention-mark"
                        />
                        ${
                            ownerBot &&
                            html`<span class="session-bot-face" aria-hidden="true">
                                <${Face}
                                    ...${faceOf(ownerBot.bot)}
                                    size=${18}
                                    animated=${false}
                                    label=${ownerBot.bot.name}
                                />
                            </span>`
                        }
                        <span
                            class=${`attention-shelf-name ${sessionTitleStatusClass(session)}`}
                        >
                            ${title}
                        </span>
                        <${SessionNamingCues} session=${session} />
                        <${SessionStateBadge} visual=${visual} />
                    </button>`;
                })}
            </div>`
        }
    </section>`;
}

function sessionDiscovery(sessions, { tab, lens, needle, home }) {
    const activeLens = tab === "recent" && (needle === "" || lens === "routines") ? lens : "all";
    const candidates = globalSessionRows(sessions, {
        tab,
        lens: activeLens,
        needle,
        isFailed: failedRun,
        isUnread: isSessionUnread,
        matches: (session) => matchesQuery(session, needle, home),
    });
    const attentionSessions = candidates
        .filter((session) => !session.archived && needOf(session) !== null)
        .sort(
            (a, b) =>
                Number(Boolean(b.waiting)) - Number(Boolean(a.waiting)) ||
                (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
        );
    const count = candidates.filter(
        (session) => !session.archived && session.bot === undefined && !session.groupRoom,
    ).length;

    return { activeLens, candidates, attentionSessions, count };
}

function matchesQuery(session, needle, home) {
    return [
        session.title,
        session.cwd,
        shortPath(session.cwd, home),
        session.model,
        session.routine,
    ]
        .join(" ")
        .toLowerCase()
        .includes(needle);
}

function EditToggle({ editMode, onClick }) {
    const label = editMode ? "Done" : "Select sessions";

    return html`<button
        type="button"
        class="bot-order-toggle bulk-edit-toggle"
        data-part="sessions-edit-toggle"
        aria-label=${label}
        title=${label}
        aria-pressed=${editMode}
        onClick=${onClick}
    >
        ${editMode ? html`<${Icon} name="check" size=${13} /><span>Done</span>` : html`<${Icon} name="pencil" size=${14} />`}
    </button>`;
}

function shouldSyncOpenSession(pane, switched, openSession) {
    return (
        openSession !== undefined &&
        !openSession.archived &&
        pane !== "sessions" &&
        (pane !== "routines" || switched || openSession.routine !== undefined)
    );
}

function routineToolKey(tool) {
    if (tool?.kind === "routine") {
        return `routine:${tool.home}`;
    }

    if (tool?.kind === "hook") {
        return `hook:${tool.id}`;
    }

    return tool?.kind === "calendar" ? "calendar" : null;
}

function AllSessions({ compact = false }) {
    const { sessions, sessionsLoaded, server, pinned } = store.state;
    const canStart = canSteer() && !scoped();
    const [query, setQueryState] = useState(() => (compact ? "" : listKept.query));
    const savedGroup = prefs().group;
    const [tab, setTabState] = useState(() => tabOf(savedGroup));
    const lastGroup = useRef(savedGroup);

    useEffect(() => {
        if (savedGroup !== lastGroup.current) {
            lastGroup.current = savedGroup;
            setTabState((prev) => (prev === "archived" ? prev : tabOf(savedGroup)));
        }
    }, [savedGroup]);
    const [lens, setLens] = useState("all");
    const [shelfOpen, setShelfOpen] = useState(true);
    // Fork branches opened or closed by hand; the rest open while one of their forks is open, works, or needs you.
    const [forkChoices, setForkChoices] = useState(() => new Map());
    const [closed, setClosed] = useState(readClosed);
    // Priority: the row whose call is open in it, calls answered from here that the list has not heard of yet, the row
    // that just moved after an answer, the row to give the focus, and whether all of Needs you shows.
    const [asking, setAsking] = useState(null);
    const [answered, setAnswered] = useState(() => new Set());
    const [moved, setMoved] = useState(null);
    const [focusReview, setFocusReview] = useState(null);
    const [allNeeds, setAllNeeds] = useState(false);
    // The open session and the group it was in before it opened: it stays there while it is open, though opening it
    // reads it.
    const opened = useRef({ id: null, slot: null, asked: false });
    const slotsShown = useRef(new Map());
    // The order of the calls in Needs you, for the one that opens next.
    const askOrder = useRef([]);
    const [selected, setSelectedState] = useState(() => new Set());
    const [editMode, setEditMode] = useState(false);
    const [confirmingKey, setConfirmingKey] = useState(null);
    // Taps select rows instead of opening them: a selection started from a long press's sheet, on a touch screen.
    const [tapSelects, setTapSelects] = useState(false);
    // The row a finger holds down, before its actions open.
    const [pressing, setPressing] = useState(null);
    // The selection as drags and clicks see it between renders; the row a Shift+click extends from; the row a Ctrl/⌘ press
    // already selected, whose click then does nothing; the rows in view, in order.
    const picked = useRef(selected);
    const anchor = useRef(null);
    const held = useRef(null);
    const visible = useRef([]);
    const list = useRef(null);
    const tabs = useRef(null);
    const needle = query.trim().toLowerCase();
    const archived = tab === "archived";
    const [chosenPane, setPaneState] = useState(readPane);
    // Bots are the owner's alone: anyone else has only sessions, and no tabs to choose between.
    const guest =
        store.state.me !== undefined && store.state.me !== null && store.state.me.role !== "owner";
    const ownerRoutines = isUnscopedOwner(store.state.me);
    const pane = guest
        ? "sessions"
        : chosenPane === "routines" && !ownerRoutines
          ? "bots"
          : chosenPane;
    const conversationId = store.state.conversationId;

    const setPane = (next) => {
        try {
            localStorage.setItem(PANE_KEY, next);
        } catch {
            // Kept for this page only.
        }

        // What was chosen in the other list is not in sight: the bar would act on rows nobody sees.
        clearSelection();
        setPaneState(next);
    };

    // Opening a bot, routine, or session, from anywhere, shows its list; after a reload, once the list is there.
    // Sessions is the exception: a session opened while it is showing stays there, with the place and tree kept.
    const openSession = sessions.find((session) => session.id === conversationId);
    const seenConversation = useRef(conversationId);

    useEffect(() => {
        const switched = seenConversation.current !== conversationId;

        seenConversation.current = conversationId;

        if (shouldSyncOpenSession(pane, switched, openSession)) {
            if (openSession.routine !== undefined && ownerRoutines && pane !== "bots") {
                setPaneState("routines");

                return;
            }

            const { botRecentCount, botDelegations } = prefs();
            const linkedWorking = linkedAtWork(sessions);
            const isBotRoutineOrDelegation =
                openSession.routine !== undefined ||
                openSession.delegatedFrom !== undefined ||
                openSession.linkedFrom !== undefined;
            const listed = inBotList(openSession, sessions, botRecentCount, {
                includeDelegations: botDelegations === true,
                includeRoutines: true,
                activeId: pane === "bots" && isBotRoutineOrDelegation ? openSession.id : undefined,
                isWorking: (chat) => atWork(chat) || linkedWorking.has(chat.id),
                isFailed: (chat) => failedRun(chat, store.state),
                isUnread: (chat) => isSessionUnread(chat, store.state),
            });

            if (openSession.routine !== undefined && ownerRoutines && !listed) {
                setPaneState("routines");

                return;
            }

            setPaneState(listed ? "bots" : "sessions");
        }
    }, [conversationId, sessionsLoaded, openSession?.id, openSession?.routine]);

    // A routine's or a webhook's page shows its card in Routines.
    const { tool } = store.state;
    const routinePage = routineToolKey(tool);

    useEffect(() => {
        if (routinePage !== null && ownerRoutines) {
            setPaneState("routines");
        }
    }, [routinePage]);

    const setQuery = (next) => {
        if (!compact) {
            listKept.query = next;
        }

        setQueryState(next);
    };

    // Scrolled back to where it was, once its rows are there.
    useLayoutEffect(() => {
        if (!compact && sessionsLoaded && list.current) {
            list.current.scrollTop = listKept.scroll;
        }
    }, [sessionsLoaded]);

    const setSelected = (next) => {
        picked.current = next;
        setSelectedState(next);

        if (next.size === 0) {
            setTapSelects(false);
        }
    };

    // What Select in a held row's sheet does here; and what lets go of a press under way.
    const startSelect = useRef(null);
    const unpress = useRef(null);

    startSelect.current = (id) => {
        anchor.current = id;
        setSelected(new Set([...picked.current, id]));
        setTapSelects(true);
    };

    useEffect(
        () => () => {
            unpress.current?.();

            if (pressedIn === startSelect) {
                pressedIn = null;
            }
        },
        [],
    );

    const clearSelection = () => {
        anchor.current = null;
        setEditMode(false);
        setConfirmingKey(null);
        setSelected(new Set());
    };

    const toggleEditMode = () => {
        if (editMode) {
            clearSelection();
        } else {
            setEditMode(true);
            setConfirmingKey(null);
        }
    };

    const setTab = (next) => {
        setTabState(next);

        if (next !== "recent") {
            setLens("all");
        }

        clearSelection();

        if (next !== "archived") {
            setPrefs({
                group: groupOf(next),
            });
        }
    };

    const toggleForks = (parentId, open) =>
        setForkChoices((prev) => new Map(prev).set(parentId, !open));

    const botsById = new Map(
        sessions
            .filter((session) => session.bot !== undefined)
            .map((session) => [session.bot.id, session]),
    );
    const { activeLens, candidates, attentionSessions, count } = sessionDiscovery(sessions, {
        tab,
        lens,
        needle,
        home: server?.home,
    });
    const linkedWorking = linkedAtWork(sessions);
    const workingCount = sessions
        .filter((session) => !session.routineEmptyHome)
        .filter(
            (session) => !session.archived && (atWork(session) || linkedWorking.has(session.id)),
        ).length;
    const needCount = needsYouCount(sessions.filter((session) => !session.routineEmptyHome));
    const lensCounts = {
        attention: needCount,
        working: workingCount,
        delegations: sessions.filter((session) => !session.archived && isDelegation(session))
            .length,
        groups: sessions.filter((session) => session.groupRoom !== undefined).length,
    };

    // Priority: by what a session asks of you, so pins and links do not shape it; a search lists the matches.
    const priority = tab === "priority" && needle === "";
    // Forks nest under their parents (at any depth) in Recent, Folders and the Forks lens.
    const useForkGrouping =
        needle === "" && !archived && !priority && (activeLens === "all" || activeLens === "forks");
    // A fork's parent shows with it, even one listed elsewhere (a bot's or a routine's chat): no fork looks orphaned.
    const forkParents = new Set(
        useForkGrouping
            ? sessions
                  .filter((session) => !session.archived && session.forkedFrom !== undefined)
                  .map((session) => session.forkedFrom.id)
            : [],
    );
    // The same for linked, delegated and bot-started chats: a bot's main chat or a Group room shows above its own.
    const parentsById = new Map(sessions.map((session) => [session.id, session]));
    const treeParents = new Set(
        (useForkGrouping && activeLens === "all") || (priority && !archived)
            ? sessions
                  .filter((session) => {
                      const parent = parentsById.get(parentIdOf(session));

                      // Folders keep each chat in its own folder: a parent shows there only beside its own.
                      return (
                          !session.archived &&
                          parent !== undefined &&
                          (tab !== "folders" || parent.cwd === session.cwd)
                      );
                  })
                  .map(parentIdOf)
            : [],
    );
    const shown = candidates.filter((session) => {
        if (Boolean(session.archived) !== archived) {
            return false;
        }

        if (
            session.groupRoom !== undefined &&
            !GROUP_ROOM_LENSES.has(activeLens) &&
            !(priority && needOf(session) !== null) &&
            !treeParents.has(session.id)
        ) {
            return false;
        }

        if (activeLens === "groups") {
            return session.groupRoom !== undefined;
        }

        if (activeLens === "delegations") {
            return isDelegation(session);
        }

        if (activeLens === "attention") {
            return needOf(session) !== null;
        }

        if (activeLens === "working") {
            return atWork(session) || linkedWorking.has(session.id);
        }

        if (activeLens === "forks") {
            return session.forkedFrom !== undefined || forkParents.has(session.id);
        }

        if (activeLens === "routines") {
            return ownerRoutines && session.routine !== undefined;
        }

        return (
            session.bot === undefined ||
            archived ||
            (priority && needOf(session) !== null) ||
            forkParents.has(session.id) ||
            treeParents.has(session.id)
        );
    });
    const showAttentionShelf =
        sessionsLoaded &&
        tab === "recent" &&
        activeLens === "all" &&
        needle === "" &&
        attentionSessions.length > 0;
    const shelfShownIds =
        showAttentionShelf && shelfOpen
            ? new Set(attentionSessions.map((session) => session.id))
            : null;
    const bucketShown = shelfShownIds
        ? shown.filter((session) => !shelfShownIds.has(session.id))
        : shown;
    // Parents with linked or delegated children keep their `.session-fold` column instead of a fork pill.
    const treeParentIds = useForkGrouping
        ? new Set(bucketShown.map(parentIdOf).filter((id) => id !== undefined))
        : null;
    const forkTree = useForkGrouping
        ? groupDirectForks(bucketShown, {
              pinnedIds: pinned,
              excludedParentIds: treeParentIds,
              nested: true,
              currentId: conversationId ?? undefined,
              isActive: (session) => isActiveSession(session) || linkedWorking.has(session.id),
          })
        : { roots: bucketShown, childrenByParent: new Map(), nestedIds: new Set() };
    const forksOf = (session) => forkTree.childrenByParent.get(session.id) ?? [];
    const markOf = (session) => sessionMark(session, sessions);
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    const forest = sessionForest(forkTree.roots, { pinned, folders: tab === "folders" });
    // Linked sessions folded away (`store.js`), but never above the open session, which always shows.
    const folded = foldsNow();
    const above = holdsOpen();
    let groups;

    if (priority) {
        // Opened just now: the group it was in as last drawn.
        if (opened.current.id !== conversationId) {
            opened.current = {
                id: conversationId,
                slot: slotsShown.current.get(conversationId) ?? null,
                asked: false,
            };
        }

        // A call that waits there, then or since: once it is answered, the row goes where it goes now.
        if (shown.some((session) => session.id === conversationId && session.waiting)) {
            opened.current.asked = true;
        }

        const laid = priorityGroups(
            shown,
            {
                state: store.state,
                answered,
                pinned,
                folded,
                parentsOnly: new Set(
                    [...treeParents].filter((id) => {
                        const parent = sessionsById.get(id);

                        return (
                            parent?.bot !== undefined ||
                            parent?.routine !== undefined ||
                            parent?.groupRoom !== undefined
                        );
                    }),
                ),
            },
            opened.current,
        );

        groups = laid.groups;
        slotsShown.current = laid.slots;
        askOrder.current = groups
            .filter((group) => group.slot === "needs")
            .flatMap((group) => group.rows.map((row) => row.session))
            .filter((session) => session.waiting && session.approval)
            .map((session) => session.id);
    } else if (activeLens === "groups") {
        groups = groupRoomSections(forest.roots, forest, botsById);
    } else {
        groups = groupsOf(forest.roots, { tab, needle, home: server?.home, pinned }).map(
            (group) => {
                const rows = group.rows.flatMap((root) => forest.rows.get(root.id));

                return {
                    ...group,
                    total: rows.length,
                    rows: needle === "" ? unfolded(rows, folded) : rows,
                    // What each folded row hides, for the marks it stands in for.
                    hidden: needle === "" ? rows : [],
                };
            },
        );
    }

    // Folded groups: a group's key is in `closed`; Quiet starts folded, and `!key` there says it was opened.
    const isClosed = (key) =>
        key !== "flat" && (closed.has(key) || (FOLDED_AT_FIRST.has(key) && !closed.has(`!${key}`)));

    // Unread, urgent, active, or hot-fork rows peek out of folded day/folder groups in Global Sessions (`5.3`),
    // leaving Priority's dedicated Quiet fold untouched.
    const peekGroupRows = (rows) =>
        priority
            ? []
            : rows.filter(
                  ({ session }) =>
                      session.id === conversationId ||
                      isSessionHot(session, sessions, store.state) ||
                      forkBranch(forkTree.childrenByParent, session.id, markOf, conversationId)
                          .opens,
              );

    visible.current = groups.flatMap((group) => {
        const rows = visibleRows(group, asking, allNeeds);
        const shownRows = isClosed(group.key) ? peekGroupRows(rows) : rows;

        return shownRows.map(({ session }) => session.id);
    });
    const isRowSelectable = (session) =>
        Boolean(session) &&
        session.groupRoom === undefined &&
        (!editMode || canBulkSelectSession(session, { archived }));
    // A row a fold hides is not chosen: an action runs only on rows the person can see were picked.
    const listed = new Set(groups.flatMap((group) => group.rows.map(({ session }) => session.id)));
    const selectableIds = visible.current.filter((id) =>
        canBulkSelectSession(sessionsById.get(id), { archived }),
    );
    const chosenSessions =
        selected.size > 0
            ? shown.filter(
                  (session) =>
                      selected.has(session.id) &&
                      listed.has(session.id) &&
                      isRowSelectable(session),
              )
            : [];
    const chosen = chosenSessions.map((session) => session.id);
    const archiveAnalysis =
        chosenSessions.length > 0
            ? analyzeBulkArchive(chosenSessions, {
                  archived,
                  isPinnedFn: (session) => isPinned(session.id),
              })
            : { ids: [], activeCount: 0, pinnedCount: 0, needsConfirm: false };
    const allSelected =
        selectableIds.length > 0 &&
        selected.size >= selectableIds.length &&
        selectableIds.every((id) => selected.has(id));
    // Taps select while the bar shows: not for rows selected and then hidden (archived, searched away, or folded).
    const tapping = editMode || (tapSelects && chosen.length > 0);
    const numbers = new Map(workspaceOrder().map((session, index) => [session.id, index]));
    const chosenKey = `${archived ? "1" : "0"}:${chosen.join(",")}`;

    /** The rows from `from` to `to` as they show, or just `to` when either is out of view. */
    const span = (from, to) => {
        const ids = visible.current;
        const a = ids.indexOf(from);
        const b = ids.indexOf(to);
        const slice = a === -1 || b === -1 ? [to] : ids.slice(Math.min(a, b), Math.max(a, b) + 1);

        return slice.filter((id) => isRowSelectable(sessionsById.get(id)));
    };

    /**
     * A plain click opens the session (or toggles its checkbox in Edit mode). Shift+click selects from the last
     * row picked (or the open one) to this row; Ctrl/⌘+Enter on a focused row selects it or lets it go.
     */
    const pick = (event, id) => {
        // The press already selected, even if Ctrl/⌘ was let go before the button.
        if (held.current === id && event.detail > 0) {
            held.current = null;

            return;
        }

        const targetSession = sessionsById.get(id);

        if (event.shiftKey) {
            if (!isRowSelectable(targetSession)) {
                return;
            }

            // From the last row picked, or else the open session, if it shows; or else from this row on.
            if (!visible.current.includes(anchor.current)) {
                const open = store.state.conversationId;

                anchor.current = visible.current.includes(open) ? open : id;
            }

            setSelected(new Set([...picked.current, ...span(anchor.current, id)]));

            return;
        }

        if (event.ctrlKey || event.metaKey || tapping) {
            if (!isRowSelectable(targetSession)) {
                return;
            }

            const next = new Set(picked.current);

            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }

            anchor.current = id;
            setSelected(next);

            return;
        }

        clearSelection();
        navigate(id);
    };

    /**
     * A finger (or a pen) held on a row opens its actions in a sheet, as hovering shows them to a mouse: touch screens
     * have no hover. The row shows the press while it is held; moving (a scroll, a drag) lets it go. The click the lift
     * may then make, on the row or on the scrim that rose under it, does nothing. While the finger is held nothing on
     * the page can be selected: the sheet rises under the finger, and Android's own long press would otherwise select
     * the word there and raise its Copy bar over the sheet.
     */
    const press = (event, id) => {
        const session = sessions.find((each) => each.id === id);

        // Nothing to offer: an archived session, for someone who cannot bring it back.
        if (!event.isPrimary || !session || (session.archived && !canSteer())) {
            return;
        }

        const { pointerId, clientX: x, clientY: y } = event;
        let fired = false;
        let after = 0;
        const root = document.documentElement;
        const shows = setTimeout(() => setPressing(id), PRESS_SHOWS_MS);

        const open = setTimeout(() => {
            // Gone meanwhile (someone deleted it): nothing to open.
            if (!store.state.sessions.some((each) => each.id === id)) {
                return stop();
            }

            fired = true;
            setPressing(null);
            pressedIn = startSelect;
            // Over the drawer, which stays: Select goes on there.
            store.set({ sheet: { type: "session", id } });
        }, PRESS_MS);

        const move = (each) => {
            if (
                each.pointerId === pointerId &&
                !fired &&
                Math.hypot(each.clientX - x, each.clientY - y) >= PRESS_SLOP
            ) {
                stop();
            }
        };

        const lift = (each) => {
            if (each.pointerId !== pointerId) {
                return;
            }

            if (!fired) {
                return stop();
            }

            // The lift's click comes at once, if at all; the next press is someone else's tap.
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            addEventListener("pointerdown", stop, true);
            after = setTimeout(stop, 400);
        };

        // A finger's mouse events only: its mousedown can close the scrim before the click, and Enter on a sheet's
        // item is a click too. Keep the guard through mousedown so the click cannot act on an item under the lift.
        const eat = (each) => {
            if (fired && each.detail > 0) {
                each.preventDefault();
                each.stopPropagation();

                if (each.type === "click") {
                    stop();
                }
            }
        };

        // Android's own long press: no menu, and no text selection. The row's own text cannot be selected already,
        // but the sheet this press opens, rising under the finger, could be: Android would select the word under it
        // and raise its Copy bar over the sheet. So, while the finger is held, the page selects nothing.
        const quiet = (each) => each.preventDefault();
        const hold = (each) => each.preventDefault();

        const stop = () => {
            unpress.current = null;
            clearTimeout(shows);
            clearTimeout(open);
            clearTimeout(after);
            setPressing((now) => (now === id ? null : now));
            root.classList.remove("holding");
            removeEventListener("pointermove", move, true);
            removeEventListener("pointerup", lift, true);
            removeEventListener("pointercancel", lift, true);
            removeEventListener("pointerdown", stop, true);
            removeEventListener("mousedown", eat, true);
            removeEventListener("click", eat, true);
            removeEventListener("contextmenu", quiet, true);
            removeEventListener("selectstart", hold, true);
        };

        unpress.current?.();
        unpress.current = stop;
        root.classList.add("holding");
        addEventListener("pointermove", move, true);
        addEventListener("pointerup", lift, true);
        addEventListener("pointercancel", lift, true);
        addEventListener("mousedown", eat, true);
        addEventListener("click", eat, true);
        addEventListener("contextmenu", quiet, true);
        addEventListener("selectstart", hold, true);
    };

    /**
     * Ctrl/⌘+press on a row selects it (or, if it was selected, unselects it); dragging on does the same to every row
     * between it and the pointer. Once the pointer moves, the list scrolls along near its top or bottom edge. A finger
     * held on a row opens its actions instead.
     */
    const select = (event, id) => {
        held.current = null;

        if (event.button !== 0) {
            return;
        }

        if (event.pointerType !== "mouse") {
            if (!editMode) {
                press(event, id);
            }

            return;
        }

        if (event.shiftKey) {
            // No text selection: the click extends the session selection instead.
            event.preventDefault();

            return;
        }

        if (!event.ctrlKey && !event.metaKey) {
            return;
        }

        event.preventDefault();
        held.current = id;
        const box = list.current;
        const root = document.documentElement;
        const before = picked.current;
        const adding = !before.has(id);

        anchor.current = id;
        let reached = null;

        const reach = (to) => {
            if (to === reached) {
                return;
            }

            reached = to;
            const next = new Set(before);

            for (const each of span(id, to)) {
                if (adding) {
                    next.add(each);
                } else {
                    next.delete(each);
                }
            }

            setSelected(next);
        };

        reach(id);
        const start = event.clientY;
        let y = start;

        // The row at the pointer's height, held inside the list so a drag past its sides or ends still counts.
        const under = () => {
            const rect = box.getBoundingClientRect();
            const row = document
                .elementFromPoint(
                    rect.left + box.clientWidth / 2,
                    Math.min(rect.bottom - 2, Math.max(rect.top + 2, y)),
                )
                ?.closest?.(".session-row[data-id]");

            if (!row || !box.contains(row)) {
                return;
            }

            const found = visible.current.find((each) => String(each) === row.dataset.id);

            if (found !== undefined) {
                reach(found);
            }
        };

        // No frame until the pointer moves: a press near an edge is not a drag.
        let frame = 0;

        const scroll = () => {
            const rect = box.getBoundingClientRect();
            const edge = 36;
            const past =
                y < rect.top + edge
                    ? y - rect.top - edge
                    : y > rect.bottom - edge
                      ? y - rect.bottom + edge
                      : 0;

            if (past !== 0) {
                box.scrollTop += Math.max(-24, Math.min(24, past / 2));
                under();
            }

            frame = requestAnimationFrame(scroll);
        };

        const move = (each) => {
            // The button came up where this page did not hear it, say in another window.
            if ((each.buttons & 1) === 0) {
                return stop();
            }

            y = each.clientY;

            if (frame === 0 && Math.abs(y - start) > 4) {
                frame = requestAnimationFrame(scroll);
            }

            under();
        };

        const stop = () => {
            cancelAnimationFrame(frame);
            root.classList.remove("selecting");
            removeEventListener("pointermove", move);
            removeEventListener("pointerup", stop);
            removeEventListener("pointercancel", stop);
            removeEventListener("blur", stop);
        };

        root.classList.add("selecting");
        getSelection()?.removeAllRanges();
        addEventListener("pointermove", move);
        addEventListener("pointerup", stop);
        addEventListener("pointercancel", stop);
        addEventListener("blur", stop);
    };

    const confirmArchiveChosen = () => {
        const targets = archiveAnalysis.ids;

        if (targets.length === 0) {
            return;
        }

        clearSelection();
        setArchived(targets, !archived);
    };

    const archiveChosen = () => {
        if (archiveAnalysis.ids.length === 0) {
            return;
        }

        if (archiveAnalysis.needsConfirm) {
            setConfirmingKey(chosenKey);

            return;
        }

        confirmArchiveChosen();
    };

    const toggleSelectAll = () => {
        setConfirmingKey(null);
        setSelected(allSelected ? new Set() : new Set(selectableIds));
    };

    const allPinned = chosen.length > 0 && chosen.every((id) => pinned.includes(id));

    const pinChosen = () => {
        const ids = new Set(chosen);
        const next = allPinned
            ? pinned.filter((id) => !ids.has(id))
            : [...new Set([...pinned, ...chosen])];

        editSidebar({ pinned: next });
        clearSelection();
    };

    // Esc lets go of the selection or Edit mode, unless something else takes it: a sheet, the launcher, a text field, or a menu.
    const selecting = editMode || selected.size > 0;

    // On a touch screen, so does back.
    useBack(tapping, clearSelection);

    useEffect(() => {
        if (!selecting) {
            return;
        }

        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.defaultPrevented ||
                store.state.sheet ||
                store.state.launcher
            ) {
                return;
            }

            // Taken: this Esc lets go of the selection, and closes nothing else.
            event.preventDefault();
            clearSelection();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [selecting]);

    const toggleGroup = (key) => {
        const next = new Set(closed);

        if (isClosed(key)) {
            next.delete(key);
            next.add(`!${key}`);
        } else {
            next.add(key);
            next.delete(`!${key}`);
        }

        localStorage.setItem(CLOSED_KEY, JSON.stringify([...next]));
        setClosed(next);
    };

    // Priority. A row's Review opens its call (one at a time).
    const review = (id) => setAsking((now) => (now === id ? null : id));

    // Allow or deny a call from its row. The next call opens by itself with the focus on its Review (the same
    // session's, when more wait there); the answered row glows in the group it goes to. An answer cannot be undone.
    const answer = async (id, askId, allow) => {
        const ask = store.state.sessions.find((each) => each.id === id)?.approval;

        // The row answers the call it showed, never another: one answered elsewhere meanwhile is not answered for it.
        if (ask?.id !== askId) {
            notify(
                "info",
                "That call was answered elsewhere. Look at the next one before you answer it.",
            );

            return;
        }

        if (answered.has(ask.id)) {
            return;
        }

        const next = ask.count > 1 ? id : (askOrder.current.find((each) => each !== id) ?? null);

        const settle = (change) =>
            setAnswered((now) => {
                const copy = new Set(now);

                change(copy);

                return copy;
            });

        settle((copy) => copy.add(ask.id));

        if ((await attempt(() => actions.approve(ask.id, allow))) === undefined) {
            settle((copy) => copy.delete(ask.id));

            return;
        }

        notify("info", `${allow ? "Allowed" : "Denied"}: ${truncate(ask.subject, 60)}`);
        setMoved(id);
        setTimeout(() => setMoved((now) => (now === id ? null : now)), 2500);
        setAsking(next);
        setFocusReview(next ?? "list");
    };

    // The focus follows an answer: onto the next Review, or the list when none is left.
    useEffect(() => {
        if (focusReview === null) {
            return undefined;
        }

        const box = list.current;
        const target =
            focusReview === "list"
                ? box?.querySelector("button.session")
                : box?.querySelector(`[data-review="${focusReview}"]`);

        if (target) {
            target.focus();
            setFocusReview(null);

            return undefined;
        }

        // Not drawn yet (the list has not heard of the answer): each new list looks again, and after a while the list
        // takes the focus (its first row, or the list itself when no row shows), so it never stays on a button that
        // went away.
        const timer = setTimeout(() => {
            (box?.querySelector("button.session") ?? box)?.focus();
            setFocusReview(null);
        }, FOCUS_WAIT_MS);

        return () => clearTimeout(timer);
    }, [focusReview, sessions]);

    // Answers the list has heard of are forgotten, and so is a call open in a row that no longer asks.
    useEffect(() => {
        const pending = new Set(sessions.map((session) => session.approval?.id).filter(Boolean));

        setAnswered((now) =>
            [...now].every((id) => pending.has(id))
                ? now
                : new Set([...now].filter((id) => pending.has(id))),
        );

        if (
            asking !== null &&
            !sessions.some((session) => session.id === asking && session.approval)
        ) {
            setAsking(null);
        }
    }, [sessions]);

    const dismissOne = (id) => {
        const session = sessions.find((each) => each.id === id);

        if (session) {
            dismissFailures([session]);
        }
    };

    const readOne = (id) => {
        const session = sessions.find((each) => each.id === id);

        if (session) {
            markRead([session], { say: false });
        }
    };

    // A call this person may not allow shows no Allow (`mayAllow`, as the server's `cannotAllow`).
    const ownCall = (session) => session.approval !== undefined && !mayAllow(session.approval);

    // How many sessions need you: Priority's tab says. The tab's width changes with that count, and the marker under
    // the chosen tab is measured again as each draw lays it out.
    const tabBar = useSlide(tabs, "button.on", "x");
    let index = 0;
    const tabsHead = guest
        ? null
        : html`<${PaneTabs} pane=${pane} onPane=${setPane} showRoutines=${ownerRoutines} />`;

    return html`<div
        class=${`sessions ${compact ? "compact" : ""} pane-${pane}`}
        data-part="session-list"
    >
        <div class="sidebar-head" data-part="sidebar-head">
            ${tabsHead}
        </div>
        ${
            pane === "bots" &&
            html`<${BotList}
                compact=${compact}
                canStart=${canStart}
                onArchiveSession=${(chatId) => void setArchived([chatId], true)}
            />`
        }
        ${pane === "routines" && ownerRoutines && html`<${RoutinesPane} />`}
        ${
            pane === "sessions" &&
            html`<${SectionHead}
            name="Sessions"
            count=${sessionsLoaded ? count : ""}
            part="session-list-title"
            add="New session (Alt+N)"
            onAdd=${canStart && (() => openSheet({ type: "cwd", mode: "new" }))}
            action=${
                canSteer() &&
                (editMode || selectableIds.length > 0) &&
                html`<${EditToggle} editMode=${editMode} onClick=${toggleEditMode} />`
            }
        />
        <label class=${`search ${query ? "filled" : ""}`} data-part="session-search">
            <${Icon} name="search" size=${14} />
            <input
                placeholder="Search sessions"
                aria-label="Search sessions"
                value=${query}
                onInput=${(event) => setQuery(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key !== "Escape" || query === "") {
                        return;
                    }

                    // Taken: this Esc clears the search, not the selection.
                    event.preventDefault();
                    setQuery("");
                }}
            />
            ${
                query
                    ? html`<button
                        class="search-clear"
                        aria-label="Clear"
                        onClick=${() => setQuery("")}
                    >
                        <${Icon} name="close" size=${13} />
                    </button>`
                    : html`<span
                            class="search-keys"
                            title="Launcher"
                            aria-hidden="true"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            ${APPLE ? "⌘K" : "Ctrl K"}
                        </span>
                        <button
                            class="search-launcher"
                            title="Launcher"
                            aria-label="Open the launcher"
                            onClick=${(event) => {
                                event.preventDefault();
                                store.set({ launcher: true, drawer: false });
                            }}
                        >
                            <${Icon} name="command" size=${14} />
                        </button>`
            }
        </label>
        <div class="session-tabs" data-part="session-tabs" role="tablist" ref=${tabs}>
            ${TABS.map(
                ([key, label]) => html`<button
                    key=${key}
                    role="tab"
                    data-part="session-tab"
                    data-tab=${key}
                    aria-selected=${tab === key}
                    aria-label=${
                        key === "archived"
                            ? "Archived"
                            : key === "priority" && needCount > 0
                              ? `Priority, ${needCount} ${needCount === 1 ? "needs" : "need"} you`
                              : undefined
                    }
                    title=${key === "archived" ? "Archived" : undefined}
                    class=${tab === key ? "on" : ""}
                    onClick=${() => setTab(key)}
                >
                    ${key === "archived" ? html`<${Icon} name="archive" size=${14} />` : label}
                    ${
                        key === "priority" &&
                        needCount > 0 &&
                        html`<span
                            class="tab-count"
                            data-part="session-tab-count"
                            aria-hidden="true"
                        >
                            ${needCount}
                        </span>`
                    }
                </button>`,
            )}
            <${Slide} box=${tabBar} axis="x" />
        </div>
        ${
            tab === "recent" &&
            needle === "" &&
            html`<div class="session-lenses" data-part="session-lenses" role="group" aria-label="Filter sessions">
                ${LENS_CHIPS.filter(([key]) => !OWNER_LENSES.has(key) || ownerRoutines).map(
                    ([key, label]) => {
                        const chipCount = lensCounts[key] ?? 0;

                        return html`<button
                        key=${key}
                        type="button"
                        class=${`session-lens ${activeLens === key ? "on" : ""} ${key === "attention" && chipCount > 0 ? "is-attn" : ""}`}
                        data-lens=${key}
                        aria-pressed=${activeLens === key ? "true" : "false"}
                        onClick=${() => setLens(key)}
                    >
                        <span>${label}</span>
                        ${chipCount > 0 && html`<span class="session-lens-count">${chipCount}</span>`}
                    </button>`;
                    },
                )}
            </div>`
        }
        <div
            class="session-items"
            ref=${list}
            tabindex="-1"
            onScroll=${(event) => !compact && (listKept.scroll = event.currentTarget.scrollTop)}
        >
            ${
                sessionsLoaded &&
                tab === "recent" &&
                activeLens === "all" &&
                needle === "" &&
                attentionSessions.length > 0 &&
                html`<${AttentionShelf}
                    items=${attentionSessions}
                    open=${shelfOpen}
                    onToggle=${() => setShelfOpen((was) => !was)}
                    botsById=${botsById}
                    conversationId=${conversationId}
                    steers=${canSteer()}
                    sessions=${sessions}
                />`
            }
            ${!sessionsLoaded && html`<${LoadingSessions} />`}
            ${
                sessionsLoaded &&
                shown.length === 0 &&
                html`<div class="sessions-empty">
                    ${
                        archived
                            ? "No archived sessions."
                            : needle
                              ? "No matches."
                              : activeLens === "attention"
                                ? "Nothing needs attention."
                                : activeLens === "working"
                                  ? "No sessions currently working."
                                  : activeLens === "forks"
                                    ? "No forked sessions yet."
                                    : activeLens === "routines"
                                      ? "No routines yet."
                                      : activeLens === "delegations"
                                        ? "No delegations yet."
                                        : activeLens === "groups"
                                          ? "No Group rooms yet."
                                          : "No sessions yet. Start one with New."
                    }
                </div>`
            }
            ${
                sessionsLoaded &&
                priority &&
                shown.length > 0 &&
                !groups.some((group) => group.slot === "needs") &&
                html`<div class="priority-clear" data-part="session-clear">
                    <${Icon} name="check" size=${13} />
                    <span>Nothing needs you</span>
                </div>`
            }
            ${groups.map((group) => {
                const folding = isClosed(group.key);
                // Needs you does not fold, and its head is no button: what waits there must show. A search's flat list
                // keeps its head a button, as before, that folds nothing.
                const still = group.slot === "needs";
                const foldable = group.key !== "flat" && !still;
                const toggle = still ? undefined : () => foldable && toggleGroup(group.key);
                const rows = visibleRows(group, asking, allNeeds);
                const peekRows = folding ? peekGroupRows(rows) : [];
                const hasPeek = folding && peekRows.length > 0;
                const renderedRows = hasPeek ? peekRows : rows;
                // Priority's head buttons: dismiss what failed, mark what finished read. Only the failures this person
                // can deal with: a viewer cannot dismiss a failed subagent.
                const failedRows = still
                    ? group.rows.filter((row) => dismissable(row.session))
                    : [];
                const action =
                    still && failedRows.length > 1
                        ? {
                              label: `Dismiss ${failedRows.length} failed`,
                              run: () => dismissFailures(failedRows.map((row) => row.session)),
                          }
                        : group.slot === "ready"
                          ? {
                                label: "Mark all read",
                                run: () => markRead(group.rows.map((row) => row.session)),
                            }
                          : undefined;
                // A folded group hides its rows' marks: say when one waits for you or its run failed (if not already peeking).
                const trouble =
                    folding && !hasPeek
                        ? group.hidden
                              .map((row) => sessionMark(row.session).shape)
                              .find((shape) => shape === "waiting" || shape === "failed")
                        : undefined;
                const foldMarks =
                    !folding && needle === "" && folded.size > 0
                        ? hiddenFoldMarks(group)
                        : undefined;

                const head =
                    group.key !== "flat" || needle
                        ? html`<${still ? "div" : "button"}
                              class=${`group-head ${still ? "attn" : ""}`}
                              data-part="session-group-head"
                              onClick=${toggle}
                              aria-expanded=${still ? undefined : !folding}
                          >
                              <span class="group-name" data-part="session-group-name">
                                  ${
                                      typeof group.label === "string"
                                          ? html`<b>${group.label}</b>`
                                          : group.label
                                  }
                              </span>
                              ${
                                  trouble &&
                                  html`<span
                                      class=${`group-trouble ${trouble}`}
                                      role="img"
                                      aria-label=${trouble === "waiting" ? "A session needs you" : "A session failed"}
                                      title=${trouble === "waiting" ? "A session here needs you" : "A session here failed"}
                                  ></span>`
                              }
                              <span class="group-count" data-part="session-group-count">
                                  ${group.total}
                              </span>
                              ${foldable && html`<${Icon} name="down" size=${11} />`}
                          <//>`
                        : null;

                return html`<section
                    class=${`session-group ${folding ? "closed" : ""} ${hasPeek ? "has-peek" : ""}`}
                    data-part="session-group"
                    data-group=${group.slot}
                    key=${`${tab}:${group.key}`}
                >
                    ${
                        action
                            ? html`<div class="group-bar" data-part="session-group-bar">
                                  ${head}
                                  <button
                                      class="group-action"
                                      data-part="session-group-action"
                                      onClick=${action.run}
                                  >
                                      ${action.label}
                                  </button>
                              </div>`
                            : head
                    }
                    <div class="group-body" inert=${folding && !hasPeek}>
                        <div>
                            ${renderedRows.map(({ session, branches, descendants }) => {
                                // Linked sessions fold under the one that started them; a search shows them all,
                                // with nothing to fold.
                                const kids = needle === "" ? descendants : 0;
                                const isFolded = kids > 0 && folded.has(session.id);
                                const branch =
                                    kids === 0
                                        ? forkBranch(
                                              forkTree.childrenByParent,
                                              session.id,
                                              markOf,
                                              conversationId,
                                          )
                                        : NO_FORKS;
                                const forkCount = branch.forks.length;
                                const forksOpen =
                                    forkCount > 0 && (forkChoices.get(session.id) ?? branch.opens);
                                const ownerBot = displayBotOf(session, botsById);

                                return html`<${SessionRow}
                                        key=${session.id}
                                        session=${session}
                                        ownerBot=${ownerBot}
                                        branches=${branches}
                                        kids=${kids}
                                        folded=${isFolded}
                                        foldHeld=${above.has(session.id)}
                                        foldMarks=${isFolded ? foldMarks : undefined}
                                        forkCount=${forkCount}
                                        forksOpen=${forksOpen}
                                        forkTrouble=${forksOpen ? null : branch.state}
                                        onToggleForks=${
                                            forkCount > 0
                                                ? () => toggleForks(session.id, forksOpen)
                                                : undefined
                                        }
                                        index=${index++}
                                        number=${numbers.get(session.id)}
                                        needle=${needle}
                                        selected=${selected.has(session.id)}
                                        editMode=${editMode}
                                        selectable=${canBulkSelectSession(session, { archived })}
                                        pressing=${pressing === session.id}
                                        folders=${tab === "folders" && needle === ""}
                                        onPick=${pick}
                                        onSelect=${select}
                                        slot=${group.slot}
                                        need=${still ? needOf(session) : null}
                                        expanded=${asking === session.id && still}
                                        answering=${
                                            session.approval !== undefined &&
                                            answered.has(session.approval.id)
                                        }
                                        glow=${moved === session.id && !still}
                                        ownCall=${ownCall(session)}
                                        onReview=${review}
                                        onAnswer=${answer}
                                        onDismiss=${dismissOne}
                                        onRead=${readOne}
                                        detail=${
                                            activeLens === "delegations" &&
                                            delegationRoute(session, sessionsById, botsById)
                                        }
                                    />${
                                        forksOpen &&
                                        html`<${ForkTwigs}
                                            key=${`forks-${session.id}`}
                                            forks=${forksOf(session)}
                                            childrenOf=${forksOf}
                                            currentId=${conversationId}
                                            markOf=${markOf}
                                            steers=${canSteer()}
                                            onOpen=${(id, event) =>
                                                event ? pick(event, id) : navigate(id)}
                                            onPointerDown=${select}
                                            actionsOf=${(child) => [
                                                archiveAction(child),
                                                pinAction(child, {
                                                    mode: "global",
                                                    className: "session-pin",
                                                }),
                                                unreadAction(child, {
                                                    className: "session-unread",
                                                }),
                                                renameAction(child),
                                            ]}
                                        />`
                                    }`;
                            })}
                            ${
                                rows.length < group.rows.length &&
                                html`<button
                                    class="more-needs"
                                    data-part="session-more"
                                    onClick=${() => setAllNeeds(true)}
                                >
                                    Show ${group.rows.length - rows.length} more
                                </button>`
                            }
                        </div>
                    </div>
                </section>`;
            })}
        </div>
        `
        }
        ${
            (editMode || chosen.length > 0) &&
            html`<${BulkSelectBar}
                selectedCount=${chosen.length}
                totalSelectable=${selectableIds.length}
                allSelected=${allSelected}
                archived=${archived}
                canArchive=${canSteer() && (editMode || archiveAnalysis.ids.length > 0)}
                confirmMessage=${
                    confirmingKey !== null &&
                    confirmingKey === chosenKey &&
                    archiveAnalysis.needsConfirm
                        ? bulkArchiveConfirmText(archiveAnalysis)
                        : null
                }
                onToggleSelectAll=${toggleSelectAll}
                onArchive=${archiveChosen}
                onConfirmArchive=${confirmArchiveChosen}
                onCancelConfirm=${() => setConfirmingKey(null)}
                onDone=${clearSelection}
                extraActions=${
                    !archived &&
                    chosen.length > 0 &&
                    html`<button type="button" class="button small" onClick=${pinChosen}>
                        ${allPinned ? "Unpin" : "Pin"}
                    </button>`
                }
            />`
        }
    </div>`;
}

/** Not drawn again as an answer streams: it reads no conversation's view, and on a phone it stays drawn off-screen. */
export const SessionList = apartFromViews(AllSessions);

/** The rail and the session list, sliding in from the left on narrow screens. */
export function Drawer() {
    return html`<${RailDrawer} SessionList=${SessionList} />`;
}

export { archiveLabel, setArchived, toggleChatArchive };
