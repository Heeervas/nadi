import {
    type AgentState,
    type CommitPublication,
    type ConversationId,
    type DocumentCommitChange,
    LiveDoc,
    type LiveState,
    type SubmissionRecord,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import {
    BackgroundDoc,
    type BackgroundTask,
    ChatDoc,
    type ChatMessage,
    DeletedDoc,
    BotPoliciesDoc,
    type BotPolicies,
    FolderFavoritesDoc,
    MemoryDoc,
    type RemovedSession,
    type Schedule,
    ScheduleDoc,
    SessionsDoc,
    type SessionsCatalogue,
    SpendDoc,
    SubagentsDoc,
    TurnsDoc,
} from "../storage/docs.ts";
import { describe } from "./errors.ts";
import { DelegationsDoc } from "../nadi/bots/coordination/delegations.ts";
import type { DelegationData } from "../nadi/bots/coordination/delegation-provenance.ts";
import { GroupsDoc } from "../nadi/bots/coordination/groups.ts";
import { explicitModelMissing } from "../models/providers/provider-errors.ts";
import { ROOM_DOCS, type Room } from "../sessions/room.ts";
import { FAILED_RUN, whyUnanswered } from "../sessions/runs/subagent-runs.ts";
import { cutWhole } from "../sessions/records/cut.ts";
import type { ClientConnections } from "./client-connections.ts";
import type { AccessUploads, GroupsValue } from "./access-uploads.ts";
import type { SessionActivity, SubagentsValue } from "./session-activity.ts";
import type { SessionHello } from "./session-hello.ts";
import type { SessionProjections } from "./session-projections.ts";
import type { NadiApp } from "../app.ts";

/** How much of a failed run's reason the session list carries: it goes to every tab on each change. */
const FAILURE_TEXT = 120;

type PublicationServices = {
    activity: SessionActivity;
    projections: SessionProjections;
    accessUploads: AccessUploads;
    connections: ClientConnections;
    hello: SessionHello;
};

type Items<T> = Readonly<Record<string, T>>;

/** The keys whose value was added, replaced or removed. A commit keeps the objects it does not change. */
function changedKeys<T>(before: Items<T>, after: Items<T>): string[] {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
        (key) => before[key] !== after[key],
    );
}

/** One coordinator per app: account for usage before attribution changes, then publish delegations and reap grants. */
export class DocumentPublisher {
    readonly #app: NadiApp;
    readonly #services: PublicationServices;
    /** The hand-offs as last committed; undefined before the first commit since the start. */
    #delegations: DelegationData | undefined;

    constructor(app: NadiApp, services: PublicationServices) {
        this.#app = app;
        this.#services = services;
    }

    #modelRunFailed(conversationId: ConversationId, detail: unknown): void {
        this.#app.providers.runFailed(detail);
        const provider = this.#services.activity.agents.get(conversationId)?.model?.provider;

        if (provider !== undefined && explicitModelMissing(detail)) {
            this.#app.providers.modelRefresh.refreshEndpoints(provider);
        }
    }

    #submissionCommitted(record: SubmissionRecord) {
        this.#app.attribution.submissionCommitted(record);
        this.#app.schedules.settled(record);
        this.#app.hooks.settled(record);
        this.#app.titles.settled(record);
    }

    /**
     * A cache warm pays its captured person in the same commit as its usage, in either document order. A commit with
     * both documents has paid every usage change in it (the result). Normal spend counts never change UsageDoc. A
     * schedule's task is learned here too: spend finds the routine a run belongs to by it.
     */
    #spendDocumentsCommitted(publication: CommitPublication): boolean {
        let paid = false;

        for (const change of publication.changes) {
            if (change.type !== "document" || change.kind !== "change") {
                continue;
            }

            if (change.record.kind === SpendDoc.definition.kind) {
                this.#app.spend.countedChanged(change.value as { people: Record<string, number> });
                paid = true;
            } else if (
                change.record.kind === ScheduleDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                const items = (change.value as { items: Record<string, Schedule> }).items;

                this.#app.spend.noteSchedules(change.conversationId, items);
                this.#services.projections.noteRoutineKinds(change.conversationId, items);
                this.#services.projections.invalidateRoutineList(change.conversationId);
            }
        }

        return paid;
    }

    /** Every commit, as Pi Durable publishes it: what the app keeps in memory follows it, and so do the open views. */
    #committed(publication: CommitPublication): void {
        let sessionsChanged = false;
        // One time for the commit: a failed run's end and its stored failure must agree, or a restart moves the row.
        const now = Date.now();

        // How each run in this commit stopped, read before the live document ends it: both land here, in either order.
        const endedNow = new Map<ConversationId, { failure?: string } | "aborted">();

        for (const change of publication.changes) {
            if (change.type !== "submission" || change.value.status !== "unanswered") {
                continue;
            }

            if (FAILED_RUN.has(change.value.reason)) {
                endedNow.set(change.value.conversationId, {
                    failure: cutWhole(
                        whyUnanswered(change.value.reason, change.value.detail),
                        FAILURE_TEXT,
                    ),
                });
            } else if (change.value.reason === "aborted") {
                endedNow.set(change.value.conversationId, "aborted");
            }
        }

        const alreadyPaid = this.#spendDocumentsCommitted(publication);

        // Usage in a commit is from the work that was going on before it: it is counted before a message the same
        // commit places changes whom Pi works for.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === UsageDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                this.#app.spend.usageChanged(
                    change.conversationId,
                    change.kind === "change" ? (change.value as UsageState) : null,
                    alreadyPaid,
                );

                // A team's top session with a limit shows the team's spend: it follows a linked session's too.
                for (const top of this.#app.spend.teamsToRefresh(change.conversationId)) {
                    void this.#app.openRoom(top)?.then(
                        (room) => room.schedule(),
                        () => {},
                    );
                }
            }
        }

        for (const change of publication.changes) {
            if (change.type === "document") {
                if (this.#documentCommitted(change, endedNow, now)) {
                    sessionsChanged = true;
                }
            } else if (change.type === "submission") {
                this.#submissionCommitted(change.value);

                // A run that failed because its provider's sign-in could not be renewed marks that provider; one that
                // was answered shows its provider works, and a mark it had (signed in again in Pi's terminal app, say)
                // is asked again.
                if (change.value.status === "unanswered" && change.value.reason === "model_error") {
                    this.#modelRunFailed(change.value.conversationId, change.value.detail);
                } else if (change.value.status === "done") {
                    const provider = this.#services.activity.agents.get(change.value.conversationId)
                        ?.model?.provider;

                    if (provider !== undefined) {
                        this.#app.providers.runAnswered(provider);
                    }
                }

                // Its run failed: the commit that settles it ends the run too, so the list hears of both at once.
                if (
                    change.value.status === "unanswered" &&
                    FAILED_RUN.has(change.value.reason) &&
                    this.#app.sessionMeta(change.value.conversationId) !== undefined &&
                    this.#services.activity.failure(change.value.conversationId) === undefined
                ) {
                    const text = cutWhole(
                        whyUnanswered(change.value.reason, change.value.detail),
                        FAILURE_TEXT,
                    );

                    this.#services.activity.recordFailure(change.value.conversationId, text, now);
                    sessionsChanged = true;
                }
            }
        }

        if (sessionsChanged) {
            this.#services.connections.pruneWatches();
            this.#services.hello.scheduleSessions();
        }
    }

    applyPublication(publication: CommitPublication) {
        this.#committed(publication);
        this.#showDelegations(publication);
        this.#reapFinishedTurnGrants(publication);
    }

    #reapFinishedTurnGrants(publication: CommitPublication) {
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.kind === "change" &&
                change.record.kind === LiveDoc.definition.kind &&
                change.record.scope.kind === "conversation" &&
                this.#app.toolPolicies.hasActiveTurnGrant(change.record.scope.conversationId)
            ) {
                const liveValue = change.value as { run?: { inputs?: unknown[] } } | null;
                const liveKey =
                    liveValue?.run?.inputs?.[0] === undefined
                        ? undefined
                        : String(liveValue.run.inputs[0]);

                void this.#app.toolPolicies
                    .clearStaleTurnGrant(change.record.scope.conversationId, liveKey)
                    .catch(() => {});
            }
        }
    }

    #showDelegations(publication: CommitPublication) {
        const change = publication.changes.findLast(
            (item) =>
                item.type === "document" && item.record.kind === DelegationsDoc.definition.kind,
        );

        if (change?.type !== "document") {
            return;
        }

        const data = change.kind === "change" ? (change.value as DelegationData | null) : null;
        const before = this.#delegations;

        this.#app.bots.delegations.committed(data);
        this.#services.hello.scheduleSessions();
        // Open Group threads show their own receipts.
        this.#app.groups.notifyChanged();
        this.#delegations = data ?? undefined;
        this.#updateRooms(
            before === undefined || data === null ? "all" : this.#delegationChats(before, data),
        );
    }

    /** Every open view, or those that show one of `ids`: their own, their session's, their parent's or a subagent's. */
    #updateRooms(ids: ReadonlySet<number> | "all"): void {
        const shows = (room: Room) =>
            ids === "all" ||
            [
                room.id,
                this.#app.rootOf(room.id),
                room.parent?.id,
                ...Object.values(room.subagents).map((record) => record.conversationId),
            ].some((id) => id !== undefined && ids.has(Number(id)));

        if (ids !== "all" && ids.size === 0) {
            return;
        }

        for (const pending of this.#services.connections.pendingRooms()) {
            void pending.then(
                (room) => {
                    if (shows(room)) {
                        room.schedule();
                    }
                },
                () => {},
            );
        }
    }

    /**
     * Add a chat and those above it whose view says something of it: the one that linked it (its spend counts there),
     * the one its Scratch came from, and the one whose hand-off made it (its receipt shows only what may be seen).
     */
    #addFamily(id: number, items: SessionsCatalogue["items"], out: Set<number>): void {
        const family = new Set([id]);

        for (const each of family) {
            const meta = items[String(each)];

            for (const above of [
                meta?.linkedFrom?.id,
                meta?.scratch?.of,
                this.#app.bots.delegations.sourceOf(each as unknown as ConversationId),
            ]) {
                if (above !== undefined) {
                    family.add(Number(above));
                }
            }

            out.add(each);
        }
    }

    /** The chats whose views a hand-off commit changes: both ends of each receipt, and who counts a new chat's spend. */
    #delegationChats(before: DelegationData, after: DelegationData): Set<number> {
        const ids = new Set<number>();
        const items = this.#services.projections.sessionCatalogue();

        for (const key of changedKeys(before.items, after.items)) {
            for (const receipt of [before.items[key], after.items[key]]) {
                if (receipt !== undefined) {
                    ids.add(Number(receipt.source));
                    ids.add(Number(receipt.route.target));
                }
            }
        }

        for (const key of changedKeys(before.chats ?? {}, after.chats ?? {})) {
            this.#addFamily(Number(key), items, ids);
        }

        return ids;
    }

    /**
     * The chats whose views a catalogue commit changes. All of them when a session goes (any receipt may name it) or a
     * bot changes (any subagent's row may name it).
     */
    #catalogueChats(
        before: SessionsCatalogue["items"],
        after: SessionsCatalogue["items"],
    ): ReadonlySet<number> | "all" {
        const ids = new Set<number>();

        for (const key of changedKeys(before, after)) {
            if (after[key] === undefined || before[key]?.bot !== after[key].bot) {
                return "all";
            }

            this.#addFamily(Number(key), before, ids);
            this.#addFamily(Number(key), after, ids);
        }

        return ids;
    }

    #sessionsCommitted(value: SessionsCatalogue | null): void {
        const { projections } = this.#services;
        const before = projections.sessionCatalogue();

        projections.catalogueCommitted(value);
        // Views show a session's title, limit, and worktree from here.
        this.#updateRooms(
            value === null ? "all" : this.#catalogueChats(before, projections.sessionCatalogue()),
        );
    }

    async lateGroupReplies(room: ConversationId): Promise<void> {
        try {
            await this.#app.groups.postLateReplies(room);
        } catch (error) {
            this.#app.log(`a Group bot's late reply was not posted: ${describe(error)}`);
        }
    }

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        endedNow: ReadonlyMap<ConversationId, { failure?: string } | "aborted">,
        now: number,
    ): boolean {
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (kind === "pi.live" && id !== undefined) {
            const busy = (value as LiveState | null)?.run !== undefined;

            if (busy !== this.#services.activity.isBusy(id)) {
                this.#services.activity.noteBusyChanged(id, busy, now);

                sessionsChanged = true;

                // A Group room's subagent: its Stop in the Group's tasks and lineage follows this, not its record.
                const root = this.#app.rootOf(id);
                const groupRoom = root === id ? undefined : this.#app.sessionMeta(root)?.groupRoom;

                if (groupRoom !== undefined) {
                    this.#app.groups.notifyChanged(groupRoom.groupId);
                }

                // Why the run failed, also when no answer of Pi's says so (its compaction failed): the push says that,
                // not "finished" with the answer before (Pi Pocket a58fde47).
                const ended = busy ? undefined : endedNow.get(id);
                const failure = busy
                    ? undefined
                    : ((ended !== undefined && ended !== "aborted" ? ended.failure : undefined) ??
                      this.#services.activity.failure(id));

                this.#app.alerts.runChanged(id, busy, failure);

                if (!busy) {
                    // It commits, so after this listener.
                    if (this.#app.sessionMeta(id)?.groupRoom !== undefined) {
                        setImmediate(() => void this.lateGroupReplies(id));
                    }

                    this.#app.workspace.runEnded(id);
                    this.#app.desktop.runEnded(id);
                }

                if (!busy) {
                    this.#app.spend.runEnded(id);
                    // No request follows the last tool call of a run that ended or was stopped (including bot runs).
                    this.#app.cacheKeeper.runEnded(Number(id));
                    this.#app.nadiCompaction.runEnded(id);

                    if (this.#app.sessionMeta(id) !== undefined) {
                        this.#services.activity.noteModelRunEnded(id, now, failure);
                    }

                    // Read once this change is committed: inside its listener, the answer is not there yet.
                    if (this.#app.sessionMeta(id)?.bot !== undefined) {
                        setTimeout(
                            () => void this.#services.projections.readLastSaid(String(id)),
                            0,
                        );
                    }

                    // A linked session's lead hears how its run ended. It commits, so after this listener.
                    if (this.#app.sessionMeta(id)?.linkedFrom !== undefined) {
                        const how = endedNow.get(id);
                        const failure =
                            how === undefined || how === "aborted"
                                ? this.#services.activity.failure(id)
                                : how.failure;
                        const outcome =
                            failure !== undefined
                                ? "failed"
                                : how === "aborted"
                                  ? "aborted"
                                  : "done";

                        setImmediate(() => this.#app.linkedSessions.runEnded(id, outcome, failure));
                    }
                }

                // A parent shows its subagents' busy state.
                for (const pending of this.#services.connections.pendingRooms()) {
                    void pending.then((room) => {
                        if (
                            Object.values(room.subagents).some(
                                (record) => record.conversationId === id,
                            )
                        ) {
                            room.schedule();
                        }
                    });
                }
            }
        } else if (kind === "pi.agent" && id !== undefined) {
            if (value !== null) {
                this.#services.activity.noteAgent(id, value as AgentState);
            }

            const parent = this.#app.parentOf(id);

            // A subagent's row in its parent's subagents bar shows its model.
            if (parent !== undefined) {
                void this.#app.openRoom(parent)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            sessionsChanged = true;
        } else if (kind === SessionsDoc.definition.kind) {
            this.#sessionsCommitted(value as SessionsCatalogue | null);
            sessionsChanged = true;
        } else if (kind === DeletedDoc.definition.kind) {
            this.#services.accessUploads.deletedCommitted(
                value as { items: Record<string, RemovedSession> } | null,
            );
            sessionsChanged = true;
        } else if (kind === BotPoliciesDoc.definition.kind) {
            this.#services.projections.policiesCommitted(value as BotPolicies | null);
        } else if (kind === FolderFavoritesDoc.definition.kind) {
            this.#app.folderFavorites.committed(
                value as { users: Record<string, string[]> } | null,
            );
        } else if (kind === MemoryDoc.definition.kind) {
            this.#app.memory.committed();
        } else if (kind === GroupsDoc.definition.kind) {
            sessionsChanged = this.#groupsCommitted(value as GroupsValue | null);
        } else if (kind === BackgroundDoc.definition.kind && id !== undefined) {
            sessionsChanged = this.#services.activity.noteBackground(
                id,
                value as { items: Record<string, BackgroundTask> } | null,
            );
        } else if (ROOM_DOCS.has(kind) && id !== undefined) {
            if (kind === ChatDoc.definition.kind) {
                const chat = value as { messages?: ChatMessage[] } | null;

                sessionsChanged = this.#services.activity.noteChat(id, chat?.messages);
            } else if (kind === SubagentsDoc.definition.kind) {
                this.#services.activity.noteSubagents(id, value as SubagentsValue | null);
                // The list counts each session's subagents, and the board lists them.
                sessionsChanged = true;
            }

            void this.#app.openRoom(id)?.then(
                (room) => room.setDoc(kind, value as Record<string, unknown> | null),
                () => {},
            );

            if (kind === TurnsDoc.definition.kind) {
                for (const pending of this.#services.connections.pendingRooms()) {
                    void pending.then(
                        (room) => {
                            if (room.id !== id && this.#app.rootOf(room.id) === id) {
                                room.setDoc(kind, value as Record<string, unknown> | null);
                            }
                        },
                        () => {},
                    );
                }
            }
        }

        return sessionsChanged;
    }

    #groupsCommitted(value: GroupsValue | null): boolean {
        this.#app.groups.committed();
        const { changed, removed } = this.#services.accessUploads.groupsCommitted(value);

        if (removed.size > 0) {
            for (const client of [...this.#app.clients]) {
                if (
                    client.conversationId !== undefined &&
                    removed.has(String(this.#app.rootOf(client.conversationId)))
                ) {
                    this.#services.connections.evict(
                        client,
                        "This Group room is no longer active.",
                    );
                }

                for (const peekId of [...(client.peeks ?? [])]) {
                    if (removed.has(String(this.#app.rootOf(peekId)))) {
                        client.peeks?.delete(peekId);
                        this.#services.connections.unpeek(client, peekId);
                    }
                }
            }
        }

        return changed;
    }
}
