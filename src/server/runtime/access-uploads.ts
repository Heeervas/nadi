import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type AgentState, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import { type RemovedSession, type SessionMeta, SessionsDoc, TurnsDoc } from "../storage/docs.ts";
import { HttpError } from "./errors.ts";
import type { ApprovalRequest } from "../extension-runtime/host.ts";
import { type Group, isGroupCard } from "../nadi/bots/coordination/groups.ts";
import { isDeletedInTx } from "../sessions/lifecycle/session-cleanup.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { NadiApp } from "../app.ts";

const context = BACKGROUND_CONTEXT;

export type SessionVisibility = { groupRoom?: true; reservedRoutineRun?: true };

export type GroupsValue = {
    groups: Record<string, Pick<Group, "name" | "members" | "rooms" | "round" | "parked">>;
};

/** A run reservation is internal until the scheduler commits its first input. */
export function isReservedRoutineRun(meta: SessionMeta): boolean {
    return meta.routineRun !== undefined && meta.routineRun.admitted !== true;
}

export function isUnscopedOwnerUser(user?: User): boolean {
    return user === undefined || (user.role === "owner" && user.sessions === undefined);
}

type AccessUploadsHost = {
    connections: ClientConnections;
    agents: () => ReadonlyMap<ConversationId, AgentState>;
    pendingProfile: (id: number) => boolean;
};

export class AccessUploads {
    readonly #app: NadiApp;
    readonly #host: AccessUploadsHost;
    /** Each Group's current internal room for a member, by room id, to its Group's name (`#groupsCommitted`). */
    #groupRooms = new Map<string, string>();
    /** Group rooms currently running an active or parked Group round (may show Group Secret cards). */
    #activeGroupRoundRooms = new Set<string>();
    #deleted: Record<string, RemovedSession> = {};
    #deletedIds = new Set<number>();
    readonly #activeUploads = new Map<
        number,
        Set<{ controller: AbortController; finished: Promise<void> }>
    >();

    constructor(app: NadiApp, host: AccessUploadsHost) {
        this.#app = app;
        this.#host = host;
    }

    get groupRooms(): ReadonlyMap<string, string> {
        return this.#groupRooms;
    }

    /** Group cards are enabled by default; when explicitly disabled or unbound, refuse before starting a wait. */
    checkGroupCard(request: ApprovalRequest): void {
        const { conversationId: id, tool } = request;
        const root = this.#app.rootOf(id);
        const binding = this.#app.sessionMeta(root)?.groupRoom;

        if (
            binding === undefined ||
            (this.#app.groups.cardsEnabled &&
                id === root &&
                isGroupCard(request, binding.botId) &&
                (tool !== "request_secret" || this.#activeGroupRoundRooms.has(String(root))))
        ) {
            return;
        }

        if (request.hostLaunch) {
            throw new Error("Host launch cards are not available in this Group.");
        }

        if (tool === "ask") {
            throw new Error(
                "Ask cards are not available in groups. Ask the owner in your group reply instead.",
            );
        }

        if (tool === "request_secret") {
            throw new Error(
                "Secret cards are not available in groups. In your group reply, ask the owner to set up the secret in a private chat. Never ask them to share its value in the group.",
            );
        }

        if (tool === "request_capability" || tool === "bot_create") {
            throw new Error("Owner approval cards are not available in this Group right now.");
        }
    }

    /**
     * A Group's current rooms: a room left behind (its bot left, it was replaced, or the Group went) keeps its marker but
     * is never listed or opened again. Returns whether the set changed and any removed room IDs for immediate eviction.
     */
    groupsCommitted(doc: GroupsValue | null | undefined): {
        changed: boolean;
        removed: Set<string>;
    } {
        const next = new Map<string, string>();
        const activeRounds = new Set<string>();

        for (const { name, members, rooms, round, parked } of Object.values(doc?.groups ?? {})) {
            for (const [botId, room] of Object.entries(rooms ?? {})) {
                if (members.includes(botId)) {
                    next.set(String(room), name);
                }
            }

            if (round?.roomId !== undefined) {
                activeRounds.add(String(round.roomId));
            }

            for (const turn of Object.values(parked ?? {})) {
                activeRounds.add(String(turn.roomId));
            }
        }

        const removed = new Set<string>();

        for (const room of this.#groupRooms.keys()) {
            if (!next.has(room)) {
                removed.add(room);
            }
        }

        const changed =
            next.size !== this.#groupRooms.size ||
            [...next].some(([room, name]) => this.#groupRooms.get(room) !== name);

        this.#groupRooms = next;
        this.#activeGroupRoundRooms = activeRounds;

        return { changed, removed };
    }

    deletedCommitted(deleted: { items: Record<string, RemovedSession> } | null | undefined) {
        this.#deleted = { ...(deleted?.items ?? {}) };
        const nextIds = new Set<number>();

        for (const [key, record] of Object.entries(this.#deleted)) {
            const root = Number(key);

            if (Number.isSafeInteger(root) && root > 0) {
                nextIds.add(root);
            }

            for (const each of record.conversations) {
                nextIds.add(each);
            }
        }

        this.#deletedIds = nextIds;

        if (nextIds.size === 0) {
            return;
        }

        this.#app.abortUploads([...nextIds]);

        for (const client of [...this.#app.clients]) {
            if (client.conversationId !== undefined && this.#app.isDeleted(client.conversationId)) {
                this.#host.connections.evict(client, "This session was removed.");
            }

            for (const id of client.peeks ?? []) {
                if (this.#app.isDeleted(id)) {
                    client.peeks?.delete(id);
                    this.#host.connections.unpeek(client, id);
                }
            }
        }
    }

    /** A session's conversations: itself and the subagents under it that are known here. */
    conversationsOf(root: ConversationId): ConversationId[] {
        return [
            ...new Set([
                root,
                ...[...this.#host.agents().keys()].filter((id) => this.#app.rootOf(id) === root),
            ]),
        ];
    }

    /**
     * Whether `id` or any of its runtime-ownership (`parentOf`) ancestors is tombstoned in `DeletedDoc`.
     * NEVER walks `forkedFrom`, so deleting intermediate fork `B` in `A -> B -> C` never blocks `C`.
     */
    isDeleted(id: ConversationId): boolean {
        if (this.#deletedIds.size === 0) {
            return false;
        }

        let current: ConversationId | undefined = id;

        for (let depth = 0; depth < 32 && current !== undefined; depth++) {
            if (this.#deletedIds.has(Number(current))) {
                return true;
            }

            current = this.#app.parentOf(current);
        }

        return false;
    }

    requireWritable(
        id: ConversationId,
        sessions: Readonly<Record<string, SessionMeta>> = this.#app.sessionCatalogue(),
    ) {
        if (sessions[String(this.#app.rootOf(id))]?.worktree?.release) {
            throw new HttpError(409, "This worktree session is read-only.");
        }
    }

    /** Transactional fence for admissions, including schedules and background jobs. */
    async assertNotDeletedInTx(tx: Tx, id: ConversationId): Promise<void> {
        this.#app.requireWritable(id, (await tx.doc(SessionsDoc)).items);

        if (await isDeletedInTx(tx, id)) {
            throw new HttpError(404, "This session was removed.");
        }
    }

    /** Throws 404 if `id` or a runtime-ownership ancestor is tombstoned (checked both in memory and durably). */
    async assertNotDeleted(id: ConversationId): Promise<void> {
        if (this.#app.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        await this.#app.harness.commit((tx) => this.#app.assertNotDeletedInTx(tx, id), context);
    }

    /** Where a session was forked from, walking through `DeletedDoc` tombstones too for upload lineage. */
    forkedFrom(id: ConversationId): { id: number; entryId?: number } | undefined {
        return (
            this.#app.sessionCatalogue()[String(id)]?.forkedFrom ??
            this.#deleted[String(id)]?.forkedFrom
        );
    }

    /** Tombstone record of a removed session, for lineage and bot-policy traversal across deleted intermediate forks. */
    deletedSession(id: ConversationId): RemovedSession | undefined {
        return this.#deleted[String(id)];
    }

    /** Tracks an active streaming upload so tombstoning the conversation immediately aborts and drains it. */
    registerUpload(id: ConversationId): { controller: AbortController; finish: () => void } {
        if (this.#app.isDeleted(id)) {
            throw new HttpError(404, "This session was removed.");
        }

        const key = Number(id);
        const controller = new AbortController();
        const done = Promise.withResolvers<void>();
        const entry = { controller, finished: done.promise };
        let set = this.#activeUploads.get(key);

        if (set === undefined) {
            set = new Set();
            this.#activeUploads.set(key, set);
        }

        set.add(entry);

        return {
            controller,
            finish: () => {
                set.delete(entry);

                if (set.size === 0) {
                    this.#activeUploads.delete(key);
                }

                done.resolve();
            },
        };
    }

    /** Aborts any active streaming uploads for the given conversation IDs. */
    abortUploads(ids: readonly number[]): void {
        for (const id of ids) {
            const set = this.#activeUploads.get(id);

            if (set === undefined) {
                continue;
            }

            for (const entry of set) {
                if (!entry.controller.signal.aborted) {
                    entry.controller.abort(new HttpError(409, "This session was removed."));
                }
            }
        }
    }

    /** Aborts and waits for any active streaming uploads for the given conversation IDs to unlink and finish. */
    async drainUploads(ids: readonly number[]): Promise<void> {
        this.#app.abortUploads(ids);
        const waiting: Promise<void>[] = [];

        for (const id of ids) {
            const set = this.#activeUploads.get(id);

            if (set !== undefined) {
                for (const entry of set) {
                    waiting.push(entry.finished);
                }
            }
        }

        if (waiting.length > 0) {
            await Promise.allSettled(waiting);
        }
    }

    /**
     * People invited to one session see only that session and its subagents. A bot is the owner's alone: its session
     * tools act as them, so anyone else who could write to it would act as them too.
     */
    canSee(user: User, id: ConversationId, options: SessionVisibility = {}): boolean {
        if (this.#app.isDeleted(id)) {
            return false;
        }

        const root = this.#app.rootOf(id);

        if (!this.#publishedChat(id, root, options)) {
            return false;
        }

        const meta = this.#app.sessionMeta(root);

        if (meta?.scratch !== undefined) {
            return meta.scratch.ended === undefined && isUnscopedOwnerUser(user);
        }

        if (meta?.groupRoom !== undefined) {
            return options.groupRoom === true && isUnscopedOwnerUser(user);
        }

        if (!this.#botSessionVisible(user, root)) {
            return false;
        }

        // The shared computer is the owner's too (its browser holds every bot's logins): someone else works in a
        // session there only when invited to that one session.
        if (user.role !== "owner" && user.sessions === undefined && !this.#app.onHost(root)) {
            return false;
        }

        return user.sessions === undefined || user.sessions.includes(String(root));
    }

    /**
     * What a person's tabs and routes may open: what they `canSee`, and for the unscoped owner a Group's current rooms
     * too. Never asked for bots' tools, which act as the owner: a bot must not read another bot's Group room.
     */
    canOpen(user: User, id: ConversationId): boolean {
        return this.#app.canSee(user, id, this.#app.openVisibility(id));
    }

    /** The visibility a person's own route opens `id` with (`canOpen`); `requireSee` still keeps rooms the owner's. */
    openVisibility(id: ConversationId): SessionVisibility {
        return this.#groupRooms.has(String(this.#app.rootOf(id))) ? { groupRoom: true } : {};
    }

    /** Both first-send reservations and run reservations are internal until publication. */
    #publishedChat(
        id: ConversationId,
        root: ConversationId,
        visibility: SessionVisibility,
    ): boolean {
        return (
            this.#host.agents().has(id) &&
            !this.#host.pendingProfile(Number(root)) &&
            (visibility.reservedRoutineRun === true || !this.#app.isRoutineRunReserved(root))
        );
    }

    #botSessionVisible(user: User, root: ConversationId): boolean {
        const origin = this.#app.bots.toolOrigin(root);

        if (
            origin?.fresh !== undefined &&
            (origin.bot === undefined || user.role !== "owner" || user.sessions !== undefined)
        ) {
            return false;
        }

        if (user.role !== "owner" && origin?.forked) {
            return false;
        }

        const theirs = this.#app.sessionTools.actsFor(root);

        return theirs === undefined || theirs === user.id;
    }

    isRoutineRunReserved(id: ConversationId): boolean {
        const meta = this.#app.sessionMeta(id);

        return meta !== undefined && isReservedRoutineRun(meta);
    }

    /** Check sharing without using it to resolve identity (canSee itself needs bot identity). */
    isOwnerPrivateSession(
        owner: User,
        id: ConversationId,
        visibility?: { reservedRoutineRun: true },
    ): boolean {
        return (
            this.#app.canSee(owner, id, visibility) &&
            !this.#app.config.hasSessionInvite(String(id), this.#app.now()) &&
            !this.#app.config.hasGuestInvite((scope, role) =>
                this.#app.canSee(
                    { ...owner, id: "", role, sessions: scope === undefined ? undefined : [scope] },
                    id,
                    visibility,
                ),
            ) &&
            !this.#app.config.users.some(
                (user) =>
                    user.id !== owner.id &&
                    (user.sessions?.includes(String(id)) === true ||
                        this.#app.canSee(user, id, visibility)),
            )
        );
    }

    requireSee(user: User, id: ConversationId, options?: SessionVisibility): void {
        if (!this.#app.canSee(user, id, options)) {
            throw new HttpError(404, "This session is not shared with you.");
        }
    }

    /** Viewers read, chat, and react; they never make Pi do anything. */
    requireSteer(user: User): void {
        if (user.role === "viewer") {
            throw new HttpError(
                403,
                "You can view this session but not steer Pi. Ask the owner for steering rights.",
            );
        }
    }

    /** While take turns is on, only the driver sends to Pi or changes its settings. */
    async requireDriver(id: ConversationId, user: User): Promise<void> {
        this.#app.requireSteer(user);
        this.#app.requireWritable(id);
        const turns = await this.#app.harness.snapshot(TurnsDoc, this.#app.rootOf(id), context);

        if (turns?.on !== true || turns.driver === user.id) {
            return;
        }

        const driver =
            turns.driver === undefined ? undefined : this.#app.config.userById(turns.driver);

        throw new HttpError(
            409,
            driver === undefined
                ? "Take turns is on: take the wheel first."
                : `${driver.name} is driving. Ask to drive first.`,
        );
    }
}
