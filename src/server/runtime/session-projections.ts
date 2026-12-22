import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import type { User } from "./config.ts";
import {
    type BotPolicies,
    chatIsArchived,
    sessionArchiveFlags,
    type SessionMeta,
    type Schedule,
    ScheduleDoc,
    type SessionsCatalogue,
    type SubagentRecord,
} from "../storage/docs.ts";
import { HttpError } from "./errors.ts";
import type { Bots } from "../nadi/bots/bots.ts";
import {
    type WorkerBindings,
    type WorkerMemory,
    workerOf,
} from "../nadi/bots/coordination/worker-context.ts";
import { getSessionLineage, isUnscopedOwner } from "../sessions/lifecycle/lineage.ts";
import type { SubagentModel } from "../sessions/room.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { NadiApp } from "../app.ts";
import { type AccessUploads, isUnscopedOwnerUser } from "./access-uploads.ts";
import type { SessionActivity } from "./session-activity.ts";

const context = BACKGROUND_CONTEXT;

type WorkerBot = { id: string; name: string };

type RoutineKind = "recurring" | "oneshot" | "script" | "webhook";
type RoutineMeta = { kind: RoutineKind; perRun: boolean; held: boolean };

function routineKindOf(item: Schedule): RoutineKind {
    if (item.script === true) {
        return "script";
    }

    if (item.program?.trigger !== undefined) {
        return "webhook";
    }

    return item.every !== undefined ? "recurring" : "oneshot";
}

function routineMetaOf(item: Schedule): RoutineMeta {
    return {
        kind: routineKindOf(item),
        perRun: item.perRun !== undefined,
        held: item.programPlan?.hold !== undefined,
    };
}

function sameRoutineMeta(a: RoutineMeta | undefined, b: RoutineMeta | undefined): boolean {
    return a?.kind === b?.kind && a?.perRun === b?.perRun && a?.held === b?.held;
}

function ownerRoutineField(
    routine: string | undefined,
    routineKind: RoutineKind | undefined,
    user?: User,
) {
    if (!isUnscopedOwnerUser(user) || routine === undefined) {
        return {};
    }

    return routineKind === undefined ? { routine } : { routine, routineKind };
}

type SessionProjectionsHost = {
    connections: ClientConnections;
    access: AccessUploads;
    activity: SessionActivity;
    closing: () => boolean;
    scheduleSessions: () => void;
};

export class SessionProjections {
    readonly #app: NadiApp;
    readonly #host: SessionProjectionsHost;
    /** what each bot last said, for its row in the list (Grok's list shows it): read once, and as its runs end. */
    readonly #lastSaid = new Map<string, string | undefined>();
    /** The chat whose hand-off created each older delegated chat, from its creating task (owner-only list nesting). */
    readonly #handedFrom = new Map<string, number>();
    readonly #lastSaidQueue: string[] = [];
    readonly #lastSaidQueued = new Set<string>();
    #lastSaidInFlight = 0;
    /** Cached routine metadata per `${homeId}:${scheduleId}` so `/api/sessions` can project subtype, empty per-run homes and recovery holds. */
    readonly #routineInfo = new Map<string, RoutineMeta | undefined>();
    /** Conversations with a schedule, as the last commit left them; whole once `scheduleHomesKnown`. */
    readonly #scheduleHomes = new Set<ConversationId>();
    /** Startup recovery read every conversation's schedules; until then any of them may have some. */
    scheduleHomesKnown = false;
    #sessions: Record<string, SessionMeta> = {};
    /** The committed worker bindings, mirrored from `BotPoliciesDoc` for synchronous reads (`worker-context.ts`). */
    #workerBindings: WorkerBindings = {};
    #workerBots?: Map<string, WorkerBot>;
    #pendingProfileSessions = new Set<number>();

    constructor(app: NadiApp, host: SessionProjectionsHost) {
        this.#app = app;
        this.#host = host;
    }

    pendingProfile(id: number) {
        return this.#pendingProfileSessions.has(id);
    }

    #broadcastRoutinesChanged(): void {
        for (const { user, send } of this.#app.clients) {
            if (user.role === "owner" && user.sessions === undefined) {
                send("routines-changed", {});
            }
        }
    }

    invalidateRoutineList(id: ConversationId): void {
        const meta = this.#sessions[String(id)];

        if (meta === undefined || meta.routineRun !== undefined) {
            return;
        }

        this.#broadcastRoutinesChanged();
    }

    #evictEndedScratches(): void {
        for (const client of this.#app.clients) {
            const id = client.conversationId;

            if (
                id !== undefined &&
                this.#app.sessionMeta(this.#app.rootOf(id))?.scratch?.ended !== undefined
            ) {
                this.#host.connections.evict(client, "Scratch has ended.");
            }
        }
    }

    catalogueCommitted(catalogue: SessionsCatalogue | null | undefined, notify = true) {
        const before = this.#sessions;

        this.#sessions = { ...(catalogue?.items ?? {}) };
        this.#workerBots = undefined;

        const changedLink = (entries: typeof before, other: typeof before) =>
            Object.entries(entries).some(
                ([id, meta]) =>
                    meta.linkedFrom !== undefined &&
                    meta.linkedFrom.id !== other[id]?.linkedFrom?.id,
            );

        if (changedLink(before, this.#sessions) || changedLink(this.#sessions, before)) {
            this.#app.linkedSessions.reindex();
            this.#app.spend.reindexCosts();
        }

        if (notify) {
            this.#evictEndedScratches();
            let archiveOrRemoval = false;

            for (const [id, prev] of Object.entries(before)) {
                if (prev.routineRun !== undefined) {
                    continue;
                }

                const next = this.#sessions[id];

                if (next === undefined || chatIsArchived(prev) !== chatIsArchived(next)) {
                    archiveOrRemoval = true;
                    break;
                }
            }

            if (archiveOrRemoval) {
                this.#broadcastRoutinesChanged();
            }
        }

        this.#pendingProfileSessions = new Set(
            Object.values(catalogue?.pendingProfileSessions ?? {}).map(({ id }) => id),
        );
    }

    /** Bounded, strictly authorized lineage tree (forks, linked sessions, and owner delegations) for one session. */
    sessionLineage(id: ConversationId, user: User) {
        if (this.#app.sessionMeta(this.#app.rootOf(id))?.scratch !== undefined) {
            throw new HttpError(404, "This session is not shared with you.");
        }

        return getSessionLineage(this.#app, user, id);
    }

    /** False when a conversation has no schedules for certain, so a list over every session need not read it. */
    mayHaveSchedules(id: ConversationId): boolean {
        return !this.scheduleHomesKnown || this.#scheduleHomes.has(id);
    }

    noteRoutineKinds(homeId: ConversationId, items: Record<string, Schedule>): void {
        if (Object.keys(items).length > 0) {
            this.#scheduleHomes.add(homeId);
        } else {
            this.#scheduleHomes.delete(homeId);
        }

        const prefix = `${String(homeId)}:`;
        let changed = false;

        for (const key of [...this.#routineInfo.keys()]) {
            if (key.startsWith(prefix) && !Object.hasOwn(items, key.slice(prefix.length))) {
                this.#routineInfo.delete(key);
                changed = true;
            }
        }

        for (const [scheduleId, item] of Object.entries(items)) {
            const key = `${prefix}${scheduleId}`;
            const next = routineMetaOf(item);

            if (!sameRoutineMeta(this.#routineInfo.get(key), next)) {
                this.#routineInfo.set(key, next);
                changed = true;
            }
        }

        if (changed) {
            this.#host.scheduleSessions();
        }
    }

    async #readRoutineKind(homeId: number, scheduleId: string): Promise<void> {
        if (this.#host.closing()) {
            return;
        }

        const key = `${homeId}:${scheduleId}`;

        this.#routineInfo.set(key, this.#routineInfo.get(key));

        try {
            const doc = await this.#app.harness.snapshot(
                ScheduleDoc,
                homeId as unknown as ConversationId,
                context,
            );

            if (this.#host.closing()) {
                return;
            }

            const item = doc?.items[scheduleId];
            const next = item === undefined ? undefined : routineMetaOf(item);

            if (!sameRoutineMeta(this.#routineInfo.get(key), next)) {
                this.#routineInfo.set(key, next);
                this.#host.scheduleSessions();
            }
        } catch {
            // Schedule doc unavailable yet; session stays listed with its routine id.
        }
    }

    /** Whether `id` is an empty per-run routine container home (no own deliveries or turns). */
    isEmptyRoutineHome(id: ConversationId): boolean {
        const meta = this.#sessions[String(id)];

        if (meta?.routine === undefined || meta.routineRun !== undefined) {
            return false;
        }

        const info = this.#routineInfo.get(`${String(id)}:${meta.routine}`);

        return (
            info?.perRun === true &&
            this.#app.endedAt(id) === undefined &&
            this.#host.activity.failure(id) === undefined &&
            this.#host.activity.scriptFailure(id) === undefined
        );
    }

    /**
     * Delegated chats made before the hand-off record kept its source (`DelegationsDoc.chats`): the creating task's
     * conversation, read once. The list only: never spend or Group provenance (`sourceOf`).
     */
    async readHandedFrom(): Promise<void> {
        const PREFIX = "profile-delegation:";
        let found = false;

        for (const [id, meta] of Object.entries(this.#sessions)) {
            const key = meta.profileSession?.requestKey;
            const task = key?.startsWith(PREFIX) ? /:delegation-(\d+)$/.exec(key)?.[1] : undefined;

            if (
                task === undefined ||
                this.#app.bots.delegations.sourceOf(Number(id) as unknown as ConversationId)
            ) {
                continue;
            }

            try {
                const record = await this.#app.harness.getTask(
                    Number(task) as unknown as TaskId,
                    context,
                );

                if (record !== undefined && Number(record.conversationId) !== Number(id)) {
                    this.#handedFrom.set(id, Number(record.conversationId));
                    found = true;
                }
            } catch {
                // A task gone or unreadable: the chat stays a top row, as before.
            }
        }

        if (found) {
            this.#host.scheduleSessions();
        }
    }

    /** read what a bot last said (bounded concurrency so cold bot lists don't starve room opens), then tell the lists. */
    async readLastSaid(id: string): Promise<void> {
        this.#lastSaid.set(id, this.#lastSaid.get(id));

        if (this.#lastSaidQueued.has(id)) {
            return;
        }

        this.#lastSaidQueued.add(id);
        this.#lastSaidQueue.push(id);
        this.#drainLastSaid();
    }

    #drainLastSaid(): void {
        if (this.#host.closing()) {
            this.#lastSaidQueue.length = 0;
            this.#lastSaidQueued.clear();

            return;
        }

        const MAX_IN_FLIGHT = 4;

        while (this.#lastSaidInFlight < MAX_IN_FLIGHT && this.#lastSaidQueue.length > 0) {
            const id = this.#lastSaidQueue.shift()!;

            this.#lastSaidQueued.delete(id);
            this.#lastSaidInFlight++;
            void this.#app.transcripts
                .lastSaid(Number(id) as unknown as ConversationId)
                .then(
                    (said) => {
                        if (said !== this.#lastSaid.get(id)) {
                            this.#lastSaid.set(id, said);
                            this.#host.scheduleSessions();
                        }
                    },
                    () => {
                        // A conversation that cannot be read yet shows its role instead.
                    },
                )
                .finally(() => {
                    this.#lastSaidInFlight--;
                    this.#drainLastSaid();
                });
        }
    }

    #ownerRoutineProjection(
        id: string,
        meta: SessionMeta,
        user: User | undefined,
        hydrate: boolean,
    ) {
        const { routine } = meta;

        if (routine === undefined || !isUnscopedOwnerUser(user)) {
            return {};
        }

        const homeId = meta.routineRun?.home ?? Number(id);
        const key = `${homeId}:${routine}`;

        if (hydrate && !this.#routineInfo.has(key)) {
            void this.#readRoutineKind(homeId, routine);
        }

        const info = this.#routineInfo.get(key);
        const isHome = meta.routineRun === undefined;
        const convId = Number(id) as unknown as ConversationId;
        const emptyHome = isHome && this.#app.isEmptyRoutineHome(convId);
        const heldHome = isHome && info?.held === true;

        return {
            ...ownerRoutineField(routine, info?.kind, user),
            ...(emptyHome ? { routineEmptyHome: true as const } : {}),
            ...(heldHome ? { routineHeld: true as const } : {}),
        };
    }

    #displayDelegationSource(id: string, convId: ConversationId, user?: User): number | undefined {
        if (!isUnscopedOwnerUser(user)) {
            return undefined;
        }

        const origin = this.#app.bots.delegations.sourceOf(convId) ?? this.#handedFrom.get(id);

        if (origin === undefined) {
            return undefined;
        }

        const display = this.#app.bots.delegations.displaySourceOf(convId, (candidate) => {
            const parent = this.#sessions[String(candidate)];

            return (
                parent !== undefined && !chatIsArchived(parent) && parent.groupRoom === undefined
            );
        });

        return Number(display ?? origin);
    }

    visibleSessionMeta(
        id: string,
        meta: SessionMeta,
        user?: User,
        hydrate = true,
    ): Omit<SessionMeta, "fromPi" | "profileSession" | "chatArchived"> & {
        botRetired?: true;
        profileId?: string;
        said?: string;
        routineKind?: RoutineKind;
        routineEmptyHome?: true;
        routineHeld?: true;
        linkedOrigin?: true;
        worksFor?: ReturnType<Bots["of"]>;
        workerBot?: WorkerBot;
        workerName?: string;
        memory?: WorkerMemory;
        groupName?: string;
        delegatedFrom?: { id: number };
    } {
        // Neither the Pi import source nor the fresh chat's private policy and receipt belong in the list.
        const {
            fromPi: _fromPi,
            profileSession,
            linkedFrom,
            chatArchived: _chatArchived,
            routine: _routine,
            routineQuiet: _routineQuiet,
            ...shown
        } = meta;
        const profileId = profileSession && this.#sessions[String(profileSession.anchor)]?.bot?.id;

        if (hydrate && meta.bot !== undefined && !this.#lastSaid.has(id)) {
            void this.readLastSaid(id);
        }

        const said = this.#lastSaid.get(id);
        const convId = Number(id) as unknown as ConversationId;
        const groupName =
            meta.groupRoom === undefined ? undefined : this.#host.access.groupRooms.get(id);
        // Who handed this chat its work: owner-only, like the delegations in a session's lineage.
        const source = this.#displayDelegationSource(id, convId, user);
        const identity = {
            ...shown,
            ...this.#ownerRoutineProjection(id, meta, user, hydrate),
            ...sessionArchiveFlags(meta),
            ...(profileId === undefined ? {} : { profileId }),
            ...(said === undefined ? {} : { said }),
            ...(groupName === undefined ? {} : { groupName }),
            ...(source === undefined || this.#sessions[String(source)] === undefined
                ? {}
                : { delegatedFrom: { id: Number(source) } }),
        };

        if (linkedFrom === undefined) {
            return identity;
        }

        // Linking does not share the origin. Approval cards can still say whose rules the session follows.
        const worksFor = meta.bot === undefined ? this.#app.bots.of(convId) : undefined;

        return {
            ...identity,
            ...this.#visibleLink(convId, linkedFrom, user),
            ...(worksFor === undefined ? {} : { worksFor }),
        };
    }

    #visibleLink(child: ConversationId, link: NonNullable<SessionMeta["linkedFrom"]>, user?: User) {
        const { id, role } = link;

        if (
            !this.#sessions[String(id)] ||
            (user && !this.#app.canSee(user, id as ConversationId))
        ) {
            return { linkedOrigin: true as const };
        }

        if (user && !isUnscopedOwner(this.#app, user)) {
            return { linkedFrom: { id, role } };
        }

        return {
            linkedFrom: link,
            workerName: link.name,
            ...this.#workerIdentity(child, link.agent),
        };
    }

    // Display only. The binding wins over the spawn label, never over approval ownership.
    #workerIdentity(id: ConversationId, agent?: string) {
        const child =
            workerOf(this.#app, id)?.child ??
            this.#app.workerBindings().namedChildren?.[String(id)];

        if (!child && !agent) {
            return {};
        }

        // One lookup index per committed catalogue, shared by list, live room and lineage.
        if (!this.#workerBots) {
            this.#workerBots = new Map();

            for (const {
                bot: { id, name },
            } of this.#app.bots.list({ archived: true })) {
                const bot = { id, name };

                this.#workerBots.set(id, bot);
                this.#workerBots.set(`name:${name}`, bot);
            }
        }

        const workerBot = this.#workerBots.get(child?.bot ?? `name:${agent}`);

        return { workerBot, memory: child?.memory };
    }

    subagentIdentity(user: User, workerName: string, record: SubagentRecord) {
        if (!isUnscopedOwner(this.#app, user)) {
            return {};
        }

        const { workerBot, memory } = this.#workerIdentity(record.conversationId, record.agent);
        const agent = workerBot?.name ?? record.agent;

        return {
            agent,
            workerName,
            botId: workerBot?.id,
            botName: agent,
            memory,
            role: record.role,
        };
    }

    /**
     * The model a subagent runs on, for its row in the subagents bar and on the board, and whether it is another model
     * than its parent's; none before its agent is known.
     */
    subagentModel(id: ConversationId): SubagentModel | undefined {
        const agent = this.#host.activity.agents.get(id);
        const ref = agent?.model;

        if (ref === undefined) {
            return undefined;
        }

        const parent = this.#app.parentOf(id);
        const theirs =
            parent === undefined ? undefined : this.#host.activity.agents.get(parent)?.model;

        return {
            name: this.#app.models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
            ...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
            ...(theirs !== undefined &&
            (theirs.provider !== ref.provider || theirs.modelId !== ref.modelId)
                ? { other: true as const }
                : {}),
        };
    }

    /** The catalogue entry of a session; undefined for subagents and other conversations. */
    sessionMeta(id: ConversationId): SessionMeta | undefined {
        return this.#sessions[String(id)];
    }

    /** The committed worker bindings (`worker-context.ts`), read synchronously. */
    workerBindings(): Readonly<WorkerBindings> {
        return this.#workerBindings;
    }

    policiesCommitted(policies: BotPolicies | null | undefined): void {
        this.#workerBindings = {
            namedChildren: policies?.namedChildren ?? {},
            selfWorkers: policies?.selfWorkers ?? {},
        };
        this.#app.invalidateSkillPickers();
    }

    /** Every session's catalogue entry, by id. */
    sessionCatalogue(): Readonly<Record<string, SessionMeta>> {
        return this.#sessions;
    }
}
