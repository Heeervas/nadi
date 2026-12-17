/**
 * Bounded, strictly authorized conversation lineage tree projection combining forks (`forkedFrom`), linked sessions
 * (`linkedFrom`), subagents (the app's in-memory `#parents`/`#subagents` index) and, for the unscoped owner only,
 * tracked delegation receipts (`DelegationsDoc`), current Group rooms and their Host runs.
 * Never opens rooms or cold transcripts, never shows a Group room as a chat, and never leaks existence, titles, or bot
 * names of unauthorized sessions. Every await comes before the tree is built, and access is checked again after it.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp, SubagentRow } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import { HttpError } from "../../runtime/errors.ts";
import {
    DelegationsDoc,
    type OwnerReceipt,
    ownerReceipts,
} from "../../nadi/bots/coordination/delegations.ts";
import { safeBriefPreview } from "../../nadi/bots/coordination/group-activity.ts";
import type { GroupLineageRoom, GroupTask } from "../../nadi/bots/coordination/groups.ts";
import { BackgroundDoc, type BackgroundTask } from "../../storage/docs.ts";
import { comparePriorityRecency, type PriorityRecency } from "./order.ts";
import type { NamingState } from "./titles.ts";

export const MAX_LINEAGE_DEPTH = 4;
export const MAX_LINEAGE_NODES = 40;
/**
 * Work still going on past the caps, listed flat so its Stop never disappears: what can be stopped first, then what
 * needs someone.
 */
export const MAX_OVERFLOW_ACTIVE = 20;

export type LineageEdge = "root" | "group" | "fork" | "linked" | "delegation" | "subagent" | "host";
export type LineageNodeState = "waiting" | "working" | "failed" | "idle";

/** A subagent's row, as its parent's subagents bar shows it. */
export type LineageSubagent = Omit<SubagentRow, "conversationId">;

export type LineageNode = {
    /**
     * The conversation to open. Absent on the Group root, Host runs and unavailable (pruned) targets: none of them is a
     * chat to open, and a Group's internal rooms never appear as nodes.
     */
    id?: number;
    /** Unique in one response: `session:<id>`, `delegation:<receipt>`, `subagent:<id>`, `host:<session>:<task>`, `group:<id>`. */
    nodeKey?: string;
    title?: string;
    naming?: NamingState;
    botId?: string;
    botName?: string;
    workerName?: string;
    memory?: SubagentRow["memory"];
    role?: SubagentRow["role"];
    edge: LineageEdge;
    state: LineageNodeState;
    waitingLabel?: string;
    failed?: true;
    routine?: string;
    routineKind?: "recurring" | "oneshot" | "script" | "webhook";
    archived?: true;
    outcome?: string;
    reviewPending?: true;
    reviewReason?: string;
    reusedTarget?: true;
    groupId?: string;
    /** The receipt this node is: two receipts for one chat are two nodes, each with its own state and Stop. */
    delegationId?: string;
    /** The receipt's or Group task's own state (`Running`, `Returned`, `Stopped`…). */
    taskState?: string;
    /** The `api()` route that stops this work, only while it can be stopped (`canStopReceipt`, a busy subagent). */
    stopPath?: string;
    place?: "Host" | "Computer";
    folder?: string;
    at?: number;
    /** The sanitized start of what was asked; absent when it might be sensitive. Never an answer. */
    preview?: string;
    senderBotName?: string;
    hostSessionId?: number;
    hostRunId?: string;
    unavailable?: true;
    subagent?: LineageSubagent;
    /** When this work last moved (ms), as its siblings are ordered: absent when unknown. */
    updatedAt?: number;
    children: LineageNode[];
};

type LineageCounts = {
    forks: number;
    linked: number;
    delegations: number;
    subagents: number;
    hosts: number;
    waiting: number;
    working: number;
    failed: number;
};

export type LineageResponse = {
    currentId: number;
    root: LineageNode;
    hiddenParent?: true;
    truncated?: true;
    /** Work that can still be stopped or needs someone, beyond the depth or node caps (at most 20), Stop first. */
    overflowActive?: LineageNode[];
    /** More work than `overflowActive` holds can still be stopped beyond the caps. */
    overflowTruncated?: true;
    counts: LineageCounts;
};

export type GroupLineageResponse = Omit<LineageResponse, "currentId"> & { groupId: string };

type VisibleSession = ReturnType<NadiApp["lineageSessions"]>[number];
type Bot = { id: string; name: string };
type GroupRoot = {
    groupId: string;
    name: string;
    rooms: GroupLineageRoom[];
    hostTasks: GroupTask[];
};
type Ref =
    | { kind: "session"; id: number }
    | { kind: "subagent"; row: SubagentRow; botName?: string }
    | { kind: "delegation"; receipt: OwnerReceipt }
    | { kind: "host"; task: GroupTask }
    | ({ kind: "group" } & GroupRoot);
/** `order`: where it sorts among its siblings, fixed when its parent lists it. */
type Spec = { ref: Ref; edge: LineageEdge; order?: PriorityRecency };
/** A receipt listed by its chat but handed on under another receipt: it nests there, else here, once the rest is built. */
type Deferred = { spec: Spec; parent: LineageNode | null; depth: number };

type HostTaskEntry = { task: GroupTask; delegationId?: string };
type HostTaskSnapshots = ReadonlyMap<number, readonly BackgroundTask[]>;

/** Everything one tree is built from, read before it is built. */
type Scope = {
    app: NadiApp;
    user: User;
    byId: Map<number, VisibleSession>;
    botById: Map<string, Bot>;
    forkChildren: Map<number, VisibleSession[]>;
    linkedChildren: Map<number, VisibleSession[]>;
    receiptsBySource: Map<number, OwnerReceipt[]>;
    receiptsByParent: Map<string, OwnerReceipt[]>;
    parentByTarget: Map<number, number>;
    hostTasksBySession: Map<number, HostTaskEntry[]>;
    hostTasksByReceipt: Map<string, HostTaskEntry[]>;
    ownerView: boolean;
    /** A Group's tree shows only its own hand-offs, and a chat's forks or links only on the way to the current one. */
    groupId?: string;
};

const emptyCounts = (): LineageCounts => ({
    forks: 0,
    linked: 0,
    delegations: 0,
    subagents: 0,
    hosts: 0,
    waiting: 0,
    working: 0,
    failed: 0,
});

export function isUnscopedOwner(app: NadiApp, user: User): boolean {
    const current = app.config.userById(user.id);

    return (
        user.role === "owner" &&
        user.sessions === undefined &&
        current?.role === "owner" &&
        current.sessions === undefined
    );
}

function requireOpen(app: NadiApp, user: User, id: ConversationId): void {
    app.requireSee(user, id, app.openVisibility(id));
}

function liveStateOf(session: VisibleSession): LineageNodeState {
    if (session.waiting || (session.subagents?.waiting ?? 0) > 0) {
        return "waiting";
    }

    if (session.busy || (session.subagents?.working ?? 0) > 0) {
        return "working";
    }

    if (
        session.failed === true ||
        (session.failedAgents?.length ?? 0) > 0 ||
        (session.subagents?.failed ?? 0) > 0
    ) {
        return "failed";
    }

    return "idle";
}

function subagentState(row: SubagentRow): LineageNodeState {
    if (row.busy) {
        return "working";
    }

    if (row.failed === true && row.stopped !== true && row.dealt !== true) {
        return "failed";
    }

    return "idle";
}

/** How a receipt whose chat cannot be shown stands. */
function receiptState(receipt: OwnerReceipt): LineageNodeState {
    if (receipt.canStop) {
        return "working";
    }

    return receipt.outcome === "Failed" ? "failed" : "idle";
}

function hostState(task: GroupTask): LineageNodeState {
    if (task.state === "Running") {
        return "working";
    }

    return task.state === "Failed" ? "failed" : "idle";
}

function botIdentityOf(
    session: VisibleSession,
    botById: ReadonlyMap<string, Bot>,
    fallbackBot?: Bot,
): { botId?: string; botName?: string } {
    const identity = session.workerBot ?? session.bot;

    if (identity !== undefined) {
        return { botId: identity.id, botName: identity.name };
    }

    if (session.linkedFrom?.agent) {
        return { botName: session.linkedFrom.agent };
    }

    const profileId = session.profileId ?? session.forkedFrom?.ownerBot?.botId;

    if (profileId !== undefined) {
        const bot = botById.get(profileId);

        return { botId: profileId, botName: bot?.name ?? fallbackBot?.name ?? profileId };
    }

    if (fallbackBot !== undefined) {
        return { botId: fallbackBot.id, botName: fallbackBot.name };
    }

    return {};
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const list = map.get(key) ?? [];

    list.push(value);
    map.set(key, list);
}

function validLink(receipt: OwnerReceipt): boolean {
    const { source, target } = receipt;

    return (
        Number.isSafeInteger(source) &&
        Number.isSafeInteger(target) &&
        source > 0 &&
        target > 0 &&
        source !== target
    );
}

function hostTaskState(item: BackgroundTask): string {
    if (item.status === "starting" || item.status === "running") {
        return "Running";
    }

    if (item.status === "stopped") {
        return "Stopped";
    }

    if (item.status === "exited" && item.code === 0) {
        return "Returned";
    }

    return "Failed";
}

function projectHostEntry(
    convId: number,
    item: BackgroundTask,
    botId?: string,
    botName?: string,
): HostTaskEntry | undefined {
    const run = item.antigravity;

    if (run === undefined || item.groupWake !== undefined || run.scope?.kind === "group") {
        return undefined;
    }

    const delegationId =
        item.delegation ?? (run.scope?.kind === "delegated" ? run.scope.receipt : undefined);
    const task: GroupTask = {
        id: `host-${convId}-${item.id}`,
        kind: "host",
        ...(botId === undefined ? {} : { botId }),
        name: botName !== undefined ? `${botName} · ${item.id}` : `Antigravity · ${item.id}`,
        state: hostTaskState(item),
        place: "Host",
        folder: run.folder,
        at: item.startedAt,
        hostSessionId: convId,
        hostRunId: item.id,
    };

    return { task, ...(delegationId === undefined ? {} : { delegationId }) };
}

function indexHostTasks(
    ownerView: boolean,
    byId: ReadonlyMap<number, VisibleSession>,
    botById: ReadonlyMap<string, Bot>,
    receiptById: ReadonlyMap<string, OwnerReceipt>,
    snapshots?: HostTaskSnapshots,
): {
    hostTasksBySession: Map<number, HostTaskEntry[]>;
    hostTasksByReceipt: Map<string, HostTaskEntry[]>;
} {
    const hostTasksBySession = new Map<number, HostTaskEntry[]>();
    const hostTasksByReceipt = new Map<string, HostTaskEntry[]>();

    if (!ownerView || snapshots === undefined) {
        return { hostTasksBySession, hostTasksByReceipt };
    }

    for (const [convId, items] of snapshots) {
        const session = byId.get(convId);

        if (session === undefined) {
            continue;
        }

        const { botId, botName } = botIdentityOf(session, botById);

        for (const item of items) {
            const entry = projectHostEntry(convId, item, botId, botName);

            if (entry === undefined) {
                continue;
            }

            push(hostTasksBySession, convId, entry);

            if (
                entry.delegationId !== undefined &&
                receiptById.get(entry.delegationId)?.target === convId
            ) {
                push(hostTasksByReceipt, entry.delegationId, entry);
            }
        }
    }

    return { hostTasksBySession, hostTasksByReceipt };
}

/** Read the lists the tree is built from, all from memory, for this person now. */
function scopeOf(
    app: NadiApp,
    user: User,
    receipts: readonly OwnerReceipt[],
    groupId?: string,
    hostSnapshots?: HostTaskSnapshots,
): Scope {
    const ownerView = isUnscopedOwner(app, user);
    const visibleList = app.lineageSessions(user);
    const byId = new Map<number, VisibleSession>();
    const botById = new Map<string, Bot>();
    const forkChildren = new Map<number, VisibleSession[]>();
    const linkedChildren = new Map<number, VisibleSession[]>();

    for (const session of visibleList) {
        byId.set(session.id, session);

        if (session.bot !== undefined) {
            botById.set(session.bot.id, { id: session.bot.id, name: session.bot.name });
        }
    }

    for (const session of visibleList) {
        const forkParent = session.forkedFrom?.id;
        const linkParent = session.linkedFrom?.id;

        if (forkParent !== undefined && forkParent !== session.id) {
            push(forkChildren, forkParent, session);
        }

        if (linkParent !== undefined && linkParent !== session.id) {
            push(linkedChildren, linkParent, session);
        }
    }

    const receiptsBySource = new Map<number, OwnerReceipt[]>();
    const receiptsByParent = new Map<string, OwnerReceipt[]>();
    const parentByTarget = new Map<number, number>();
    const receiptById = new Map<string, OwnerReceipt>();

    // Delegations are the unscoped owner's alone, checked again here after every read.
    for (const receipt of ownerView ? receipts : []) {
        if (!validLink(receipt) || (groupId !== undefined && receipt.groupId !== groupId)) {
            continue;
        }

        receiptById.set(receipt.id, receipt);
        push(receiptsBySource, receipt.source, receipt);

        if (receipt.parent !== undefined) {
            push(receiptsByParent, receipt.parent, receipt);
        }

        if (!parentByTarget.has(receipt.target)) {
            parentByTarget.set(receipt.target, receipt.source);
        }
    }

    const { hostTasksBySession, hostTasksByReceipt } = indexHostTasks(
        ownerView,
        byId,
        botById,
        receiptById,
        hostSnapshots,
    );

    return {
        app,
        user,
        byId,
        botById,
        forkChildren,
        linkedChildren,
        receiptsBySource,
        receiptsByParent,
        parentByTarget,
        hostTasksBySession,
        hostTasksByReceipt,
        ownerView,
        ...(groupId === undefined ? {} : { groupId }),
    };
}

type Up =
    | { kind: "conversation"; id: number }
    | { kind: "room"; id: number }
    | { kind: "hidden" }
    | { kind: "top" };

/** One step up from a conversation: its fork or link origin, the chat that handed it work, or a subagent's parent. */
function upFrom(scope: Scope, id: number): Up {
    const { app, user, byId } = scope;
    const session = byId.get(id);

    if (session !== undefined) {
        const origin = session.forkedFrom?.id ?? session.linkedFrom?.id;

        if (origin !== undefined) {
            return byId.has(origin) ? { kind: "conversation", id: origin } : { kind: "hidden" };
        }

        // Only a visible chat that handed work on is a parent: one from a Group room or a hidden chat is not.
        const source = scope.parentByTarget.get(id);

        if (source !== undefined && byId.has(source)) {
            return { kind: "conversation", id: source };
        }

        return session.linkedOrigin === true ? { kind: "hidden" } : { kind: "top" };
    }

    const spawner = app.subagentParentOf(user, id as unknown as ConversationId);

    if (spawner === undefined) {
        return { kind: "hidden" };
    }

    const parent = Number(spawner);

    if (byId.has(parent) || app.subagentParentOf(user, spawner) !== undefined) {
        return { kind: "conversation", id: parent };
    }

    // A Group room's subagent: the Group is its root, never the room.
    if (scope.ownerView && app.sessionMeta(spawner)?.groupRoom !== undefined) {
        return { kind: "room", id: parent };
    }

    return { kind: "hidden" };
}

type Spine = { ids: number[]; room?: number; hiddenParent: boolean; truncated: boolean };

/** Walk up from the current conversation, through what this person may see, at most `MAX_LINEAGE_DEPTH` hops. */
function spineOf(scope: Scope, currentId: number): Spine {
    const ids = [currentId];

    for (let hop = 0; ; hop++) {
        const step = upFrom(scope, ids.at(-1)!);

        if (step.kind === "top") {
            return { ids, hiddenParent: false, truncated: false };
        }

        if (step.kind === "hidden") {
            return { ids, hiddenParent: true, truncated: false };
        }

        if (step.kind === "room") {
            // The Group's root sits above the top of the spine: it needs a level of its own.
            return ids.length > MAX_LINEAGE_DEPTH
                ? { ids, hiddenParent: false, truncated: true }
                : { ids, room: step.id, hiddenParent: false, truncated: false };
        }

        if (ids.includes(step.id)) {
            return { ids, hiddenParent: false, truncated: false };
        }

        if (hop >= MAX_LINEAGE_DEPTH) {
            return { ids, hiddenParent: false, truncated: true };
        }

        ids.push(step.id);
    }
}

/**
 * Builds one bounded tree: spine first, then work going on or needing someone, then history, each newest first; what
 * does not fit is cut, so the oldest history goes first.
 */
class TreeBuilder {
    readonly #scope: Scope;
    readonly #spine: Set<number>;
    #remainingSpine: number;
    #nodeCount = 0;
    readonly #seen = new Set<string>();
    readonly #expanded = new Set<number>();
    readonly #receiptIds: Set<string>;
    /** Receipts on the way to the current chat by `Receipt.parent`, though another receipt for their chat shows it. */
    readonly #spineParents = new Set<string>();
    readonly #deferred: Deferred[] = [];
    /** Each placed node's sibling order, for the deferred ones placed later. */
    readonly #orders = new WeakMap<LineageNode, PriorityRecency>();
    /** Listing order across the whole tree: the later listed wins a tie. */
    #listed = 0;
    /** Past the caps: work that can be stopped, and other work that needs someone. */
    readonly #stoppable: Spec[] = [];
    readonly #needsSomeone: Spec[] = [];
    overflow: LineageNode[] = [];
    overflowTruncated = false;
    readonly counts = emptyCounts();
    truncated = false;

    constructor(scope: Scope, spine: readonly number[], groupRoot: boolean) {
        this.#scope = scope;
        this.#spine = new Set(spine);
        const receipts = new Map(
            [...scope.receiptsBySource.values()].flat().map((receipt) => [receipt.id, receipt]),
        );

        this.#receiptIds = new Set(receipts.keys());

        for (const [parent, children] of scope.receiptsByParent) {
            const target = receipts.get(parent)?.target;

            if (
                target !== undefined &&
                this.#spine.has(target) &&
                children.some((child) => this.#spine.has(child.target))
            ) {
                this.#spineParents.add(parent);
            }
        }

        this.#remainingSpine = spine.length + this.#spineParents.size + (groupRoot ? 1 : 0);
    }

    hostCandidates(root: Spec): number[] {
        const tree = this.build(root);
        // A running Host job can still appear in overflow, even below the depth cap.
        const candidates = new Set<number>();

        for (const id of this.#expanded) {
            if (this.#scope.byId.get(id)?.background) {
                candidates.add(id);
            }
        }

        const visit = (node: LineageNode) => {
            if (node.id !== undefined && this.#scope.byId.has(node.id)) {
                candidates.add(node.id);
            }

            node.children.forEach(visit);
        };

        visit(tree);

        return [...candidates].slice(0, MAX_LINEAGE_NODES);
    }

    build(spec: Spec): LineageNode {
        const root = this.#place(spec, 0)!;

        // Placing one may defer more: the list grows while it is read.
        for (let index = 0; index < this.#deferred.length; index++) {
            const { spec: each, parent, depth } = this.#deferred[index]!;

            if (this.#seen.has(this.#key(each.ref))) {
                continue;
            }

            if (parent === null) {
                this.#scan(each);
            } else {
                const built = this.#place(each, depth);

                if (built !== null) {
                    parent.children.push(built);
                    parent.children.sort((a, b) =>
                        comparePriorityRecency(this.#orderOf(a), this.#orderOf(b)),
                    );
                }
            }
        }

        // Stop first: rows that only need someone never take a stoppable task's place. Newest first in each.
        this.overflow = [...this.#newest(this.#stoppable), ...this.#newest(this.#needsSomeone)]
            .slice(0, MAX_OVERFLOW_ACTIVE)
            .map((each) => this.#node(each));
        this.overflowTruncated = this.#stoppable.length > MAX_OVERFLOW_ACTIVE;

        return root;
    }

    #orderOf(node: LineageNode): PriorityRecency {
        return this.#orders.get(node) ?? { rank: 2, recency: 0, index: 0 };
    }

    #newest(specs: readonly Spec[]): Spec[] {
        return specs
            .map((spec, index) => ({
                spec,
                order: { rank: 0, recency: this.#recency(spec.ref), index },
            }))
            .sort((a, b) => comparePriorityRecency(a.order, b.order))
            .map(({ spec }) => spec);
    }

    /** When this work last moved: a hand-off by its receipt or its chat, whichever is later. Visible sessions only. */
    #recency(ref: Ref): number {
        const updatedAt = (id: number) => this.#scope.byId.get(id)?.updatedAt ?? 0;

        switch (ref.kind) {
            case "session":
                return updatedAt(ref.id);
            case "subagent":
                return Math.max(ref.row.askedAt ?? 0, ref.row.answeredAt ?? 0);
            case "delegation":
                return Math.max(ref.receipt.at, updatedAt(ref.receipt.target));
            case "host":
                return ref.task.at;
            case "group":
                return 0;
        }
    }

    /** How the node will show it: its dot. */
    #state(ref: Ref): LineageNodeState {
        switch (ref.kind) {
            case "session": {
                const session = this.#scope.byId.get(ref.id);

                return session === undefined ? "idle" : liveStateOf(session);
            }

            case "subagent":
                return subagentState(ref.row);

            case "delegation": {
                const target = this.#scope.byId.get(ref.receipt.target);

                return target === undefined ? receiptState(ref.receipt) : liveStateOf(target);
            }

            case "host":
                return hostState(ref.task);
            case "group":
                return "idle";
        }
    }

    #key(ref: Ref): string {
        switch (ref.kind) {
            case "session":
                return `session:${ref.id}`;
            case "subagent":
                return `subagent:${Number(ref.row.conversationId)}`;
            case "delegation":
                return `delegation:${ref.receipt.id}`;
            case "host":
                return ref.task.hostSessionId !== undefined && ref.task.hostRunId !== undefined
                    ? `host:${ref.task.hostSessionId}:${ref.task.hostRunId}`
                    : `host:${ref.task.id}`;
            case "group":
                return `group:${ref.groupId}`;
        }
    }

    /** The conversation whose own children this node shows. */
    #conversation(ref: Ref): number | undefined {
        switch (ref.kind) {
            case "session":
                return ref.id;
            case "subagent":
                return Number(ref.row.conversationId);
            case "delegation":
                return ref.receipt.target;
            default:
                return undefined;
        }
    }

    #onSpine(ref: Ref): boolean {
        if (ref.kind === "group") {
            return true;
        }

        if (ref.kind === "delegation" && this.#spineParents.has(ref.receipt.id)) {
            return true;
        }

        const id = this.#conversation(ref);

        return id !== undefined && this.#spine.has(id) && !this.#expanded.has(id);
    }

    /** Work this person can stop from its row (`stopPath`). */
    #canStop(ref: Ref): boolean {
        return (
            (ref.kind === "delegation" && ref.receipt.canStop) ||
            (ref.kind === "subagent" && ref.row.busy)
        );
    }

    /** Work that can be stopped, or a conversation that needs someone. */
    #actionable(ref: Ref): boolean {
        switch (ref.kind) {
            case "session": {
                const session = this.#scope.byId.get(ref.id);
                const state = session === undefined ? "idle" : liveStateOf(session);

                return state === "waiting" || state === "working";
            }

            case "subagent":
                return (
                    ref.row.busy ||
                    ref.row.reporting === true ||
                    (ref.row.failed === true && ref.row.stopped !== true && ref.row.dealt !== true)
                );
            case "delegation":
                return ref.receipt.canStop;
            case "host":
                return ref.task.state === "Running";
            case "group":
                return false;
        }
    }

    #place(spec: Spec, depth: number): LineageNode | null {
        // A sibling's subtree may have shown it already, by another edge.
        if (this.#seen.has(this.#key(spec.ref))) {
            return null;
        }

        const onSpine = this.#onSpine(spec.ref);
        const reserve = onSpine ? 0 : this.#remainingSpine;

        if (depth > MAX_LINEAGE_DEPTH || this.#nodeCount + reserve >= MAX_LINEAGE_NODES) {
            this.truncated = true;
            this.#scan(spec);

            return null;
        }

        this.#seen.add(this.#key(spec.ref));
        this.#nodeCount++;

        if (onSpine && this.#remainingSpine > 0) {
            this.#remainingSpine--;
        }

        const node = this.#node(spec);
        const expand = this.#expand(spec.ref);

        if (spec.order !== undefined) {
            this.#orders.set(node, spec.order);
        }

        if (!expand && spec.ref.kind === "delegation") {
            node.reusedTarget = true;
        }

        const { specs, deferred } = this.#children(spec.ref, expand);

        for (const each of deferred) {
            this.#deferred.push({ spec: each, parent: node, depth: depth + 1 });
        }

        for (const child of specs) {
            const built = this.#place(child, depth + 1);

            if (built !== null) {
                node.children.push(built);
            }
        }

        return node;
    }

    /** Whether this node lists its conversation's own children: only the first node for that conversation does. */
    #expand(ref: Ref): boolean {
        const id = this.#conversation(ref);

        if (id === undefined) {
            return true;
        }

        if (this.#expanded.has(id)) {
            return false;
        }

        this.#expanded.add(id);

        return true;
    }

    /**
     * Past the caps: walk everything still reachable from here, from memory, and keep work that can still be stopped
     * (all of it) and other work that needs someone (enough to fill the list). Nothing past the caps is ever cut short.
     */
    #scan(start: Spec): void {
        const queue = [start];

        for (let index = 0; index < queue.length; index++) {
            const spec = queue[index]!;
            const key = this.#key(spec.ref);

            if (this.#seen.has(key)) {
                continue;
            }

            this.#seen.add(key);

            if (this.#canStop(spec.ref)) {
                this.#stoppable.push(spec);
            } else if (
                this.#needsSomeone.length < MAX_OVERFLOW_ACTIVE &&
                this.#actionable(spec.ref)
            ) {
                this.#needsSomeone.push(spec);
            }

            const { specs, deferred } = this.#children(spec.ref, this.#expand(spec.ref));

            queue.push(...specs);

            for (const each of deferred) {
                this.#deferred.push({ spec: each, parent: null, depth: 0 });
            }
        }
    }

    #keepSession(session: VisibleSession): boolean {
        const onSpine = this.#spine.has(session.id);

        return (
            (session.archived !== true || onSpine) && (this.#scope.groupId === undefined || onSpine)
        );
    }

    #keepReceipt(receipt: OwnerReceipt): boolean {
        const target = this.#scope.byId.get(receipt.target);

        return target?.archived !== true || receipt.canStop || this.#spine.has(receipt.target);
    }

    #attachHostTasks(ref: Ref, id: number | undefined, specs: Spec[], deferred: Spec[]): void {
        if (ref.kind === "group") {
            for (const task of ref.hostTasks) {
                specs.push({ ref: { kind: "host", task }, edge: "host" });
            }

            return;
        }

        const { hostTasksBySession, hostTasksByReceipt } = this.#scope;

        if (id !== undefined) {
            for (const entry of hostTasksBySession.get(id) ?? []) {
                const spec: Spec = { ref: { kind: "host", task: entry.task }, edge: "host" };

                if (ref.kind === "session") {
                    const defer =
                        entry.delegationId !== undefined &&
                        this.#receiptIds.has(entry.delegationId);

                    (defer ? deferred : specs).push(spec);
                } else if (entry.delegationId === undefined) {
                    specs.push(spec);
                }
            }
        }

        if (ref.kind === "delegation") {
            for (const entry of hostTasksByReceipt.get(ref.receipt.id) ?? []) {
                specs.push({ ref: { kind: "host", task: entry.task }, edge: "host" });
            }
        }
    }

    /**
     * A node's children: its conversation's own (forks, links, the receipts it handed on, its subagents) when `expand`,
     * and, for a receipt, always those handed on under that receipt (`Receipt.parent`), as Stop reaches them. A receipt
     * its chat handed on under another receipt is `deferred`: it nests under that one, or here when that one never
     * shows.
     */
    #children(ref: Ref, expand: boolean): { specs: Spec[]; deferred: Spec[] } {
        const { app, user, forkChildren, linkedChildren, receiptsBySource, receiptsByParent } =
            this.#scope;
        const specs: Spec[] = [];
        const deferred: Spec[] = [];
        const own = ref.kind === "delegation" ? ref.receipt.id : undefined;

        const delegation = (receipt: OwnerReceipt) => {
            if (this.#keepReceipt(receipt)) {
                specs.push({ ref: { kind: "delegation", receipt }, edge: "delegation" });
            }
        };

        // Listed by its chat: a receipt with another receipt as its parent waits for that one.
        const handedOn = (receipt: OwnerReceipt) => {
            if (
                receipt.parent !== undefined &&
                receipt.parent !== own &&
                this.#receiptIds.has(receipt.parent)
            ) {
                if (this.#keepReceipt(receipt)) {
                    deferred.push({ ref: { kind: "delegation", receipt }, edge: "delegation" });
                }
            } else {
                delegation(receipt);
            }
        };

        const subagents = (parent: number, botName?: string) => {
            for (const row of app.subagentChildrenOf(user, parent as unknown as ConversationId)) {
                specs.push({
                    ref: { kind: "subagent", row, ...(botName === undefined ? {} : { botName }) },
                    edge: "subagent",
                });
            }
        };

        if (ref.kind === "group") {
            const current = new Set(ref.rooms.map((room) => room.room));

            for (const room of ref.rooms) {
                (receiptsBySource.get(room.room) ?? []).forEach(handedOn);
                subagents(room.room, room.botName);
            }

            // Work a room the Group no longer has started stays stoppable here; that room is never shown.
            for (const [source, receipts] of receiptsBySource) {
                if (
                    !current.has(source) &&
                    app.sessionMeta(source as unknown as ConversationId)?.groupRoom?.groupId ===
                        ref.groupId
                ) {
                    receipts.filter((receipt) => receipt.canStop).forEach(handedOn);
                }
            }

            this.#attachHostTasks(ref, undefined, specs, deferred);
        } else {
            const id = expand ? this.#conversation(ref) : undefined;

            if (id !== undefined) {
                for (const child of forkChildren.get(id) ?? []) {
                    if (this.#keepSession(child)) {
                        specs.push({ ref: { kind: "session", id: child.id }, edge: "fork" });
                    }
                }

                for (const child of linkedChildren.get(id) ?? []) {
                    if (this.#keepSession(child)) {
                        specs.push({ ref: { kind: "session", id: child.id }, edge: "linked" });
                    }
                }

                (receiptsBySource.get(id) ?? []).forEach(handedOn);
                subagents(id);
            }

            // What was handed on under this receipt nests under it, even when another node shows its chat.
            if (ref.kind === "delegation") {
                (receiptsByParent.get(ref.receipt.id) ?? []).forEach(delegation);
            }

            this.#attachHostTasks(ref, id, specs, deferred);
        }

        const listed = new Set<string>();

        const fresh = (spec: Spec) => {
            const key = this.#key(spec.ref);

            if (this.#seen.has(key) || listed.has(key)) {
                return false;
            }

            listed.add(key);

            return true;
        };

        // Ranked now, while the spine is not yet expanded: once placed, a spine node would no longer read as one.
        const ordered = (spec: Spec): Spec => ({
            ...spec,
            order: {
                rank: this.#rank(spec.ref),
                recency: this.#recency(spec.ref),
                index: this.#listed++,
            },
        });

        return {
            specs: specs
                .filter(fresh)
                .map(ordered)
                .sort((a, b) => comparePriorityRecency(a.order!, b.order!)),
            deferred: deferred.filter(fresh).map(ordered),
        };
    }

    /** Spine first, then work going on or needing someone (as its dot shows), then history. */
    #rank(ref: Ref): number {
        if (this.#onSpine(ref)) {
            return 0;
        }

        return this.#actionable(ref) || this.#state(ref) !== "idle" ? 1 : 2;
    }

    #count(node: LineageNode): void {
        if (node.edge === "fork") {
            this.counts.forks++;
        } else if (node.edge === "linked") {
            this.counts.linked++;
        } else if (node.edge === "delegation") {
            this.counts.delegations++;
        } else if (node.edge === "subagent") {
            this.counts.subagents++;
        } else if (node.edge === "host") {
            this.counts.hosts++;
        }

        if (node.state !== "idle") {
            this.counts[node.state]++;
        }
    }

    #node(spec: Spec): LineageNode {
        const node = this.#fields(spec);
        const updatedAt = this.#recency(spec.ref);

        if (updatedAt > 0) {
            node.updatedAt = updatedAt;
        }

        this.#count(node);

        return node;
    }

    #sessionFields(session: VisibleSession, fallbackBot?: Bot) {
        return {
            id: session.id,
            ...(session.title === undefined ? {} : { title: session.title }),
            ...(session.naming === undefined ? {} : { naming: session.naming }),
            ...botIdentityOf(session, this.#scope.botById, fallbackBot),
            workerName: session.workerName,
            memory: session.memory,
            role: session.linkedFrom?.role,
            state: liveStateOf(session),
            ...(session.approval?.tool === undefined
                ? {}
                : { waitingLabel: `Approve ${session.approval.tool}` }),
            ...(session.failed === true ? { failed: true as const } : {}),
            ...(session.routine === undefined ? {} : { routine: session.routine }),
            ...(session.routineKind === undefined ? {} : { routineKind: session.routineKind }),
            ...(session.archived === true ? { archived: true as const } : {}),
        };
    }

    #fields({ ref, edge }: Spec): LineageNode {
        const nodeKey = this.#key(ref);

        switch (ref.kind) {
            case "session":
                return {
                    nodeKey,
                    ...this.#sessionFields(this.#scope.byId.get(ref.id)!),
                    edge,
                    children: [],
                };

            case "subagent": {
                const { conversationId, ...subagent } = ref.row;
                // The owner's alone, like a receipt's: opening the chat does not open this projection.
                const preview = this.#scope.ownerView ? safeBriefPreview(ref.row.asked) : undefined;

                return {
                    id: Number(conversationId),
                    nodeKey,
                    title: ref.row.name,
                    workerName: subagent.workerName,
                    botId: subagent.botId,
                    botName: subagent.botName,
                    memory: subagent.memory,
                    role: subagent.role,
                    edge,
                    state: subagentState(ref.row),
                    ...(ref.row.busy ? { stopPath: `c/${Number(conversationId)}/abort` } : {}),
                    ...(ref.row.askedAt === undefined ? {} : { at: ref.row.askedAt }),
                    ...(preview === undefined ? {} : { preview }),
                    ...(ref.botName === undefined ? {} : { senderBotName: ref.botName }),
                    subagent,
                    children: [],
                };
            }

            case "delegation":
                return this.#delegation(ref.receipt, nodeKey);

            case "host": {
                const { task } = ref;

                return {
                    nodeKey,
                    title: task.name,
                    ...(task.botId === undefined ? {} : { botId: task.botId }),
                    edge: "host",
                    state: hostState(task),
                    taskState: task.state,
                    place: task.place,
                    folder: task.folder,
                    at: task.at,
                    ...(task.preview === undefined ? {} : { preview: task.preview }),
                    ...(task.hostSessionId === undefined
                        ? {}
                        : { hostSessionId: task.hostSessionId }),
                    ...(task.hostRunId === undefined ? {} : { hostRunId: task.hostRunId }),
                    children: [],
                };
            }

            case "group":
                return {
                    nodeKey,
                    groupId: ref.groupId,
                    title: ref.name,
                    edge: "group",
                    state: "idle",
                    children: [],
                };
        }
    }

    #delegation(receipt: OwnerReceipt, nodeKey: string): LineageNode {
        const target = this.#scope.byId.get(receipt.target);
        const bot = { id: receipt.route.bot, name: receipt.route.name };
        // A pruned or hidden chat is never a link: the receipt still shows how its work stands.
        const shown = target
            ? this.#sessionFields(target, bot)
            : {
                  botId: bot.id,
                  botName: bot.name,
                  state: receiptState(receipt),
                  unavailable: true as const,
              };

        return {
            nodeKey,
            ...shown,
            edge: "delegation",
            delegationId: receipt.id,
            taskState: receipt.state,
            ...(receipt.canStop
                ? { stopPath: `delegations/${encodeURIComponent(receipt.id)}/stop` }
                : {}),
            place: receipt.place,
            folder: receipt.folder,
            at: receipt.at,
            ...(receipt.preview === undefined ? {} : { preview: receipt.preview }),
            ...(receipt.sender === undefined ? {} : { senderBotName: receipt.sender.name }),
            ...(receipt.outcome === undefined ? {} : { outcome: receipt.outcome }),
            ...(receipt.reviewPending === true ? { reviewPending: true as const } : {}),
            ...(receipt.reviewReason === undefined ? {} : { reviewReason: receipt.reviewReason }),
            ...(receipt.groupId === undefined ? {} : { groupId: receipt.groupId }),
            children: [],
        };
    }
}

async function receiptsFor(app: NadiApp, user: User): Promise<OwnerReceipt[]> {
    if (!isUnscopedOwner(app, user)) {
        return [];
    }

    return ownerReceipts((await app.harness.snapshot(DelegationsDoc, context))?.items ?? {});
}

function groupRootOf(app: NadiApp, user: User, groupId: string, snapshot: GroupRoot): Spec {
    // A room counts only while it is still the Group's current room for this person.
    const rooms = snapshot.rooms.filter((room) =>
        app.canOpen(user, room.room as unknown as ConversationId),
    );

    return { ref: { kind: "group", ...snapshot, groupId, rooms }, edge: "group" };
}

function flags(builder: TreeBuilder, hiddenParent: boolean, truncated: boolean) {
    return {
        ...(hiddenParent ? { hiddenParent: true as const } : {}),
        ...(truncated || builder.truncated ? { truncated: true as const } : {}),
        ...(builder.overflow.length === 0 ? {} : { overflowActive: builder.overflow }),
        ...(builder.overflowTruncated ? { overflowTruncated: true as const } : {}),
        counts: builder.counts,
    };
}

/** Use the same spine reservations, depth and sibling priorities as the final tree. */
function hostCandidates(scope: Scope, spine: readonly number[], groupRoot?: Spec): number[] {
    const seed = spine.at(-1)!;

    if (!scope.ownerView || (groupRoot === undefined && !scope.byId.has(seed))) {
        return [];
    }

    const builder = new TreeBuilder(scope, spine, groupRoot !== undefined);

    return builder.hostCandidates(
        groupRoot ?? { ref: { kind: "session", id: seed }, edge: "root" },
    );
}

async function hostTaskSnapshotsFor(
    app: NadiApp,
    ids: readonly number[],
): Promise<HostTaskSnapshots> {
    if (ids.length === 0) {
        return new Map();
    }

    const pairs = await Promise.all(
        ids.map(async (convId) => {
            const doc = await app.harness.snapshot(
                BackgroundDoc,
                convId as unknown as ConversationId,
                context,
            );

            return [convId, Object.values(doc?.items ?? {})] as const;
        }),
    );

    return new Map(pairs);
}

export async function getSessionLineage(
    app: NadiApp,
    user: User,
    id: ConversationId,
): Promise<LineageResponse> {
    requireOpen(app, user, id);

    const currentId = Number(id);
    const receipts = await receiptsFor(app, user);
    let scope = scopeOf(app, user, receipts);
    let spine = spineOf(scope, currentId);
    let group: GroupRoot | undefined;

    if (spine.room !== undefined) {
        const room = spine.room;
        const owner = await app.groups.groupRoomOwner(room);
        const snapshot =
            owner === undefined ? undefined : await app.groups.lineageSnapshot(owner.groupId);

        // Checked again after the reads: the Group, its rooms, or this person's access may have changed meanwhile.
        requireOpen(app, user, id);
        scope = scopeOf(app, user, receipts);
        spine = spineOf(scope, currentId);

        if (
            owner !== undefined &&
            snapshot !== undefined &&
            spine.room === room &&
            snapshot.rooms.some((each) => each.room === room)
        ) {
            group = { groupId: owner.groupId, ...snapshot };
        } else if (spine.room !== undefined) {
            spine = { ...spine, room: undefined, hiddenParent: true };
        }
    }

    requireOpen(app, user, id);

    if (group !== undefined) {
        const preScope = scopeOf(app, user, receipts, group.groupId);
        const candidateIds = hostCandidates(
            preScope,
            spine.ids,
            groupRootOf(app, user, group.groupId, group),
        );
        const hostSnapshots = await hostTaskSnapshotsFor(app, candidateIds);

        requireOpen(app, user, id);
        const groupScope = scopeOf(app, user, receipts, group.groupId, hostSnapshots);
        const builder = new TreeBuilder(groupScope, spine.ids, true);
        const root = builder.build(groupRootOf(app, user, group.groupId, group));

        return { currentId, root, ...flags(builder, false, spine.truncated) };
    }

    const candidateIds = hostCandidates(scope, spine.ids);

    if (candidateIds.length > 0) {
        const hostSnapshots = await hostTaskSnapshotsFor(app, candidateIds);

        requireOpen(app, user, id);
        scope = scopeOf(app, user, receipts, undefined, hostSnapshots);
        spine = spineOf(scope, currentId);
    }

    const topId = spine.ids.at(-1)!;
    const top = scope.byId.has(topId)
        ? ({ kind: "session", id: topId } as const)
        : subagentRef(app, user, topId);

    if (top === undefined) {
        // Group rooms and unlisted sessions still return a minimal safe single-node response when readable.
        const meta = app.sessionMeta(id);

        return {
            currentId,
            root: {
                id: currentId,
                nodeKey: `session:${currentId}`,
                ...(meta?.title === undefined ? {} : { title: meta.title }),
                edge: "root",
                state: "idle",
                children: [],
            },
            // A subagent whose parent this person may not open says so; a room or unlisted session never did.
            ...(app.parentOf(id) === undefined ? {} : { hiddenParent: true as const }),
            counts: emptyCounts(),
        };
    }

    const builder = new TreeBuilder(scope, spine.ids, false);
    const root = builder.build({ ref: top, edge: "root" });

    return { currentId, root, ...flags(builder, spine.hiddenParent, spine.truncated) };
}

/** A subagent at the top of the spine, from its parent's row, when this person may open both. */
function subagentRef(app: NadiApp, user: User, id: number): Ref | undefined {
    const parent = app.subagentParentOf(user, id as unknown as ConversationId);
    const row =
        parent === undefined
            ? undefined
            : app
                  .subagentChildrenOf(user, parent)
                  .find((each) => Number(each.conversationId) === id);

    return row === undefined ? undefined : { kind: "subagent", row };
}

/**
 * A Group's tasks as one tree, for the unscoped owner only: the hand-offs its rooms started and what those handed on,
 * its rooms' subagents, and its Host runs. Its rooms themselves are never nodes.
 */
export async function getGroupLineage(
    app: NadiApp,
    user: User,
    groupId: string,
): Promise<GroupLineageResponse> {
    if (!isUnscopedOwner(app, user)) {
        throw new HttpError(403, "Only the owner has group threads.");
    }

    const receipts = await receiptsFor(app, user);
    const snapshot = await app.groups.lineageSnapshot(groupId);

    // Checked again after the reads.
    if (!isUnscopedOwner(app, user)) {
        throw new HttpError(403, "Only the owner has group threads.");
    }

    if (snapshot === undefined) {
        throw new HttpError(404, "No such group.");
    }

    const preScope = scopeOf(app, user, receipts, groupId);
    const candidateIds = hostCandidates(
        preScope,
        [],
        groupRootOf(app, user, groupId, { groupId, ...snapshot }),
    );
    const hostSnapshots = await hostTaskSnapshotsFor(app, candidateIds);

    if (!isUnscopedOwner(app, user)) {
        throw new HttpError(403, "Only the owner has group threads.");
    }

    const scope = scopeOf(app, user, receipts, groupId, hostSnapshots);
    const builder = new TreeBuilder(scope, [], true);
    const root = builder.build(groupRootOf(app, user, groupId, { groupId, ...snapshot }));

    return { groupId, root, ...flags(builder, false, false) };
}
