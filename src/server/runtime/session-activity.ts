import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    type AgentState,
    type Conversation,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import {
    type BackgroundTask,
    type ChatMessage,
    RunFailureDoc,
    chatIsArchived,
    type SessionMeta,
    SessionsDoc,
    type SubagentRecord,
} from "../storage/docs.ts";
import { describe, HttpError } from "./errors.ts";
import type { ApprovalRequest } from "../extension-runtime/host.ts";
import { CHAT_SEARCH_TOOL } from "../nadi/context/chat-search.ts";
import { admitWithColdResume } from "../nadi/context/cold-resume.ts";
import { type Client, reportingOf, type Room, subagentView } from "../sessions/room.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { NadiApp } from "../app.ts";
import type { AccessUploads } from "./access-uploads.ts";

const context = BACKGROUND_CONTEXT;

/** The most failed subagents a session's row names: the list goes to every tab. Dismiss deals with all of them. */
const FAILED_AGENTS = 5;

/** A conversation's subagents document, as far as the app reads it. */
export type SubagentsValue = {
    agents?: Record<string, SubagentRecord>;
    outbox?: readonly { name: string }[];
    sending?: { reports: readonly { name: string }[] };
};

type SubagentsOf = { agents: Record<string, SubagentRecord>; reporting: Set<string> };

/** One subagent as its parent's subagents bar shows it. */
export type SubagentRow = ReturnType<typeof subagentView> & ReturnType<NadiApp["subagentIdentity"]>;

/** One subagent on the subagents board: the subagents bar's view, the session it works in, and the call it waits on. */
export type SubagentEntry = ReturnType<typeof subagentView> & {
    id: number;
    waiting?: true;
    approval?: { tool: string; subject: string };
};

/** A Scratch's view: the chat it started from, when, and whether a tool may have changed things since. */
function scratchInfo(meta: SessionMeta | undefined) {
    return meta?.scratch === undefined
        ? {}
        : {
              scratch: {
                  of: meta.scratch.of,
                  // The last entry it copied: what comes after is its own.
                  upTo: meta.scratch.at,
                  at: meta.createdAt,
                  effects: meta.scratch.effects === true,
              },
          };
}

/** Where a subagent is. Waiting for an approval comes before working: it is working, held up. */
export type SubagentState = "waiting" | "working" | "failed" | "stopped" | "done";

export function subagentState(entry: SubagentEntry): SubagentState {
    if (entry.waiting === true) {
        return "waiting";
    }

    if (entry.busy) {
        return "working";
    }

    return entry.stopped === true ? "stopped" : entry.failed === true ? "failed" : "done";
}

/**
 * On the subagents board, a session's finished subagents (done, stopped, or failed and dealt with) past this many, the
 * oldest, are left out: the session list counts them, and the board says how many more there are. Those that work,
 * wait, failed with nobody dealing with it yet, or have a report on its way always show.
 */
const BOARD_FINISHED = 24;

/** A session's subagents as the board gets them: all but its oldest finished ones past `BOARD_FINISHED`. */
function forBoard(entries: readonly SubagentEntry[]): SubagentEntry[] {
    const finished = (entry: SubagentEntry) =>
        entry.reporting !== true &&
        (["done", "stopped"].includes(subagentState(entry)) ||
            (subagentState(entry) === "failed" && entry.dealt === true));
    const done = entries.filter(finished);

    if (done.length <= BOARD_FINISHED) {
        return [...entries];
    }

    const when = (entry: SubagentEntry) => entry.answeredAt ?? entry.askedAt ?? 0;
    const kept = new Set(done.sort((a, b) => when(b) - when(a)).slice(0, BOARD_FINISHED));

    return entries.filter((entry) => !finished(entry) || kept.has(entry));
}

/**
 * A session's failed subagents that nobody dealt with, newest first: what the list's Dismiss needs (the failure is
 * named by when it failed, as `dismissSubagent` takes it). Stopped ones did not fail, and the rest are dealt with.
 */
export function failedSubagents(
    entries: readonly SubagentEntry[],
    most = FAILED_AGENTS,
): { name: string; conversationId: number; at: number }[] {
    return entries
        .filter((entry) => subagentState(entry) === "failed" && entry.dealt !== true)
        .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
        .slice(0, most)
        .map((entry) => ({
            name: entry.name,
            conversationId: Number(entry.conversationId),
            at: entry.answeredAt ?? 0,
        }));
}

type SessionActivityHost = {
    connections: ClientConnections;
    access: AccessUploads;
    pendingProfile: (id: number) => boolean;
    scheduleSessions: () => void;
};

export class SessionActivity {
    readonly #app: NadiApp;
    readonly #host: SessionActivityHost;
    readonly #busy = new Set<ConversationId>();
    /** When each conversation's last run ended, since this server started: peek tiles show sessions done since a look. */
    readonly #runEnds = new Map<ConversationId, number>();
    /**
     * Sessions whose last run ended because the model or provider failed (not stopped by someone): the session list marks
     * them until their next run starts. Kept in `RunFailureDoc` too, so a restart reads them back (`#recoverFailure`).
     */
    readonly #failed = new Map<ConversationId, string>();
    /** Owner-only failure reason from the last script-only routine run; kept separate from model `RunFailureDoc`. */
    readonly #scriptFailed = new Map<ConversationId, string>();
    readonly #agents = new Map<ConversationId, AgentState>();

    /** The newest chat message (not activity) of each conversation, for unread dots in the session list. */
    readonly #lastChat = new Map<string, { at: number; userId: string }>();
    /** Subagent conversation → the conversation that spawned it. */
    readonly #parents = new Map<ConversationId, ConversationId>();
    /** Each conversation's subagents, and those with a report on its way to it: for the board and the session list. */
    readonly #subagents = new Map<ConversationId, SubagentsOf>();
    /** Each conversation's running background commands, for the session list and top bar. */
    readonly #background = new Map<ConversationId, number>();

    constructor(app: NadiApp, host: SessionActivityHost) {
        this.#app = app;
        this.#host = host;
    }

    get agents(): ReadonlyMap<ConversationId, AgentState> {
        return this.#agents;
    }

    lastChat(id: string) {
        return this.#lastChat.get(id);
    }

    backgroundCount(id: ConversationId) {
        return this.#background.get(id);
    }

    /** Conversations with a starting or running background command. */
    backgroundConversations(): ConversationId[] {
        return [...this.#background.keys()];
    }

    scriptFailure(id: ConversationId) {
        return this.#scriptFailed.get(id);
    }

    noteAgent(id: ConversationId, agent: AgentState) {
        this.#agents.set(id, agent);
    }

    restoreBusy(id: ConversationId) {
        this.#busy.add(id);
    }

    noteBusyChanged(id: ConversationId, busy: boolean, now: number) {
        if (!busy) {
            this.#busy.delete(id);

            return;
        }

        this.#busy.add(id);

        // A new run starts over: whether it fails is its own to say.
        if (this.#failed.delete(id)) {
            this.storeRunFailure(id, undefined);
        }

        if (this.#app.sessionMeta(id) !== undefined) {
            this.#movedUp(id, now);
        }
    }

    restoreFailure(id: ConversationId, text: string, endedAt: number) {
        this.#failed.set(id, text);
        this.#runEnds.set(id, endedAt);
    }

    recordFailure(id: ConversationId, text: string, at: number) {
        this.#failed.set(id, text);
        this.storeRunFailure(id, { text, at });
    }

    failure(id: ConversationId) {
        return this.#failed.get(id);
    }

    /** Keep or clear a session's failure line, so the next process still knows. A commit listener may not commit. */
    storeRunFailure(id: ConversationId, failure: { text: string; at: number } | undefined): void {
        setImmediate(() => {
            this.#app.harness
                .commit(async (tx) => {
                    const doc = await tx.doc(RunFailureDoc, id);

                    if (failure === undefined) {
                        delete doc.text;
                        delete doc.at;
                    } else {
                        doc.text = failure.text;
                        doc.at = failure.at;
                    }
                }, context)
                .catch((error: unknown) =>
                    this.#app.log(`run failure not kept: ${describe(error)}`),
                );
        });
    }

    /**
     * Pi started work in session `id` at `at`: it moves up the list, as a message sent there does, whatever started it
     * (a scheduled message, a subagent's report, a message sent again after a restart). One moved up since `at` (a
     * message through `Commands.submit` moves it too) is left as it is. A commit listener may not commit, so this commits
     * after it.
     */
    #movedUp(
        id: ConversationId,
        at: number,
        options?: { bumpUpdated?: boolean; recordEnded?: boolean },
    ): void {
        const bumpUpdated = options?.bumpUpdated ?? true;
        const recordEnded = options?.recordEnded ?? false;

        setImmediate(() => {
            this.#app.harness
                .commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta === undefined) {
                        return;
                    }

                    if (bumpUpdated && meta.updatedAt < at) {
                        meta.updatedAt = Date.now();
                    }

                    if (recordEnded && (meta.lastEndedAt ?? 0) < at) {
                        meta.lastEndedAt = at;
                    }
                }, context)
                .catch((error: unknown) =>
                    this.#app.log(`session not moved up: ${describe(error)}`),
                );
        });
    }

    /** The conversation that spawned a subagent's; undefined for any other conversation. */
    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#parents.get(id);
    }

    /** The session a conversation belongs to: itself, or the session its subagent chain started from. */
    rootOf(id: ConversationId): ConversationId {
        let current = id;

        for (let depth = 0; depth < 32; depth++) {
            const parent = this.#parents.get(current);

            if (parent === undefined) {
                return current;
            }

            current = parent;
        }

        return current;
    }

    noteChat(id: ConversationId, messages: readonly ChatMessage[] | undefined): boolean {
        const last = messages?.findLast((message) => message.kind !== "event");
        const key = String(id);
        const before = this.#lastChat.get(key);

        if (last === undefined) {
            return this.#lastChat.delete(key);
        }

        if (before?.at === last.at && before.userId === last.userId) {
            return false;
        }

        this.#lastChat.set(key, { at: last.at, userId: last.userId });

        return true;
    }

    noteSubagents(id: ConversationId, doc: SubagentsValue | null | undefined): void {
        const agents = doc?.agents ?? {};
        let changedParent = false;

        for (const record of Object.values(agents)) {
            if (this.#parents.get(record.conversationId) !== id) {
                this.#parents.set(record.conversationId, id);
                changedParent = true;
            }
        }

        if (changedParent) {
            this.#app.spend.reindexCosts();
        }

        const had = this.#subagents.has(id);

        if (Object.keys(agents).length === 0) {
            this.#subagents.delete(id);
        } else {
            this.#subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
        }

        // A Group room's subagents show in its Group's tasks and lineage: its open tabs read them again.
        const groupRoom = this.#app.sessionMeta(this.#app.rootOf(id))?.groupRoom;

        if (groupRoom !== undefined && (had || this.#subagents.has(id))) {
            this.#app.groups.notifyChanged(groupRoom.groupId);
        }
    }

    noteBackground(
        id: ConversationId,
        doc: { items: Record<string, BackgroundTask> } | null | undefined,
    ): boolean {
        const running = Object.values(doc?.items ?? {}).filter(
            (item) => item.status === "running" || item.status === "starting",
        ).length;

        if (running === (this.#background.get(id) ?? 0)) {
            return false;
        }

        const groups = new Set<string>();

        for (const item of Object.values(doc?.items ?? {})) {
            const scope = item.antigravity?.scope;

            if (scope?.kind === "group") {
                groups.add(scope.groupId);
            }
        }

        for (const group of groups) {
            this.#app.groups.notifyChanged(group);
        }

        if (running === 0) {
            this.#background.delete(id);
        } else {
            this.#background.set(id, running);
        }

        return true;
    }

    /** Folder holding one session's background logs and exit files, created with mode 0700 when requested. */
    backgroundFolder(id: ConversationId, create = false): string | undefined {
        if (this.#app.isDeleted(id)) {
            return undefined;
        }

        const meta = this.#app.sessionMeta(id);

        if (meta === undefined || this.#app.parentOf(id) !== undefined) {
            return undefined;
        }

        const name = String(id);

        if (!/^[1-9]\d*$/.test(name)) {
            return undefined;
        }

        const folder = join(this.#app.dataDir, "background", name);

        if (create) {
            mkdirSync(folder, { recursive: true, mode: 0o700 });
        }

        return folder;
    }

    /**
     * Every subagent, by the session it works in (its parent's, or the session its parent's chain started from), as the
     * subagents board shows it: the subagents bar's view, with the session and the call it waits on, if any.
     */
    subagentsBySession(): Map<string, SubagentEntry[]> {
        const asks = new Map<ConversationId, ApprovalRequest>();

        for (const approval of this.#app.approvals.all()) {
            if (!asks.has(approval.conversationId)) {
                asks.set(approval.conversationId, approval);
            }
        }

        const sessions = new Map<string, SubagentEntry[]>();

        for (const [parent, { agents, reporting }] of this.#subagents) {
            const session = String(this.#app.rootOf(parent));

            if (this.#app.sessionCatalogue()[session] === undefined) {
                continue;
            }

            const list = sessions.get(session) ?? [];

            for (const [name, record] of Object.entries(agents)) {
                const ask = asks.get(record.conversationId);

                list.push({
                    id: Number(session),
                    ...subagentView(
                        name,
                        record,
                        this.#busy.has(record.conversationId),
                        reporting.has(name),
                        this.#app.subagentModel(record.conversationId),
                    ),
                    ...(ask === undefined
                        ? {}
                        : {
                              waiting: true,
                              approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                          }),
                });
            }

            sessions.set(session, list);
        }

        return sessions;
    }

    /** A session's failed subagents that nobody dealt with, every one, newest first: for Dismiss on its row. */
    failedSubagentsOf(session: ConversationId): { conversationId: number; at: number }[] {
        return failedSubagents(this.subagentsBySession().get(String(session)) ?? [], Infinity);
    }

    /**
     * Every subagent in the sessions this person can see, for the subagents board, but a session's oldest finished ones
     * past `BOARD_FINISHED`. Archived sessions are left out, unless one of their subagents works or waits there.
     */
    subagents(user?: User): SubagentEntry[] {
        const all: SubagentEntry[] = [];

        for (const [id, list] of this.subagentsBySession()) {
            const session = Number(id) as unknown as ConversationId;

            if (this.#app.scratch.contains(session)) {
                continue;
            }

            if (
                user === undefined
                    ? this.#app.sessionCatalogue()[id]?.groupRoom !== undefined &&
                      !this.#host.access.groupRooms.has(id)
                    : !this.#app.canOpen(user, session)
            ) {
                continue;
            }

            if (
                chatIsArchived(this.#app.sessionCatalogue()[id]) &&
                !list.some((entry) => entry.busy)
            ) {
                continue;
            }

            all.push(...forBoard(list));
        }

        return all;
    }

    /**
     * A tab opened or closed the subagents board: while open, it gets every subagent with each session list. A request
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        for (const client of this.#app.clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.boardSeq ?? -Infinity)) {
                    continue;
                }

                client.boardSeq = seq;
            }

            client.board = on;
            client.boardSent = undefined;

            if (on) {
                this.sendBoard(client, this.#app.subagents(client.user));
            }
        }
    }

    /** Send a tab's board its subagents, unless they are what it last got. */
    sendBoard(client: Client, entries: SubagentEntry[]): void {
        const json = JSON.stringify(entries);

        if (json !== client.boardSent) {
            client.boardSent = json;
            client.send("subagents", entries);
        }
    }

    room(id: ConversationId) {
        return this.#host.connections.room(id);
    }

    openRoom(id: ConversationId) {
        return this.#host.connections.openRoom(id);
    }

    releaseRoom(room: Room) {
        return this.#host.connections.releaseRoom(room);
    }

    /**
     * A conversation's subagents as its subagents bar shows them, for a person who may open it; none otherwise. Read
     * from memory only: lineage never opens a room for them.
     */
    subagentChildrenOf(user: User, parent: ConversationId): SubagentRow[] {
        const of = this.#subagents.get(parent);

        if (of === undefined || !this.#app.canOpen(user, parent)) {
            return [];
        }

        return Object.entries(of.agents)
            .filter(([, record]) => this.#app.canOpen(user, record.conversationId))
            .map(([name, record]) => ({
                ...subagentView(
                    name,
                    record,
                    this.#busy.has(record.conversationId),
                    of.reporting.has(name),
                    this.#app.subagentModel(record.conversationId),
                ),
                ...this.#app.subagentIdentity(user, name, record),
            }));
    }

    /** The conversation that spawned a subagent, when this person may open both; undefined otherwise. */
    subagentParentOf(user: User, child: ConversationId): ConversationId | undefined {
        const parent = this.#parents.get(child);

        return parent !== undefined &&
            this.#app.canOpen(user, child) &&
            this.#app.canOpen(user, parent)
            ? parent
            : undefined;
    }

    /** The id of the model a conversation runs on, as the session list gives it. */
    modelIdOf(id: ConversationId): string | undefined {
        return this.#agents.get(id)?.model?.modelId;
    }

    isBusy(id: ConversationId): boolean {
        return this.#busy.has(id);
    }

    /**
     * Why the session's last run failed, while it is idle after it: also a failure that left no failed answer, such as
     * a compaction that could not be written (Pi Pocket be7d9853). Undefined once a run starts again.
     */
    runFailure(id: ConversationId): string | undefined {
        return this.#busy.has(id) ? undefined : this.#failed.get(id);
    }

    /** The conversations with a run going. */
    busyConversations(): ConversationId[] {
        return [...this.#busy];
    }

    /** When a session's last run ended (hydrated from persisted `lastEndedAt` across restarts). */
    endedAt(id: ConversationId): number | undefined {
        return this.#runEnds.get(id) ?? this.#app.sessionMeta(id)?.lastEndedAt;
    }

    /**
     * Project transient owner-only script-only routine activity into session lists without touching
     * model-run `isBusy()` or bumping `updatedAt` before a non-silent outcome is known.
     */
    noteScriptBusyChanged(id: ConversationId, _active: boolean): void {
        const meta = this.#app.sessionMeta(id);

        if (meta === undefined || chatIsArchived(meta)) {
            return;
        }

        this.#host.scheduleSessions();
    }

    noteModelRunEnded(id: ConversationId, at: number, failure: string | undefined): void {
        if (failure === undefined) {
            this.#scriptFailed.delete(id);
        }

        const unread = () => {
            this.#runEnds.set(id, at);
            this.#movedUp(id, at, { bumpUpdated: false, recordEnded: true });
        };

        // A routine run settled quietly ends without an unread mark; whether it did is read once it is stored (SP-06).
        if (this.#app.sessionMeta(id)?.routineQuiet !== undefined) {
            this.#app.schedules.quietEnded(id, failure, unread);
        } else {
            unread();
        }
    }

    /**
     * Record completion of a non-silent script-only routine so the sidebar shows `finishedUnseen` unread
     * (and owner-only script failure state on error) without mutating model `#failed` or `RunFailureDoc`.
     */
    noteScriptRunFinished(
        id: ConversationId,
        ran: { outcome: "delivered" | "silent" } | { outcome: "failed"; reason: string },
        at: number,
    ): void {
        if (ran.outcome === "silent") {
            return;
        }

        const meta = this.#app.sessionMeta(id);

        if (meta === undefined || chatIsArchived(meta)) {
            return;
        }

        this.#runEnds.set(id, at);
        this.#movedUp(id, at, { bumpUpdated: true, recordEnded: true });

        // Keep script failure state strictly in the owner-only `#scriptFailed` projection (never touch model RunFailureDoc).
        if (meta.routine !== undefined) {
            if (ran.outcome === "failed") {
                this.#scriptFailed.set(id, ran.reason);
            } else {
                this.#scriptFailed.delete(id);

                if (this.#failed.delete(id)) {
                    this.storeRunFailure(id, undefined);
                }
            }
        }

        this.#host.scheduleSessions();
    }

    async conversationTitle(id: ConversationId): Promise<string> {
        const meta = this.#app.sessionMeta(id);

        if (meta !== undefined) {
            return meta.title ?? "New session";
        }

        return `Conversation ${String(id)}`;
    }

    /** Whether a session's folder is in a git repository on this machine (never one placed on the Computer). */
    #inHostRepository(id: ConversationId, cwd: string): boolean {
        return this.#app.onHost(id) && this.#app.workspace.inRepository(cwd);
    }

    conversationInfo(room: Room) {
        const meta = this.#app.sessionMeta(room.id);
        const agent = (room.value?.docs["pi.agent"] ?? {}) as AgentState;
        const forkedFrom = meta?.forkedFrom;
        const root = this.#app.rootOf(room.id);
        const subagent = meta === undefined && room.parent !== undefined;
        // A subagent shows what it cost itself: the session's spend and limit are on the session (pi-pocket 56553718).
        const budget = subagent ? undefined : this.#app.sessionMeta(root)?.budget;

        return {
            id: room.id,
            kind:
                meta === undefined
                    ? room.parent === undefined
                        ? "conversation"
                        : "subagent"
                    : "session",
            title:
                meta?.title ??
                room.subagentName ??
                (meta === undefined ? `Conversation ${String(room.id)}` : "New session"),
            cwd: agent.cwd ?? meta?.cwd ?? this.#app.defaultCwd,
            archived: chatIsArchived(meta),
            ...(room.parent === undefined ? {} : { parent: room.parent }),
            // A subagent's session, at any depth: whose bot it works for, for its approval cards.
            ...(root === room.id ? {} : { root: Number(root) }),
            ...(room.subagentName === undefined ? {} : { subagentName: room.subagentName }),
            // Each browser finds the source's title in its own session list, so only people who can open it get a link.
            ...(forkedFrom === undefined ? {} : { forkedFrom }),
            // The session's spend with its subagents', and its limit, with what counts against it.
            spend: {
                spent: subagent
                    ? this.#app.spend.conversationSpent(room.id)
                    : budget === undefined
                      ? this.#app.spend.sessionSpent(root)
                      : this.#app.spend.budgetSpent(root),
                ...(budget === undefined ? {} : { budget }),
            },
            ...(meta?.worktree === undefined
                ? {}
                : {
                      worktree: {
                          branch: meta.worktree.branch,
                          source: meta.worktree.source,
                          release: meta.worktree.release,
                      },
                  }),
            ...scratchInfo(meta),
            // Whether a fork could get a worktree of its own.
            ...(meta === undefined
                ? {}
                : { inRepository: this.#inHostRepository(room.id, agent.cwd ?? meta.cwd) }),
        };
    }

    /** What a conversation runs with: its model, thinking level, folder, and instructions. */
    async agentState(id: ConversationId): Promise<AgentState | undefined> {
        return (
            this.#agents.get(id) ??
            ((await this.#app.harness.snapshot(AgentDoc, id, context)) as AgentState | undefined)
        );
    }

    /** A conversation's handle; unpublished reservations and tombstoned sessions are refused, and admissions fence inside `tx`. */
    async conversation(
        id: ConversationId,
        onColdResume?: (tx: Tx) => void | Promise<void>,
    ): Promise<Conversation> {
        if (this.#app.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        if (this.#host.pendingProfile(Number(id))) {
            throw new HttpError(404, "This session is not shared with you.");
        }

        const raw = await this.#app.harness.conversation(id, context);

        if (raw === undefined) {
            throw new HttpError(404, `Conversation ${String(id)} does not exist`);
        }

        const app = this.#app;

        const admit = async (tx: Tx, draft: Parameters<Conversation["admit"]>[1]) => {
            await app.assertNotDeletedInTx(tx, id);

            return admitWithColdResume(tx, raw, draft, {
                now: app.now(),
                idleMinutes: app.config.limit("coldResumeIdleMinutes"),
                minTokens: app.config.limit("coldResumeMinTokens"),
                excluded: app.isEvalConversation(id),
                deferred: app.config.deferredTools.includes(CHAT_SEARCH_TOOL),
                onCut: onColdResume,
            });
        };

        return new Proxy(raw, {
            get(target, prop) {
                if (prop === "submit") {
                    return async (draft: Parameters<Conversation["submit"]>[0], ctx: Context) => {
                        const submissionId = await app.harness.commit(
                            (tx) => admit(tx, draft),
                            ctx,
                        );

                        return (await app.harness.submission(submissionId, ctx))!;
                    };
                }

                if (prop === "admit") {
                    return admit;
                }

                const value = Reflect.get(target, prop, target);

                return typeof value === "function" ? value.bind(target) : value;
            },
        });
    }

    /** The folder a conversation works in. */
    cwdOf(id: ConversationId): string {
        return this.#agents.get(id)?.cwd ?? this.#app.sessionMeta(id)?.cwd ?? this.#app.defaultCwd;
    }
}
