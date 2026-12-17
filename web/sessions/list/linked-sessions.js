// The docked lineage bar, under the top bar of a 1:1 chat (`LinkedSessions`) and under a Group's head
// (`GroupLineageBar`): one quiet line for everything this conversation is part of (forks, links, hand-offs to other
// bots, its subagents, a Group's work), and a floating tree over the conversation that never moves its scroll. Live
// state, nesting and Stop live here; the transcript keeps only quiet receipts where work was asked.
import { useEffect, useRef, useState } from "preact/hooks";
import { nowDoing } from "../../bots/agent-now.js";
import { agyViewer, openAgyRun } from "../../extensions/agy-links.js";
import { Face, faceOf } from "../../faces/face.js";
import { useOnScreen } from "../../shell/peeks.js";
import {
    awayMarks,
    barState,
    elapsed,
    Held,
    hide,
    openSubagent,
    ordered,
    putAway,
    shownAgent,
    SubagentModel,
    unresolved,
} from "../../subagents/subagents.js";
import { useConversation } from "../stream/conversation-view.js";
import { api, attempt, canSteer, navigate, notify, openTool, store } from "../stream/store.js";
import { fromServer } from "./seen.js";
import { sessionMark } from "./session-state.js";
import {
    compareTreeSiblings,
    sessionKind,
    sessionNamingPresentation,
    sessionVisualState,
    stripLeadingTitleMarker,
    sheenDelayStyle,
    workingSheenClass,
} from "./session-kind.js";
import {
    CostTag,
    LineageCompletedRow,
    LineageGuides,
    LineageNodeContext,
    LineageNodeDrawer,
    LineageReplyBar,
    LineageResultBadge,
    LineageResultStripBadge,
    LineageReviewToast,
    LineageRowActions,
    SessionNamingCues,
    StatusBadge,
} from "./session-row-parts.js";
import {
    delegatedActionsOf,
    delegatedContextOf,
    delegatedCostOf,
    delegatedDetailsOf,
    delegatedKindOf,
} from "./session-tree.js";
import { html, Icon, timeAgo } from "../../shell/ui.js";

/** A chat to open. The Group root, Host runs and unavailable (pruned) targets have no `id`: none is a chat. */
const opensChat = (node) => typeof node.id === "number" && Number.isFinite(node.id);

const plural = (count, word, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;

function nodeIconName(node) {
    if (node.routine !== undefined) {
        return sessionKind(node).icon;
    }

    return (
        {
            group: "users",
            fork: "fork",
            delegation: "bot",
            linked: "bot",
            subagent: "sparkle",
            host: "terminal",
        }[node.edge] ?? "chat"
    );
}

function edgeTag(node) {
    if (node.edge === "delegation") {
        const who = node.botName ? `Bot · ${node.botName}` : "Bot";
        const raw = node.status ?? node.outcome;
        let status = raw;

        if (raw === "Needs review") {
            status = node.reviewPending ? undefined : "Result in chat";
        }

        return status ? `${who} · ${status}` : who;
    }

    const kind = delegatedKindOf(node);

    if (kind) {
        const detail = kind.target ?? (kind.key === "session" ? kind.role : undefined);

        return detail ? `${kind.label} · ${detail}` : kind.label;
    }

    return (
        {
            root: "Root",
            group: "Group",
            fork: "Fork",
            host: "Host",
        }[node.edge] ?? "Session"
    );
}

/** A subagent node's row, with what this tab knows now over what the tree said (`view.subagents` is live). */
const agentOf = (node, live) => ({
    name: node.title ?? "subagent",
    ...node.subagent,
    ...live,
    conversationId: node.id,
});

/** Where a subagent's node is in the tree: the dots' and badges' words. */
function agentState(agent) {
    const status = barState(agent);

    if (status === "waiting" || status === "working") {
        return status;
    }

    return unresolved(agent) ? "failed" : "idle";
}

/** Pending result-in-chat metadata carried from server receipt or lineage node. */
function reviewProps(node, receipt) {
    const pending =
        receipt !== undefined ? receipt.reviewPending === true : node.reviewPending === true;
    const reason = receipt?.reviewReason ?? node.reviewReason;

    return {
        ...(pending
            ? { reviewPending: true, reviewDelegationId: receipt?.id ?? node.delegationId }
            : {}),
        ...(reason ? { reviewReason: reason } : {}),
    };
}

/** Preserve pending result-in-chat state when two hand-offs to one reused chat fold into one node. */
function mergeReusedReview(pick, other) {
    if (!pick.reviewPending && other.reviewPending) {
        pick.reviewPending = true;
        pick.reviewDelegationId = other.reviewDelegationId ?? other.delegationId;
        pick.reviewReason = other.reviewReason ?? pick.reviewReason;
    }
}

const hasHostChild = (node) => (node.children ?? []).some((child) => child.edge === "host");

function mergeFoldedNode(pick, other, onMerge) {
    pick.children = [...pick.children, ...other.children];
    pick.reusedTarget = undefined;
    mergeReusedReview(pick, other);

    if (!pick.unread && other.unread) {
        pick.unread = true;
    }

    if (pick.state === "idle" && other.state !== "idle") {
        pick.state = other.state;
    }

    pick.live ??= other.live;
    pick.title ??= other.title;
    pick.updatedAt ??= other.updatedAt;
    onMerge?.(other, pick);
}

function pickFoldedNode(first, child, startedAt) {
    if (first.edge === "delegation" && child.edge === "linked") {
        return first;
    }

    if (child.edge === "delegation" && first.edge === "linked") {
        return child;
    }

    const at = (each) => each.at ?? startedAt.get(each) ?? 0;
    const childWins =
        (child.state !== "idle" && first.state === "idle") ||
        (child.state === first.state && at(child) > at(first));

    return childWins ? child : first;
}

function foldHostDelegationChild(child, byChat, hostDelegationByChat, kept, onMerge) {
    const existing = byChat.get(child.id);

    if (existing?.edge === "linked") {
        mergeFoldedNode(child, existing, onMerge);
        byChat.delete(child.id);
        kept[kept.indexOf(existing)] = child;
    } else {
        kept.push(child);
    }

    if (!hostDelegationByChat.has(child.id)) {
        hostDelegationByChat.set(child.id, child);
    }
}

/**
 * Hand-offs (and linked nodes) to one chat are one node, as the session list shows that chat once:
 * delegation beats linked; among delegations, the one still at work keeps its Stop, else newest.
 * Receipts with Host runs stay separate so each Host run remains under the receipt whose brief started it.
 */
function foldReusedDelegations(node, startedAt, onMerge) {
    const byChat = new Map();
    const hostDelegationByChat = new Map();
    const kept = [];

    for (const child of node.children) {
        foldReusedDelegations(child, startedAt, onMerge);

        const foldable = child.edge === "delegation" || child.edge === "linked";

        if (!foldable || child.id === undefined) {
            kept.push(child);
            continue;
        }

        if (child.edge === "delegation" && hasHostChild(child)) {
            foldHostDelegationChild(child, byChat, hostDelegationByChat, kept, onMerge);
            continue;
        }

        const first = byChat.get(child.id);

        if (first === undefined) {
            if (child.edge === "linked" && hostDelegationByChat.has(child.id)) {
                mergeFoldedNode(hostDelegationByChat.get(child.id), child, onMerge);
            } else {
                byChat.set(child.id, child);
                kept.push(child);
            }

            continue;
        }

        const pick = pickFoldedNode(first, child, startedAt);

        mergeFoldedNode(pick, pick === child ? first : child, onMerge);
        byChat.set(child.id, pick);
        kept[kept.indexOf(first)] = pick;
    }

    node.children = kept;
}

const EDGE_COUNTS = {
    fork: "forks",
    linked: "linked",
    delegation: "delegations",
    subagent: "subagents",
    host: "hosts",
};

const emptyShapeCounts = () => ({
    forks: 0,
    linked: 0,
    delegations: 0,
    subagents: 0,
    hosts: 0,
    working: 0,
    waiting: 0,
    failed: 0,
    results: 0,
});

function markPinnedNodes(root, spine) {
    const pinned = new Set();

    if (!root) {
        return pinned;
    }

    const walk = (node) => {
        const childPinned = node.children.map(walk).some((each) => each === true);
        const ownPinned = spine.has(node) || node.state !== "idle" || node.reviewPending === true;

        if (ownPinned || childPinned) {
            pinned.add(node);

            return true;
        }

        return false;
    };

    walk(root);

    return pinned;
}

function settleLineageTree(root, current, startedAt, recencyOf) {
    let activeCurrent = current;

    if (root) {
        foldReusedDelegations(root, startedAt, (dropped, kept) => {
            if (activeCurrent === dropped) {
                activeCurrent = kept;
            }
        });
    }

    const spine = new Set();

    const holdsCurrent = (node) => {
        const holds =
            node === activeCurrent || node.children.map(holdsCurrent).some((each) => each === true);

        if (holds) {
            spine.add(node);
        }

        return holds;
    };

    const isActive = (node) =>
        node.state === "waiting" || node.state === "working" || node.state === "failed";
    const siblings = { isCurrent: (node) => spine.has(node), isActive, recencyOf };

    const settle = (node) => {
        node.children.sort((a, b) => compareTreeSiblings(a, b, siblings));
        node.children.forEach(settle);
    };

    if (root) {
        holdsCurrent(root);
        settle(root);
    }

    return { current: activeCurrent, pinned: markPinnedNodes(root, spine) };
}

function pendingDelegationNode(row, sessionsById) {
    const target = Number(row.target);
    const open = row.state === "Queued" || row.state === "Running";

    return {
        ...(Number.isFinite(target) ? { id: target } : {}),
        nodeKey: `delegation:${row.id}`,
        delegationId: row.id,
        edge: "delegation",
        botName: row.name,
        live: Number.isFinite(target) ? sessionsById.get(target) : undefined,
        state: open ? "working" : row.status === "Failed" ? "failed" : "idle",
        unread: false,
        taskState: row.state,
        status: row.status,
        place: row.place,
        folder: row.folder,
        ...(typeof row.preview === "string" ? { preview: row.preview } : {}),
        ...(typeof row.stopPath === "string" ? { stopPath: row.stopPath } : {}),
        ...reviewProps(row, row),
        children: [],
    };
}

/**
 * The tree as the bar shows it: live states laid over the server's, subagents this browser put away or someone hid left
 * out, this chat's newest subagents added before the next fetch has them, and the counts of what is left.
 */
function shape({ tree, currentId, agents = [], away = 0, sessions, delegations = [] }) {
    const sessionsById = new Map(sessions.map((session) => [session.id, session]));
    const liveAgents = new Map(agents.map((agent) => [agent.conversationId, agent]));
    const receipts = new Map(delegations.map((row) => [row.id, row]));
    const counts = emptyShapeCounts();
    const shownAgents = [];
    // When the rows the tree does not hold yet were started: newest when not known.
    const startedAt = new WeakMap();
    let current = null;
    // A subagent at work anywhere in the tree shown (nested under a hand-off too): its elapsed time ticks.
    let busy = false;

    const decorate = (node, parentId) => {
        const live = opensChat(node) ? sessionsById.get(node.id) : undefined;
        let agent;
        let state = node.state ?? "idle";
        let unread = false;

        if (node.edge === "subagent") {
            agent = agentOf(node, parentId === currentId ? liveAgents.get(node.id) : undefined);

            // Hidden or put away, it leaves the bar; never the conversation being shown.
            if (node.id !== currentId && !shownAgent(agent, parentId === currentId ? away : 0)) {
                return null;
            }

            state = agentState(agent);

            if (parentId === currentId) {
                shownAgents.push(agent);
            }
        } else if (
            live &&
            (node.edge === "root" || node.edge === "fork" || node.edge === "linked")
        ) {
            const visual = sessionVisualState(sessionMark(live, sessions));

            state = visual.state === "unread" ? "idle" : visual.state;
            unread = visual.unread;
        } else if (live && state === "idle") {
            unread = sessionVisualState(sessionMark(live, sessions)).unread;
        }

        const receipt =
            node.delegationId === undefined ? undefined : receipts.get(node.delegationId);
        const out = {
            ...node,
            live,
            agent,
            state,
            unread,
            taskState: receipt?.state ?? node.taskState,
            // How this chat's own receipt reads (Running, Done, Failed): its pill says so, as before.
            status: receipt?.status,
            stopPath: receipt?.state === "Stopped" ? undefined : node.stopPath,
            ...reviewProps(node, receipt),
            children: [],
        };

        if (opensChat(node) && node.id === currentId && current === null) {
            current = out;
        }

        for (const child of node.children ?? []) {
            const kept = decorate(child, opensChat(node) ? node.id : undefined);

            if (kept) {
                out.children.push(kept);
            }
        }

        return out;
    };

    const root = decorate(tree.root, undefined);

    // This chat's subagents the tree does not hold yet (it was fetched before they started), under this chat.
    if (current && agents.length > 0) {
        const listed = new Set(
            current.children.filter((child) => child.edge === "subagent").map((child) => child.id),
        );

        for (const agent of agents) {
            if (!listed.has(agent.conversationId) && shownAgent(agent, away)) {
                const node = {
                    id: agent.conversationId,
                    nodeKey: `subagent:${agent.conversationId}`,
                    edge: "subagent",
                    title: agent.name,
                    agent,
                    state: agentState(agent),
                    unread: false,
                    children: [],
                };

                shownAgents.push(agent);

                if (agent.askedAt === undefined && agent.answeredAt === undefined) {
                    startedAt.set(node, Infinity);
                }

                current.children.push(node);
            }
        }
    }

    // This chat's own hand-offs the tree does not hold: fetched before they started, or not in this person's lineage (an
    // owner limited to some sessions sees no receipts there). Stop only where the server gave its path: a `Running`
    // receipt may be done and awaiting delivery, and an owner limited to some sessions may stop none.
    if (current && delegations.length > 0) {
        const listed = new Set();

        const collect = (node) => {
            if (node.delegationId !== undefined) {
                listed.add(node.delegationId);
            }

            (node.children ?? []).forEach(collect);
        };

        collect(root);
        (tree.overflowActive ?? []).forEach(collect);

        for (const row of delegations) {
            if (listed.has(row.id)) {
                continue;
            }

            const node = pendingDelegationNode(row, sessionsById);

            startedAt.set(node, typeof row.at === "number" ? row.at : Infinity);
            current.children.push(node);
        }
    }

    const recencyOf = (node) =>
        Math.max(
            node.updatedAt ?? 0,
            node.at ?? 0,
            node.live?.updatedAt ?? 0,
            node.agent?.askedAt ?? 0,
            node.agent?.answeredAt ?? 0,
            startedAt.get(node) ?? 0,
        );
    const settled = settleLineageTree(root, current, startedAt, recencyOf);
    const pinned = settled.pinned;

    current = settled.current;

    // Past the caps: what can be stopped first, then the rest, newest first in each.
    const overflow = (tree.overflowActive ?? [])
        .map((node) => decorate(node, undefined))
        .filter(Boolean)
        .sort((a, b) =>
            compareTreeSiblings(a, b, {
                isActive: (node) => node.stopPath !== undefined,
                recencyOf,
            }),
        );
    const seen = new Set();

    const count = (node, isRoot) => {
        const key = node.nodeKey ?? `${node.edge}:${node.id}`;

        if (seen.has(key)) {
            return;
        }

        seen.add(key);

        if (node.agent?.busy) {
            busy = true;
        }

        if (!isRoot) {
            const kind = EDGE_COUNTS[node.edge];

            if (kind) {
                counts[kind] += 1;
            }
        }

        // The conversation shown, and a Group's own root, sum up the rest: counting them would count their work twice.
        const own = node === current || node.edge === "group";

        if (!own) {
            if (node.state === "working" || node.state === "waiting" || node.state === "failed") {
                counts[node.state] += 1;
            }

            if (node.reviewPending === true) {
                counts.results += 1;
            }
        }

        for (const child of node.children) {
            count(child, false);
        }
    };

    count(root, true);

    for (const node of overflow) {
        count(node, false);
    }

    return { root, overflow, counts, agents: shownAgents, current, busy, pinned };
}

/** "1 fork · 2 delegations · 3 subagents · 1 linked": the kinds there are, none of a kind left out. */
function summaryText(counts, hiddenParent) {
    const parts = [];

    if (counts.forks > 0) {
        parts.push(plural(counts.forks, "fork"));
    }

    if (counts.delegations > 0) {
        parts.push(plural(counts.delegations, "delegation"));
    }

    if (counts.subagents > 0) {
        parts.push(plural(counts.subagents, "subagent"));
    }

    if (counts.hosts > 0) {
        parts.push(plural(counts.hosts, "Host run"));
    }

    if (counts.linked > 0) {
        parts.push(`${counts.linked} linked`);
    }

    if (parts.length === 0 && hiddenParent) {
        parts.push("linked session");
    }

    return parts.join(" · ");
}

const SETTLED_VISIBLE = 5;

const parentExpandKey = (node) => node.nodeKey ?? `${node.edge}:${node.id}`;

function visibleChildrenOf(node, pinned, expandedParents) {
    const settled = node.children.filter((child) => !pinned?.has(child));

    if (settled.length <= SETTLED_VISIBLE) {
        return { children: node.children, hiddenCount: 0, expanded: false };
    }

    const hiddenCount = settled.length - SETTLED_VISIBLE;
    const expanded = expandedParents?.has(parentExpandKey(node)) === true;

    if (expanded) {
        return { children: node.children, hiddenCount, expanded: true };
    }

    const keepSettled = new Set(settled.slice(0, SETTLED_VISIBLE));

    return {
        children: node.children.filter((child) => pinned.has(child) || keepSettled.has(child)),
        hiddenCount,
        expanded: false,
    };
}

/** The tree in rows, depth first, with which ancestors' lines run on past each row, collapsing older settled siblings. */
function flatten(root, pinned, expandedParents) {
    const rows = [];

    const walk = (node, depth, continues, isLast) => {
        rows.push({ kind: "node", node, depth, continues, isLast });
        const { children, hiddenCount, expanded } = visibleChildrenOf(
            node,
            pinned,
            expandedParents,
        );
        const total = children.length + (hiddenCount > 0 ? 1 : 0);

        children.forEach((child, index) =>
            walk(child, depth + 1, [...continues, !isLast], index === total - 1),
        );

        if (hiddenCount > 0) {
            rows.push({
                kind: "toggle",
                parentKey: parentExpandKey(node),
                hiddenCount,
                expanded,
                depth: depth + 1,
                continues: [...continues, !isLast],
                isLast: true,
            });
        }
    };

    walk(root, 0, [], true);

    return rows;
}

/** What a row says under its title: a subagent's work now, a task's place and folder, what was asked. */
function subtitle(node) {
    if (node.agent) {
        const { agent } = node;

        if (agent.busy) {
            return nowDoing(agent);
        }

        if (barState(agent) === "failed" && agent.error) {
            return agent.error;
        }

        return agent.asked ?? "";
    }

    if (node.edge === "delegation" || node.edge === "host") {
        if (node.reviewPending && node.reviewReason) {
            return node.reviewReason;
        }

        if (node.preview) {
            return node.preview;
        }

        return [node.taskState, node.place, node.folder].filter(Boolean).join(" · ");
    }

    return "";
}

function AgentWhen({ agent }) {
    const status = barState(agent);
    // A failure someone dealt with says so, as the board does.
    const dealt = status === "failed" && agent.dealt ? " · dismissed" : "";
    const when = agent.busy
        ? agent.askedAt && elapsed(agent.askedAt)
        : agent.answeredAt && `${status} ${timeAgo(fromServer(agent.answeredAt))}${dealt}`;

    return when ? html`<span class="lineage-node-when">${when}</span>` : null;
}

function useReviewDismiss(currentId, onRefresh) {
    const [toast, setToast] = useState(null);

    useEffect(() => {
        setToast(null);
    }, [currentId]);

    useEffect(() => {
        if (!toast) {
            return undefined;
        }

        const timer = setTimeout(() => setToast(null), 6000);

        return () => clearTimeout(timer);
    }, [toast]);

    const dismiss = ({ id, label }) => {
        attempt(() =>
            api(`delegations/${encodeURIComponent(id)}/review`, {
                seen: true,
                allForTarget: true,
            }).then((res) => {
                setToast({ id, ids: res?.ids ?? [id], label });
                onRefresh?.();
            }),
        );
    };

    const undo = () => {
        if (!toast) {
            return;
        }

        const { id, ids } = toast;

        setToast(null);
        attempt(() =>
            api(`delegations/${encodeURIComponent(id)}/review`, {
                seen: false,
                ids,
            }).then(() => onRefresh?.()),
        );
    };

    return { toast, dismiss, undo, clear: () => setToast(null) };
}

function lineageStripLabel({ group, summary, counts, steers, lead, open, onRetry }) {
    return [
        group ? "Group lineage" : "Lineage",
        summary,
        counts.working > 0 && `${counts.working} working`,
        counts.waiting > 0 && `${counts.waiting} ${steers ? "needs you" : "waiting"}`,
        counts.failed > 0 && `${counts.failed} failed`,
        counts.results > 0 &&
            `${counts.results} ${counts.results === 1 ? "result in chat" : "results in chat"}`,
        lead && !open && `${lead.name}: ${nowDoing(lead)}`,
        onRetry && "Lineage unavailable",
    ]
        .filter(Boolean)
        .join(" · ");
}

function useWorktreeAccept(node, worktree, onRefresh) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    const accept = async () => {
        if (busy || !opensChat(node)) {
            return;
        }

        setBusy(true);
        setError("");

        try {
            await api(`c/${node.id}/worktree`, { remove: true });
            const branch = worktree?.branch ? ` Branch ${worktree.branch} stays read-only.` : "";

            notify("info", `Worktree released.${branch}`);
            onRefresh?.();
        } catch (err) {
            setError(err?.message || "Could not release worktree.");
        } finally {
            setBusy(false);
        }
    };

    return { busy, error, accept };
}

function stopLineageNode(node, actions, onRefresh) {
    if (actions.canStopAgent || actions.canStopSession) {
        return attempt(() => api(`c/${node.id}/abort`, {})).finally(() => onRefresh?.());
    }

    if (actions.canStopTask) {
        return api(node.stopPath, {})
            .catch((error) => {
                if (error?.status !== 404 && error?.status !== 409) {
                    attempt(() => Promise.reject(error));
                }
            })
            .finally(() => onRefresh?.());
    }

    return undefined;
}

function lineageSessionLike(node) {
    const live = node.live;
    const isLinked = node.edge === "delegation" || node.edge === "linked";

    return {
        ...(live ?? { id: node.id, title: node.title }),
        routine: live?.routine ?? node.routine,
        routineKind: live?.routineKind ?? node.routineKind,
        forkedFrom: live?.forkedFrom ?? (node.edge === "fork" ? 0 : undefined),
        linkedFrom: live?.linkedFrom ?? (isLinked ? 0 : undefined),
    };
}

function lineageRawTitle(node, opens) {
    const fallback = opens ? `Session #${node.id}` : node.unavailable ? "Unavailable chat" : "Task";

    return (
        node.workerName ??
        node.live?.workerName ??
        node.live?.linkedFrom?.name ??
        node.agent?.name ??
        node.live?.title ??
        node.title ??
        fallback
    );
}

function lineageStateBadge(state, steers) {
    if (state === "waiting") {
        return steers ? "Approve" : "Waiting";
    }

    return state === "failed" ? "Failed" : null;
}

function lineageBot(node, bots) {
    const id =
        node.botId ??
        node.agent?.botId ??
        node.live?.workerBot?.id ??
        node.live?.bot?.id ??
        node.live?.profileId;

    return bots.get(id) ?? node.live?.workerBot;
}

function buildLineageRowModel(node, { currentId, steers, serverHome, currentSpend, bots }) {
    const { agent, state } = node;
    const opens = opensChat(node) && node.unavailable !== true;
    const host = node.edge === "host";
    const hostRun = Boolean(
        host && node.hostSessionId !== undefined && node.hostRunId && agyViewer(),
    );
    const isCurrent = opens && node.id === currentId && !host;
    const sessionLike = lineageSessionLike(node);
    const pres = sessionNamingPresentation(sessionLike);
    const rawTitle = lineageRawTitle(node, opens);
    const title = stripLeadingTitleMarker(rawTitle) || rawTitle;

    return {
        agent,
        bot: lineageBot(node, bots),
        opens,
        host,
        hostRun,
        isCurrent,
        sessionLike,
        pres,
        rawTitle,
        title,
        state,
        working: state === "working",
        status: agent ? barState(agent) : undefined,
        sub: subtitle(node),
        ctx: delegatedContextOf(node, serverHome),
        cost: delegatedCostOf(node, { isCurrent, currentSpend }),
        details: delegatedDetailsOf(node, { home: serverHome, isCurrent, currentSpend }),
        actions: delegatedActionsOf(node, { opens, isCurrent, host, steers }),
        canOpen: opens || hostRun,
        leftIcon: pres.swapLeftIcon && !agent ? pres.leftIcon : nodeIconName(node),
        badge: lineageStateBadge(state, steers),
    };
}

function LineageNodeMark({ model }) {
    const idleManualClass =
        model.state === "idle" && model.pres.titleClass ? ` ${model.pres.titleClass}` : "";
    const { bot } = model;

    return html`<span class=${`sk-mark is-${model.state}${idleManualClass}`} aria-hidden="true">
        ${
            bot
                ? html`<${Face} ...${faceOf(bot)} size=${16} label=${bot.name} />`
                : html`<${Icon} name=${model.leftIcon} size=${13} stroke=${1.8} />`
        }
    </span>`;
}

function LineageNodeRight({ node, model }) {
    const released = model.actions.worktree?.released;

    return html`<span class="lineage-node-right">
        ${!model.agent && html`<${SessionNamingCues} session=${model.sessionLike} />`}
        <${StatusBadge} tone=${model.state} label=${model.badge} />
        ${
            released &&
            html`<${StatusBadge}
                tone="readonly"
                label="Read-only"
                title="Worktree released; branch preserved"
                part="lineage-node-readonly"
            />`
        }
        <${LineageResultBadge} node=${node} state=${model.state} />
        <span class="lineage-node-edge">${edgeTag(node)}</span>
        ${
            node.reusedTarget &&
            html`<span class="lineage-node-reused" title="Reused existing session">reused</span>`
        }
    </span>`;
}

function LineageNodeButton({ node, depth, model, onSelect }) {
    const subClass = [
        "lineage-node-sub",
        model.agent?.busy && "agent-now",
        model.status === "failed" && "is-error",
    ]
        .filter(Boolean)
        .join(" ");

    return html`<button
        type="button"
        class="lineage-node"
        data-part="lineage-node"
        data-session-id=${model.opens ? node.id : undefined}
        data-depth=${depth}
        data-state=${model.state}
        aria-current=${model.isCurrent ? "page" : undefined}
        title=${node.preview ? `${model.rawTitle}\n${node.preview}` : model.rawTitle}
        disabled=${!model.canOpen}
        onClick=${onSelect}
    >
        <${LineageNodeMark} model=${model} />
        <span class="lineage-node-main">
            <span class="lineage-node-line">
                <span class=${`lineage-node-title ${model.agent ? "mono" : model.pres.titleClass}`}>
                    ${model.title}
                </span>
                ${model.agent && html`<${AgentWhen} agent=${model.agent} />`}
                <${CostTag}
                    amount=${model.cost.amount}
                    budget=${model.cost.budget}
                    part="lineage-node-cost"
                />
                ${model.agent && html`<${SubagentModel} agent=${model.agent} />`}
                ${model.agent?.reporting && html`<span class="agent-chip">report on its way to Pi</span>`}
            </span>
            ${model.sub && html`<span class=${subClass}>${model.sub}</span>`}
            <${LineageNodeContext} ctx=${model.ctx} sub=${model.sub} />
        </span>
        <${LineageNodeRight} node=${node} model=${model} />
    </button>`;
}

function LineageRow({ row, rowCtx, onSelect, onRefresh, onDismissReview }) {
    const { node, depth, continues, isLast } = row;
    const [detailsOpen, setDetailsOpen] = useState(false);
    const [replyOpen, setReplyOpen] = useState(false);
    const model = buildLineageRowModel(node, rowCtx);
    const acceptState = useWorktreeAccept(node, model.actions.worktree, onRefresh);
    const hasDrawer = model.details.length > 0 || model.actions.canReply || model.actions.canAccept;
    const boxClass = [
        "lineage-row-box",
        model.isCurrent && "is-current",
        node.unread && "is-unread",
        model.agent && `agent-row ${model.status}`,
        (detailsOpen || replyOpen) && "is-expanded",
        workingSheenClass(model.sessionLike, model.working),
    ]
        .filter(Boolean)
        .join(" ");

    const select = () => {
        if (model.hostRun) {
            onSelect(null);
            openAgyRun(node.hostSessionId, node.hostRunId);
        } else if (model.agent) {
            onSelect(null);
            openSubagent(node.id, model.agent);
        } else if (model.opens) {
            onSelect(node.id);
        }
    };

    const onStop = () => stopLineageNode(node, model.actions, onRefresh);
    const onHide = () => attempt(() => hide(model.agent)).finally(() => onRefresh?.());

    return html`<div
        class="lineage-row"
        role="listitem"
        style=${`--depth:${depth}`}
        data-node-key=${node.nodeKey}
    >
        <${LineageGuides} depth=${depth} continues=${continues} isLast=${isLast} />
        <div
            class=${boxClass}
            data-state=${model.state}
            data-peek=${model.agent?.busy ? node.id : undefined}
            style=${model.working ? sheenDelayStyle(node.id) : undefined}
        >
            <div class="lineage-row-top">
                <${LineageNodeButton} node=${node} depth=${depth} model=${model} onSelect=${select} />
                <${LineageRowActions}
                    node=${node}
                    actions=${model.actions}
                    title=${model.title}
                    steers=${rowCtx.steers}
                    busyAccept=${acceptState.busy}
                    replyOpen=${replyOpen}
                    detailsOpen=${detailsOpen}
                    hasDrawer=${hasDrawer}
                    onReply=${() => setReplyOpen((was) => !was)}
                    onAccept=${acceptState.accept}
                    onStop=${onStop}
                    onHide=${onHide}
                    onToggleDetails=${() => setDetailsOpen((was) => !was)}
                    onDismissReview=${onDismissReview}
                />
            </div>
            ${
                acceptState.error &&
                !detailsOpen &&
                html`<div class="error lineage-inline-error lineage-row-error" role="alert">
                    ${acceptState.error}
                </div>`
            }
            ${
                replyOpen &&
                html`<${LineageReplyBar}
                    node=${node}
                    title=${model.title}
                    onSent=${onRefresh}
                    onClose=${() => setReplyOpen(false)}
                />`
            }
            ${
                detailsOpen &&
                html`<${LineageNodeDrawer}
                    details=${model.details}
                    actions=${model.actions}
                    canOpen=${model.canOpen}
                    isCurrent=${model.isCurrent}
                    busyAccept=${acceptState.busy}
                    acceptError=${acceptState.error}
                    onOpen=${select}
                    onReply=${() => setReplyOpen(true)}
                    onAccept=${acceptState.accept}
                    onStop=${onStop}
                    onHide=${onHide}
                />`
            }
        </div>
    </div>`;
}

function PopoverRows({ rows, rowCtx, onToggleParent, onSelect, onRefresh, review }) {
    return rows.map((row) =>
        row.kind === "toggle"
            ? html`<${LineageCompletedRow}
                  key=${`completed:${row.parentKey}`}
                  row=${row}
                  onToggle=${onToggleParent}
              />`
            : html`<${LineageRow}
                  key=${row.node.nodeKey ?? `${row.node.edge}:${row.node.id}:${row.depth}`}
                  row=${row}
                  rowCtx=${rowCtx}
                  onSelect=${onSelect}
                  onRefresh=${onRefresh}
                  onDismissReview=${review?.dismiss}
              />`,
    );
}

/** The floating tree, opening out of the strip (its head): a spend limit holding reports back, the rows, and live work past the tree's caps. */
function Popover({
    shaped,
    tree,
    currentId,
    currentSpend,
    held,
    label,
    expanded,
    onSelect,
    onRefresh,
    review,
}) {
    const scrollRef = useRef(null);
    const rowCtx = {
        bots: new Map(store.state.sessions.filter((s) => s.bot).map(({ bot }) => [bot.id, bot])),
        currentId,
        steers: canSteer(),
        serverHome: store.state.server?.home,
        currentSpend,
    };
    const rows = flatten(shaped.root, shaped.pinned, expanded.parents);

    useOnScreen(scrollRef);

    return html`<div class="lineage-popover" role="dialog" aria-label=${label} data-part="lineage-popover">
        <div class="lineage-scroll" ref=${scrollRef}>
            ${held && html`<${Held} why=${held} onRaise=${() => onSelect(null)} />`}
            ${tree.hiddenParent && html`<div class="lineage-note muted small">Earlier parent session is private</div>`}
            <div class="lineage-tree" role="list">
                <${PopoverRows}
                    rows=${rows}
                    rowCtx=${rowCtx}
                    onToggleParent=${expanded.toggle}
                    onSelect=${onSelect}
                    onRefresh=${onRefresh}
                    review=${review}
                />
            </div>
            ${tree.truncated && html`<div class="lineage-note muted small">Showing nearest branch window</div>`}
            ${
                shaped.overflow.length > 0 &&
                html`<section class="lineage-overflow" aria-label="Active beyond tree">
                    <div class="lineage-section-label">Active beyond tree</div>
                    <div class="lineage-tree" role="list">
                        ${shaped.overflow.map(
                            (node) => html`<${LineageRow}
                                key=${`overflow:${node.nodeKey ?? node.id}`}
                                row=${{ node, depth: 0, continues: [], isLast: true }}
                                rowCtx=${rowCtx}
                                onSelect=${onSelect}
                                onRefresh=${onRefresh}
                                onDismissReview=${review?.dismiss}
                            />`,
                        )}
                    </div>
                    ${
                        tree.overflowTruncated &&
                        html`<div class="lineage-note muted small">More work is running than this list shows</div>`
                    }
                </section>`
            }
        </div>
        <${LineageReviewToast} toast=${review?.toast} onUndo=${review?.undo} onClose=${review?.clear} />
    </div>`;
}

function useExpandedParents(currentId, tree) {
    const groupId = tree?.groupId;
    const [expandedParents, setExpandedParents] = useState(() => new Set());

    useEffect(() => {
        setExpandedParents(new Set());
    }, [currentId, groupId]);

    const toggleParent = (parentKey) => {
        setExpandedParents((prev) => {
            const next = new Set(prev);

            if (next.has(parentKey)) {
                next.delete(parentKey);
            } else {
                next.add(parentKey);
            }

            return next;
        });
    };

    return { parents: expandedParents, toggle: toggleParent };
}

function useDockDismiss(open, setOpen, wrapRef, triggerRef) {
    useEffect(() => {
        if (!open) {
            return undefined;
        }

        const dismiss = (restoreFocus) => {
            setOpen(false);

            if (restoreFocus) {
                triggerRef.current?.focus({ preventScroll: true });
                requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
            }
        };

        const onPointerDown = (event) => {
            if (wrapRef.current && !wrapRef.current.contains(event.target)) {
                dismiss(Boolean(wrapRef.current.contains(document.activeElement)));
            }
        };

        const onKeyDown = (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                dismiss(true);
            }
        };

        document.addEventListener("pointerdown", onPointerDown, true);
        document.addEventListener("keydown", onKeyDown, true);

        return () => {
            document.removeEventListener("pointerdown", onPointerDown, true);
            document.removeEventListener("keydown", onKeyDown, true);
        };
    }, [open]);
}

/**
 * The bar itself, shared by chats and Groups: always drawn while it shows, so its hooks (peeks, ticking times, Escape)
 * hold. `putAwayAgents`: this browser may put it away, as it only shows finished subagents.
 */
function LineageDock({
    shaped,
    tree,
    currentId,
    currentSpend,
    open,
    setOpen,
    held,
    group = false,
    putAwayAgents,
    onPutAway,
    onRefresh,
    onRetry,
}) {
    const wrapRef = useRef(null);
    const stripRef = useRef(null);
    const triggerRef = useRef(null);
    const [, tick] = useState(0);
    const expanded = useExpandedParents(currentId, tree);
    const { counts, agents } = shaped;

    const working = agents.filter((agent) => agent.busy);
    const anyWorking = counts.working > 0;
    const lead = ordered(working)[0];
    const steers = canSteer();
    const summary = summaryText(counts, tree.hiddenParent);
    const review = useReviewDismiss(currentId, onRefresh);

    // The folded line's peek: what the newest working subagent does now.
    useOnScreen(stripRef);
    // Elapsed times tick while a subagent works anywhere in the tree, past its caps too.
    useEffect(() => {
        if (!shaped.busy) {
            return undefined;
        }

        const timer = setInterval(() => tick((count) => count + 1), 1000);

        return () => clearInterval(timer);
    }, [shaped.busy]);

    useDockDismiss(open, setOpen, wrapRef, triggerRef);

    const select = (id) => {
        setOpen(false);

        if (id !== null && Number.isFinite(id) && id !== currentId) {
            navigate(id);
        }
    };

    const label = lineageStripLabel({ group, summary, counts, steers, lead, open, onRetry });

    const stripClass = [
        "lineage-strip",
        open && "is-open",
        anyWorking && "is-working",
        held && "is-held",
    ]
        .filter(Boolean)
        .join(" ");
    const body = html`<div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row" ref=${stripRef}>
                    <button
                        ref=${triggerRef}
                        type="button"
                        class=${stripClass}
                        data-part="lineage-strip"
                        aria-expanded=${open ? "true" : "false"}
                        aria-haspopup="dialog"
                        aria-label=${label}
                        onClick=${() => setOpen(!open)}
                    >
                        <span class="lineage-strip-left">
                            <${Icon} name="fork" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                ${group ? "Group work" : "Lineage"}
                            </span>
                            ${summary && html`<span class="lineage-strip-meta">· ${summary}</span>`}
                            ${
                                anyWorking &&
                                html`<span class="lineage-strip-working">
                                    <span class="lineage-dot" aria-hidden="true"></span>
                                    ${counts.working} working
                                </span>`
                            }
                            ${counts.waiting > 0 && html`<${StatusBadge} tone="waiting" label=${`${counts.waiting} ${steers ? "needs you" : "waiting"}`} />`}
                            ${counts.failed > 0 && html`<${StatusBadge} tone="failed" label=${`${counts.failed} failed`} />`}
                            <${LineageResultStripBadge} count=${counts.results} />
                            ${held && html`<span class="lineage-strip-held">Reports wait</span>`}
                            ${
                                onRetry &&
                                html`<span class="lineage-strip-unavailable">
                                    Lineage unavailable
                                </span>`
                            }
                            ${
                                lead &&
                                !open &&
                                html`<span
                                    class="lineage-strip-lead"
                                    data-peek=${lead.conversationId}
                                >
                                    ${lead.name}: ${nowDoing(lead)}
                                </span>`
                            }
                        </span>
                        <span class="lineage-strip-chevron" aria-hidden="true">
                            <${Icon} name="down" size=${12} />
                        </span>
                    </button>
                    ${onRetry && html`<${RetryLineage} onRetry=${onRetry} />`}
                    ${
                        putAwayAgents &&
                        html`<button
                            type="button"
                            class="icon-button lineage-put-away"
                            aria-label="Put the subagents bar away in this browser"
                            title="Put away in this browser"
                            onClick=${() => {
                                putAway(currentId, putAwayAgents);
                                onPutAway();
                            }}
                        >
                            <${Icon} name="close" size=${13} />
                        </button>`
                    }
                </div>
                <${LineageReviewToast}
                    toast=${open ? null : review.toast}
                    onUndo=${review.undo}
                    onClose=${review.clear}
                />
            </div>
        </div>
        ${
            open &&
            html`<div class="lineage-layer">
                <div class="lineage-dock-col">
                    <${Popover}
                        shaped=${shaped}
                        tree=${tree}
                        currentId=${currentId}
                        currentSpend=${currentSpend}
                        held=${held}
                        label=${group ? "Group lineage" : "Conversation lineage"}
                        expanded=${expanded}
                        onSelect=${select}
                        onRefresh=${onRefresh}
                        review=${review}
                    />
                </div>
            </div>`
        }`;

    // Themes know the subagents' bar by its old name: it is this bar while it holds subagents.
    return agents.length > 0
        ? html`<div
              class=${`lineage-dock ${group ? "is-group" : ""}`}
              data-part="lineage-dock subagents-bar"
              ref=${wrapRef}
          >
              ${body}
          </div>`
        : html`<div
              class=${`lineage-dock ${group ? "is-group" : ""}`}
              data-part="lineage-dock"
              ref=${wrapRef}
          >
              ${body}
          </div>`;
}

/** How long a lineage read that failed for a moment (the network, the server) waits before each next try. */
const RETRY_MS = [1500, 3000, 6000];

/**
 * The server's tree at `path`, fetched again whenever `key` changes: one request at a time and one after it, a late
 * answer for a path left behind dropped, the last good tree kept while the next comes, none once access is gone (403,
 * 404). A read that fails otherwise tries again a few times by itself and says it failed (the third item), so the bar
 * can offer Retry: its Stop must not wait for some other change. `refresh` asks now, with its tries afresh.
 */
function useLineage(path, key) {
    const [got, setGot] = useState({ path: null, tree: null, failed: false });
    const run = useRef({ path: null, busy: false, again: false, tries: 0, timer: 0 });

    const stopRetry = () => {
        clearTimeout(run.current.timer);
        run.current.timer = 0;
    };

    const fetchNow = () => {
        const state = run.current;

        if (state.path === null) {
            return;
        }

        if (state.busy) {
            state.again = true;

            return;
        }

        const asked = state.path;

        stopRetry();
        state.busy = true;
        api(asked)
            .then((tree) => {
                if (state.path === asked) {
                    state.tries = 0;
                    setGot({ path: asked, tree, failed: false });
                }
            })
            .catch((error) => {
                if (state.path !== asked) {
                    return;
                }

                if (error?.status === 403 || error?.status === 404) {
                    state.tries = 0;
                    setGot({ path: asked, tree: null, failed: false });

                    return;
                }

                setGot((last) => ({
                    path: asked,
                    tree: last.path === asked ? last.tree : null,
                    failed: true,
                }));

                // A read already waits to go (`again`): it is the next try.
                if (!state.again && state.tries < RETRY_MS.length) {
                    state.timer = setTimeout(fetchNow, RETRY_MS[state.tries]);
                    state.tries += 1;
                }
            })
            .finally(() => {
                state.busy = false;

                if (state.again) {
                    state.again = false;
                    fetchNow();
                }
            });
    };

    const refresh = () => {
        run.current.tries = 0;
        fetchNow();
    };

    useEffect(() => {
        if (run.current.path !== path) {
            stopRetry();
        }

        run.current.path = path;

        if (path !== null) {
            refresh();
        }
    }, [path, key]);

    useEffect(
        () => () => {
            run.current.path = null;
            stopRetry();
        },
        [],
    );

    const here = got.path === path;

    return [here ? got.tree : null, refresh, here && got.failed];
}

/** Ask for the lineage again, after a read failed: where a task's Stop comes back. */
function RetryLineage({ onRetry }) {
    return html`<button
        type="button"
        class="text-action lineage-retry"
        data-part="lineage-retry"
        title="Read the lineage again"
        onClick=${onRetry}
    >
        Retry
    </button>`;
}

/** The bar while its lineage cannot be read and work runs: it says so, and Retry asks again. */
function LineageUnavailable({ group = false, onRetry }) {
    return html`<div class=${`lineage-dock ${group ? "is-group" : ""}`} data-part="lineage-dock">
        <div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row">
                    <div class="lineage-strip is-unavailable" role="status">
                        <span class="lineage-strip-left">
                            <${Icon} name="fork" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                ${group ? "Group work" : "Lineage unavailable"}
                            </span>
                            ${
                                group &&
                                html`<span class="lineage-strip-unavailable">
                                    · Lineage unavailable
                                </span>`
                            }
                        </span>
                    </div>
                    <${RetryLineage} onRetry=${onRetry} />
                </div>
            </div>
        </div>
    </div>`;
}

/** Above a Group's internal room: whose room it is, private to its bot, and the way back to its Group. */
export function GroupRoomStrip() {
    const { conversationId, sessions } = store.state;
    const open = sessions.find((session) => session.id === conversationId);
    const room = open?.groupRoom;

    if (room === undefined) {
        return null;
    }

    const bot = sessions.find((session) => session.bot?.id === room.botId)?.bot;

    return html`<div class="lineage-dock" data-part="group-room-strip">
        <div class="lineage-dock-gutter">
            <div class="lineage-dock-col">
                <div class="lineage-strip-row">
                    <button
                        type="button"
                        class="lineage-strip"
                        title="Open the Group"
                        onClick=${() => openTool("groups", { groupId: room.groupId })}
                    >
                        <span class="lineage-strip-left">
                            <${Icon} name="users" size=${13} stroke=${1.9} />
                            <span class="lineage-strip-label">
                                Internal room for ${open.groupName ?? "a Group"}
                            </span>
                            <span class="lineage-strip-meta">
                                · private to ${bot?.name ?? open.title}
                            </span>
                        </span>
                        <span class="lineage-strip-chevron is-side" aria-hidden="true">
                            <${Icon} name="chevron" size=${12} />
                        </span>
                    </button>
                </div>
            </div>
        </div>
    </div>`;
}

/** Receipt and subagent changes invalidate the tree for the open chat. */
function sessionLineageSignature(delegations, agents, sessionsRevision, open) {
    const delegationSig = delegations
        .map((d) => `${d.id}:${d.state}:${d.status}:${d.reviewPending ? "r" : ""}`)
        .join(",");
    const subagentSig = agents
        .map((a) =>
            [
                a.conversationId,
                a.busy,
                a.reporting,
                a.failed,
                a.stopped,
                a.hidden,
                a.dealt,
                a.askedAt,
                a.answeredAt,
            ].join(":"),
        )
        .join(",");

    return `${delegationSig}|${subagentSig}|${sessionsRevision}|${open ? "open" : "closed"}`;
}

function useLineageOpen(conversationId, main, subagentsOpen) {
    const [openedId, setOpenedId] = useState(null);
    const open =
        conversationId !== null &&
        (openedId === conversationId || (main && subagentsOpen === conversationId));

    const setOpen = (next) => {
        setOpenedId(next ? conversationId : null);

        if (main || (!next && subagentsOpen === conversationId)) {
            store.set({ subagentsOpen: next ? conversationId : null });
        }
    };

    return [open, setOpen];
}

function onlyFinishedSubagents(root, conversationId, tree, overflow) {
    return (
        root.id === conversationId &&
        tree.hiddenParent !== true &&
        overflow.length === 0 &&
        root.children.every(
            (child) =>
                child.edge === "subagent" &&
                child.agent &&
                !child.agent.busy &&
                !child.agent.reporting &&
                child.children.length === 0,
        )
    );
}

const spendOf = (here, view) => (here ? view.conversation?.spend : undefined);

/** A 1:1 chat's bar: its lineage, hand-offs and subagents. The top bar's count of working subagents unfolds it. */
export function LinkedSessions() {
    const { id: conversationId, view, main } = useConversation();
    const { sessions, sessionsLoaded, sessionsRevision, subagentsOpen } = store.state;
    const [, setAwayTick] = useState(0);
    const here = view.conversation?.id === conversationId;
    const delegations = here ? (view.delegations ?? []) : [];
    const agents = here ? (view.subagents ?? []) : [];
    const [open, setOpen] = useLineageOpen(conversationId, main, subagentsOpen);
    const path =
        sessionsLoaded && conversationId !== null && conversationId !== undefined
            ? `sessions/${conversationId}/lineage`
            : null;
    const [fetched, refresh, failed] = useLineage(
        path,
        sessionLineageSignature(delegations, agents, sessionsRevision, open),
    );

    if (path === null) {
        return null;
    }

    const away = awayMarks()[conversationId] ?? 0;
    const loaded = fetched !== null && fetched.currentId === conversationId;
    // Work runs and its lineage cannot be read: Retry, as the tasks' Stop come only with it.
    const unavailable = failed && !loaded && (delegations.length > 0 || agents.length > 0);
    const tree = loaded
        ? fetched
        : {
              currentId: conversationId,
              root: {
                  id: conversationId,
                  nodeKey: `session:${conversationId}`,
                  edge: "root",
                  state: "idle",
                  children: [],
              },
              counts: {},
          };
    const shaped = shape({ tree, currentId: conversationId, agents, away, sessions, delegations });
    const { root, overflow } = shaped;
    const relations =
        root.id !== conversationId ||
        root.children.length > 0 ||
        tree.hiddenParent === true ||
        overflow.length > 0;

    if (!relations) {
        return unavailable ? html`<${LineageUnavailable} onRetry=${refresh} />` : null;
    }

    // Only finished subagents of this chat keep the bar: this browser may put it away until one does something newer.
    const onlyFinishedAgents = onlyFinishedSubagents(root, conversationId, tree, overflow);

    return html`<${LineageDock}
        key=${conversationId}
        shaped=${shaped}
        tree=${tree}
        currentId=${conversationId}
        currentSpend=${spendOf(here, view)}
        open=${open}
        setOpen=${setOpen}
        held=${here ? view.subagentsHeld : null}
        putAwayAgents=${onlyFinishedAgents ? shaped.agents : null}
        onPutAway=${() => {
            setOpen(false);
            setAwayTick((count) => count + 1);
        }}
        onRefresh=${refresh}
        onRetry=${unavailable ? refresh : undefined}
    />`;
}

/** A Group's bar, under its head: what its rooms handed out, their subagents and Host runs, nested, with Stop. */
export function GroupLineageBar({ group, onRefresh }) {
    const { groupsRevision, sessions } = store.state;
    const [open, setOpen] = useState(false);
    const tasksSig = (group?.tasks ?? []).map((task) => `${task.id}:${task.state}`).join(",");
    const liveSig = (group?.live ?? []).map((row) => `${row.botId}:${row.messageId}`).join(",");
    const path = group?.id ? `groups/${group.id}/lineage` : null;
    const [tree, refresh, failed] = useLineage(
        path,
        `${tasksSig}|${liveSig}|${groupsRevision}|${open ? "open" : "closed"}`,
    );

    useEffect(() => setOpen(false), [group?.id]);

    if (!tree || tree.groupId !== group.id) {
        // Its work runs and the lineage cannot be read: Retry, as each task's Stop comes only with it.
        const active = (group?.tasks?.length ?? 0) > 0 || (group?.live?.length ?? 0) > 0;

        return failed && active
            ? html`<${LineageUnavailable} group=${true} onRetry=${refresh} />`
            : null;
    }

    const shaped = shape({ tree, currentId: undefined, sessions });

    if (shaped.root.children.length === 0 && shaped.overflow.length === 0) {
        return null;
    }

    return html`<${LineageDock}
        key=${group.id}
        shaped=${shaped}
        tree=${tree}
        currentId=${undefined}
        open=${open}
        setOpen=${setOpen}
        group=${true}
        onRefresh=${() => {
            refresh();
            onRefresh?.();
        }}
    />`;
}
