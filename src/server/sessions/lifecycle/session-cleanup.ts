/**
 * Stage 1 tombstone-fenced session removal, retired-bot deletion, and Stage 2 startup SQLite purge scheduling.
 *
 * Stage 1 removes a session from `SessionsDoc` and writes a `DeletedDoc` tombstone in one atomic commit, aborts and
 * drains live runs, uploads, schedules, and watches, and leaves managed files (`uploads/`, `worktrees/`) intact on disk
 * until explicit Stage 2 startup purge succeeds (`sqlite-purge.ts`).
 */
import { randomUUID } from "node:crypto";
import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, InboxDoc, type TaskId, type Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import {
    BackgroundDoc,
    BotPoliciesDoc,
    DeletedDoc,
    HooksDoc,
    type RemovedSession,
    RepoWatchesDoc,
    SamskaraSnapshotDoc,
    ScheduleDoc,
    type SessionMeta,
    SessionsDoc,
    WatchDoc,
} from "../../storage/docs.ts";
import { describe, HttpError } from "../../runtime/errors.ts";
import { BotMailRelayDoc } from "../../nadi/bots/coordination/intercom-docs.ts";
import { DelegationsDoc } from "../../nadi/bots/coordination/delegation-provenance.ts";
import { GroupsDoc } from "../../nadi/bots/coordination/group-docs.ts";
import {
    checkCompactSpace,
    clearPendingPurge,
    databaseStats,
    durableNextSeq,
    estimateConversationBytesMap,
    MAX_COUNTED,
    readLastPurge,
    readPendingPurge,
    uploadRetention,
    writeLastPurge,
    writePendingPurge,
} from "../../storage/sqlite-purge.ts";
import {
    managedName,
    preflightWorktreeRelease,
    reconcileWorktreeReleases,
    type Worktree,
} from "../../work/code/worktrees.ts";

const context = BACKGROUND_CONTEXT;

const DAY = 24 * 60 * 60 * 1000;
const IGNORED_STAYS = "Its worktree has git-ignored files. Move or delete them first.";

/** Schedules that will still send something: a one-time routine that ran will not. */
function pendingCount(schedules: object): number {
    return (Object.values(schedules) as { ended?: unknown }[]).filter(
        (item) => item.ended === undefined,
    ).length;
}

export const MAX_SESSIONS = 500;

/** `ignored`: one or more git-ignored files exist, which `git worktree remove` would delete. Only `clean` goes. */
export type WorktreeState = "clean" | "changes" | "shared" | "busy" | "ignored";

export type UploadEstimate = {
    bytes: number;
    removableBytes: number;
    retainedBytes: number;
    kept: boolean;
};

export type SessionPlan = {
    id: number;
    title: string;
    updatedAt: number;
    archived: boolean;
    bot?: { id: string; name: string; fileBacked: boolean };
    blocked?: string;
    worktree?: { path: string; branch: string; bytes: number; state: WorktreeState };
    uploads: UploadEstimate;
    /** Approximate bytes used by this session's transcript and documents in `pocket.sqlite`. */
    dbBytes: number;
    ends: {
        schedules: number;
        prWatch: boolean;
        hooks: number;
        repoWatches: number;
        background: number;
    };
};

export type CleanupOutcome = { id: number; done: boolean; why?: string; bytes?: number };

type DrainStatus = "complete" | "pending";

/** Removal from the app and durable drain completion are separate outcomes. */
type RemoveOutcome =
    | { id: number; done: true; drain: DrainStatus; why?: never }
    | { id: number; done: false; drain?: never; why: string };

export type ScheduledPurgeSummary = {
    sessions: number;
    compact: boolean;
    requestedAt: number;
};

export type LastPurgeSummary = {
    completedAt: number;
    purgedSessions: number;
    keptForForks: number;
    skippedSessions: number;
    compacted: boolean;
    freedBytes: number;
    fileBytesFreed: number;
    afterBytes: number;
    error?: string;
};

export type StorageStatus = {
    fileBytes: number;
    freeBytes: number;
    availableBytes: number;
    estimatedCompactBytes: number;
    largeDatabase: boolean;
    pendingPurge: number;
    retainedByForks: number;
    scheduledPurge: ScheduledPurgeSummary | null;
    lastPurge: LastPurgeSummary | null;
};

export type RemoveResult = {
    outcomes: RemoveOutcome[];
};

export type CleanupJobPhase = "removing" | "done" | "failed";

export type CleanupJob = {
    id: string;
    kind: "remove";
    phase: CleanupJobPhase;
    detail: string;
    completed: number;
    total: number;
    removedCount: number;
    pendingDrainCount: number;
    failedCount: number;
    firstError?: string;
    startedAt: number;
    finishedAt?: number;
    error?: string;
};

export type RemoveOptions = {
    bulk?: boolean;
    includeRetiredBot?: boolean;
};

function removalDetail(job: CleanupJob): string {
    const { removedCount, pendingDrainCount, failedCount } = job;
    const parts = [`Removed ${removedCount} ${removedCount === 1 ? "session" : "sessions"}.`];
    const drainedCount = removedCount - pendingDrainCount;

    if (drainedCount > 0) {
        parts.push(`${drainedCount} with cleanup complete.`);
    }

    if (pendingDrainCount > 0) {
        parts.push(`${pendingDrainCount} with cleanup pending.`);
    }

    if (failedCount > 0) {
        parts.push(`${failedCount} stayed.`);
    }

    return parts.join(" ");
}

const yieldTurn = (): Promise<void> => new Promise((done) => setImmediate(done));

function noUploads(): UploadEstimate {
    return { bytes: 0, removableBytes: 0, retainedBytes: 0, kept: false };
}

/**
 * Checks `DeletedDoc` inside a durable transaction `tx` for `id` or any of its runtime-ownership ancestors
 * (`ownership.kind === "conversation"` or `ownership.kind === "task"` -> owning task's conversation).
 * NEVER walks `forkedFrom`, so tombstoning intermediate fork `B` in `A -> B -> C` never blocks surviving fork `C`.
 */
export async function isDeletedInTx(tx: Tx, id: ConversationId): Promise<boolean> {
    const items = (await tx.doc(DeletedDoc)).items;

    if (Object.keys(items).length === 0) {
        return false;
    }

    const tombstoned = new Set<number>();

    for (const [key, record] of Object.entries(items)) {
        const root = Number(key);

        if (Number.isSafeInteger(root) && root > 0) {
            tombstoned.add(root);
        }

        for (const each of record.conversations) {
            tombstoned.add(each);
        }
    }

    let current: ConversationId | undefined = id;

    for (let depth = 0; depth < 32 && current !== undefined; depth++) {
        if (tombstoned.has(Number(current))) {
            return true;
        }

        const record = await tx.conversation(current);

        // Strictly follow runtime ownership (`owner.conversationId`), NEVER fork lineage (`parent` / `forkedFrom`).
        current = record?.owner?.conversationId;
    }

    return false;
}

/** Links not followed; 0 when it is not there. */
async function sizeOf(path: string): Promise<number> {
    let bytes = 0;
    let counted = 0;

    const walk = async (folder: string): Promise<void> => {
        let dir;

        try {
            dir = await opendir(folder);
        } catch {
            return;
        }

        for await (const entry of dir) {
            if (++counted > MAX_COUNTED) {
                return;
            }

            const full = join(folder, entry.name);

            if (entry.isDirectory()) {
                await walk(full);
            } else {
                bytes += (await lstat(full).catch(() => undefined))?.size ?? 0;
            }
        }
    };

    const top = await lstat(path).catch(() => undefined);

    if (top === undefined) {
        return 0;
    }

    if (!top.isDirectory()) {
        return top.size;
    }

    await walk(path);

    return bytes;
}

function deletionGuard(meta: SessionMeta, ends: SessionPlan["ends"], bulk?: boolean) {
    if (meta.worktree?.environment === "computer" && !meta.worktree.release) {
        return "Release its worktree first.";
    }

    return bulk ? activeWorkReason(ends, "bulk") : undefined;
}

function activeWorkReason(
    ends: SessionPlan["ends"],
    action: "bulk" | "release",
): string | undefined {
    const reasons: string[] = [];

    if (ends.schedules > 0) {
        reasons.push(
            ends.schedules === 1
                ? "1 active/pending schedule"
                : `${ends.schedules} active/pending schedules`,
        );
    }

    if (ends.hooks > 0) {
        reasons.push(ends.hooks === 1 ? "1 active webhook" : `${ends.hooks} active webhooks`);
    }

    if (ends.repoWatches > 0) {
        reasons.push(
            ends.repoWatches === 1
                ? "1 active repository watch"
                : `${ends.repoWatches} active repository watches`,
        );
    }

    if (ends.prWatch) {
        reasons.push("an active PR watch");
    }

    if (ends.background > 0) {
        reasons.push(
            ends.background === 1
                ? "1 active background task"
                : `${ends.background} active background tasks`,
        );
    }

    if (reasons.length === 0) {
        return undefined;
    }

    if (action === "release") {
        return `Before releasing the worktree, stop or cancel ${reasons.join(", ")}.`;
    }

    return `Skipped in bulk cleanup: still has ${reasons.join(", ")}. Remove it individually to cancel them.`;
}

type GuardSnapshots = {
    sessions: Record<string, SessionMeta>;
    deleted: Record<string, RemovedSession>;
    hooks: { target: number }[];
    watches: { target: number }[];
    delegations: Record<
        string,
        {
            source: ConversationId;
            route: { target: ConversationId; bot: string; anchor?: ConversationId };
            sender?: { id: string };
            lineage?: string[];
            outcome?: string;
            settledAt?: number;
        }
    >;
    groups: Record<
        string,
        {
            members: string[];
            round?: { asking?: string };
            parked?: Record<string, unknown>;
            waiting?: { members: string[] }[];
        }
    >;
};

/** Direct policy and fork ancestor session IDs referenced by a live session or tombstone. */
function ancestryParents(
    meta:
        | Pick<SessionMeta, "forkedFrom" | "botStartedFrom" | "linkedFrom" | "profileSession">
        | undefined,
): number[] {
    if (meta === undefined) {
        return [];
    }

    const parents: number[] = [];

    if (meta.forkedFrom !== undefined) {
        parents.push(meta.forkedFrom.id);
    }

    if (meta.botStartedFrom !== undefined) {
        parents.push(meta.botStartedFrom);
    }

    if (meta.linkedFrom !== undefined) {
        parents.push(meta.linkedFrom.id);
    }

    if (meta.profileSession !== undefined) {
        parents.push(meta.profileSession.anchor);
    }

    return parents;
}

/** Checks every v1 Nadi retired-bot deletion guard against committed snapshots or live transaction docs. */
function botDeletionBlocker(
    id: number,
    meta: SessionMeta,
    includeRetiredBot: boolean,
    docs: Pick<GuardSnapshots, "sessions" | "deleted" | "delegations" | "groups">,
): string | undefined {
    const bot = meta.bot;

    if (bot === undefined) {
        return undefined;
    }

    if (bot.main === true) {
        return "The main bot cannot be deleted.";
    }

    if (!includeRetiredBot) {
        return "Retired bots are excluded from bulk cleanup and must be deleted individually.";
    }

    if (meta.archived !== true) {
        return "Retire the bot first. Archiving only its chat does not qualify it for deletion.";
    }

    if (bot.file !== undefined && bot.fileClaimReleased !== true) {
        return "File-backed retired bots cannot be deleted while tied to an agent file. Remove or rebind the agent file first.";
    }

    for (const [otherKey, other] of Object.entries(docs.sessions)) {
        const otherId = Number(otherKey);

        if (otherId === id) {
            continue;
        }

        const seen = new Set<number>([otherId]);
        const stack = ancestryParents(other);

        while (stack.length > 0) {
            const parentId = stack.pop()!;

            if (parentId === id) {
                return "Surviving sessions still reference this retired bot. Remove them first.";
            }

            if (seen.has(parentId)) {
                continue;
            }

            seen.add(parentId);
            const node = docs.sessions[String(parentId)] ?? docs.deleted[String(parentId)];

            for (const next of ancestryParents(node)) {
                stack.push(next);
            }
        }
    }

    for (const receipt of Object.values(docs.delegations)) {
        if (receipt.settledAt !== undefined || receipt.outcome !== undefined) {
            continue;
        }

        if (
            Number(receipt.source) === id ||
            Number(receipt.route.target) === id ||
            (receipt.route.anchor !== undefined && Number(receipt.route.anchor) === id) ||
            receipt.route.bot === bot.id ||
            receipt.sender?.id === bot.id ||
            receipt.lineage?.includes(bot.id) === true
        ) {
            return "Unsettled delegations still reference this retired bot.";
        }
    }

    for (const group of Object.values(docs.groups)) {
        const activeRound =
            group.round !== undefined ||
            (group.waiting?.length ?? 0) > 0 ||
            Object.keys(group.parked ?? {}).length > 0;

        if (!activeRound) {
            continue;
        }

        if (
            group.members.includes(bot.id) ||
            group.round?.asking === bot.id ||
            group.parked?.[bot.id] !== undefined ||
            group.waiting?.some((item) => item.members.includes(bot.id)) === true
        ) {
            return "An active group round still references this retired bot.";
        }
    }

    return undefined;
}

export class SessionCleanup {
    readonly #app: NadiApp;
    #resuming: Promise<void> | undefined;
    #job: CleanupJob | undefined;

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /** Current or most recent background cleanup job, for live progress polling. */
    jobStatus(userId: string): CleanupJob | null {
        this.#requireOwner(userId);

        return this.#job === undefined ? null : { ...this.#job };
    }

    #isJobRunning(): boolean {
        return (
            this.#job !== undefined && this.#job.phase !== "done" && this.#job.phase !== "failed"
        );
    }

    #requireOwner(userId: string): void {
        const user = this.#app.config.userById(userId);

        if (user?.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can clean up sessions.");
        }
    }

    #ids(ids: readonly unknown[]): ConversationId[] {
        if (!Array.isArray(ids) || ids.length > MAX_SESSIONS) {
            throw new HttpError(400, `Name 1 to ${MAX_SESSIONS} sessions.`);
        }

        return [...new Set(ids)].map((id) => {
            if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
                throw new HttpError(400, "A session id is a number.");
            }

            return id as unknown as ConversationId;
        });
    }

    /**
     * Archived non-anchor sessions (`meta.archived === true && meta.bot === undefined`) not updated for
     * `olderThanDays`, oldest first, capped at `MAX_SESSIONS`.
     */
    archivedSessionIds(userId: string, olderThanDays: number): number[] {
        this.#requireOwner(userId);

        if (!Number.isInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > 3650) {
            throw new HttpError(400, "Say how many days old, 0 to 3650.");
        }

        const before = this.#app.now() - olderThanDays * DAY;

        return Object.entries(this.#app.sessionCatalogue())
            .filter(
                ([, meta]) =>
                    meta.archived === true && meta.bot === undefined && meta.updatedAt <= before,
            )
            .sort(([, a], [, b]) => a.updatedAt - b.updatedAt)
            .slice(0, MAX_SESSIONS)
            .map(([id]) => Number(id));
    }

    async #worktree(id: ConversationId, worktree: Worktree): Promise<SessionPlan["worktree"]> {
        if (worktree.release === "released") {
            return undefined;
        }

        const state = await preflightWorktreeRelease(this.#app, id, worktree);

        return {
            path: worktree.path,
            branch: worktree.branch,
            bytes: worktree.environment === "computer" ? 0 : await sizeOf(worktree.path),
            state,
        };
    }

    async #uploadEstimate(id: number, retained: boolean): Promise<UploadEstimate> {
        const folder = this.#app.managedStorage.folder("uploads", String(id));

        if (folder === undefined) {
            return noUploads();
        }

        const bytes = await sizeOf(folder);

        return retained
            ? { bytes, removableBytes: 0, retainedBytes: bytes, kept: true }
            : { bytes, removableBytes: bytes, retainedBytes: 0, kept: false };
    }

    async #docs(): Promise<GuardSnapshots> {
        const snapshot = this.#app.harness.snapshot.bind(this.#app.harness);

        return {
            sessions: (await snapshot(SessionsDoc, context))?.items ?? {},
            deleted: (await snapshot(DeletedDoc, context))?.items ?? {},
            hooks: Object.values((await snapshot(HooksDoc, context))?.items ?? {}),
            watches: Object.values((await snapshot(RepoWatchesDoc, context))?.items ?? {}),
            delegations: (await snapshot(DelegationsDoc, context))?.items ?? {},
            groups: (await snapshot(GroupsDoc, context))?.groups ?? {},
        };
    }

    async #planOne(
        id: ConversationId,
        docs: GuardSnapshots,
        options: {
            bulk?: boolean;
            includeRetiredBot?: boolean;
            dbBytesByConversation?: ReadonlyMap<number, number>;
        } = {},
    ): Promise<SessionPlan | undefined> {
        const app = this.#app;
        const meta = app.sessionMeta(id);

        if (meta === undefined) {
            return undefined;
        }

        const tree = app.conversationsOf(id);
        const numbers = new Set(tree.map(Number));
        let schedules = 0;
        let prWatch = false;
        let background = 0;

        for (const each of tree) {
            schedules += pendingCount(await app.schedules.list(each));

            if (!prWatch && (await app.watches.get(each))?.status === "watching") {
                prWatch = true;
            }

            const bgDoc = await app.harness.snapshot(BackgroundDoc, each, context);

            for (const item of Object.values(bgDoc?.items ?? {})) {
                if (item.status === "running" || item.status === "starting") {
                    background++;
                }
            }
        }

        const hooks = docs.hooks.filter((hook) => numbers.has(hook.target)).length;
        const repoWatches = docs.watches.filter((watch) => numbers.has(watch.target)).length;
        const ends: SessionPlan["ends"] = { schedules, prWatch, hooks, repoWatches, background };

        let worktree: SessionPlan["worktree"];
        let unverified: string | undefined;

        if (meta.worktree !== undefined) {
            try {
                worktree = await this.#worktree(id, meta.worktree);
            } catch {
                unverified = "Its worktree could not be verified.";
            }
        }

        const busy = tree.some((each) => app.isBusy(each));
        const botBlocked = botDeletionBlocker(
            Number(id),
            meta,
            options.includeRetiredBot === true,
            docs,
        );
        const deletionBlocked = deletionGuard(meta, ends, options.bulk);
        const blocked =
            botBlocked ??
            (meta.archived !== true
                ? "Archive it first."
                : busy
                  ? "Pi is working in it. Stop it first."
                  : (deletionBlocked ??
                    (worktree?.state === "busy"
                        ? "Pi is working in its worktree. Stop it first."
                        : worktree?.state === "changes"
                          ? "Its worktree has uncommitted changes. Commit or discard them first."
                          : worktree?.state === "ignored"
                            ? IGNORED_STAYS
                            : unverified)));

        let dbBytes = 0;

        if (options.dbBytesByConversation !== undefined) {
            for (const convId of numbers) {
                dbBytes += options.dbBytesByConversation.get(convId) ?? 0;
            }
        }

        return {
            id: Number(id),
            title: meta.title ?? meta.bot?.name ?? "New session",
            updatedAt: meta.updatedAt,
            archived: meta.archived === true,
            ...(meta.bot === undefined
                ? {}
                : {
                      bot: {
                          id: meta.bot.id,
                          name: meta.bot.name,
                          fileBacked:
                              meta.bot.file !== undefined && meta.bot.fileClaimReleased !== true,
                      },
                  }),
            ...(blocked === undefined ? {} : { blocked }),
            ...(worktree === undefined ? {} : { worktree }),
            uploads: noUploads(),
            dbBytes,
            ends,
        };
    }

    /** Computes a removal plan for the named sessions without mutating anything. */
    async plan(
        userId: string,
        ids: readonly unknown[],
        options: RemoveOptions = {},
    ): Promise<SessionPlan[]> {
        this.#requireOwner(userId);
        const chosen = this.#ids(ids);
        const docs = await this.#docs();
        const sqlite = this.#app.sqliteDatabase();
        const allConvIds: number[] = [];

        for (const id of chosen) {
            if (this.#app.sessionMeta(id) !== undefined) {
                for (const each of this.#app.conversationsOf(id)) {
                    allConvIds.push(Number(each));
                }
            }
        }

        const dbBytesByConversation =
            sqlite === undefined
                ? undefined
                : await estimateConversationBytesMap(sqlite.db, allConvIds).catch(() => undefined);
        const plans: SessionPlan[] = [];

        for (const id of chosen) {
            const plan = await this.#planOne(id, docs, {
                bulk: options.bulk,
                includeRetiredBot: options.includeRetiredBot,
                dbBytesByConversation,
            });

            if (plan !== undefined) {
                plans.push(plan);
            }
        }

        const deleted = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};
        const retention = uploadRetention(
            docs.sessions,
            deleted,
            new Set(plans.filter((plan) => !plan.blocked).map((plan) => plan.id)),
        );

        for (const plan of plans) {
            for (const each of this.#app.conversationsOf(plan.id as unknown as ConversationId)) {
                const uploads = await this.#uploadEstimate(
                    Number(each),
                    plan.blocked !== undefined || retention(Number(each)) !== undefined,
                ).catch(() => ({ ...noUploads(), kept: true }));

                plan.uploads.bytes += uploads.bytes;
                plan.uploads.removableBytes += uploads.removableBytes;
                plan.uploads.retainedBytes += uploads.retainedBytes;
                plan.uploads.kept ||= uploads.kept;
            }
        }

        return plans;
    }

    /** Removes only clean unshared worktrees: sessions, branches, and transcripts stay. */
    async cleanUp(userId: string, ids: readonly unknown[]): Promise<CleanupOutcome[]> {
        this.#requireOwner(userId);
        const user = this.#app.config.userById(userId)!;
        const outcomes: CleanupOutcome[] = [];

        for (const id of this.#ids(ids)) {
            const meta = this.#app.sessionMeta(id);

            if (meta?.archived !== true || meta.bot !== undefined) {
                outcomes.push({
                    id: Number(id),
                    done: false,
                    why: "It is not an archived session.",
                });
                continue;
            }

            if (meta.worktree === undefined) {
                outcomes.push({ id: Number(id), done: false, why: "It has no worktree." });
                continue;
            }

            try {
                const bytes = (await this.#worktree(id, meta.worktree))?.bytes ?? 0;

                await this.#app.commands.removeWorktree(id, user);
                outcomes.push({ id: Number(id), done: true, bytes });
            } catch (error) {
                outcomes.push({ id: Number(id), done: false, why: describe(error) });
            }
        }

        return outcomes;
    }

    /** Explicit owner action to delete one eligible retired bot anchor. */
    async removeBot(userId: string, id: unknown): Promise<RemoveOutcome> {
        this.#requireOwner(userId);
        const [validated] = this.#ids([id]);
        const meta = this.#app.sessionMeta(validated!);

        if (meta === undefined) {
            throw new HttpError(404, "No such bot.");
        }

        if (meta.bot === undefined) {
            throw new HttpError(400, "That session is not a bot.");
        }

        const [outcome] = await this.remove(userId, [Number(validated!)], {
            bulk: false,
            includeRetiredBot: true,
        });

        if (outcome === undefined || !outcome.done) {
            throw new HttpError(409, outcome?.why ?? "This retired bot cannot be deleted.");
        }

        return outcome;
    }

    /** Each is checked again first: one that cannot go now stays, with why. */
    async remove(
        userId: string,
        ids: readonly unknown[],
        options: RemoveOptions = {},
    ): Promise<RemoveOutcome[]> {
        return (await this.removeWithStats(userId, ids, options)).outcomes;
    }

    /** Starts a background Stage 1 removal job so large batches never hit proxy timeouts. */
    startRemove(userId: string, ids: readonly unknown[], options: RemoveOptions = {}): CleanupJob {
        this.#requireOwner(userId);

        if (this.#isJobRunning()) {
            throw new HttpError(409, "A session cleanup job is already running.");
        }

        const validated = this.#ids(ids);
        const job: CleanupJob = {
            id: randomUUID(),
            kind: "remove",
            phase: "removing",
            detail: `Removing 0 of ${validated.length} ${validated.length === 1 ? "session" : "sessions"}…`,
            completed: 0,
            total: validated.length,
            removedCount: 0,
            pendingDrainCount: 0,
            failedCount: 0,
            startedAt: Date.now(),
        };

        this.#job = job;
        void this.#runRemoveWithProgress(userId, validated, options, job)
            .then(() => {
                job.phase = "done";
                job.detail = removalDetail(job);
                job.finishedAt = Date.now();
            })
            .catch((error: unknown) => {
                job.phase = "failed";
                job.error = describe(error);
                job.detail = job.error;
                job.finishedAt = Date.now();
            });

        return { ...job };
    }

    /** Removes the chosen sessions into `DeletedDoc` tombstones (Stage 1; files & SQLite rows stay until Stage 2 purge). */
    async removeWithStats(
        userId: string,
        ids: readonly unknown[],
        options: RemoveOptions = {},
    ): Promise<RemoveResult> {
        this.#requireOwner(userId);

        return this.#runRemoveWithProgress(userId, this.#ids(ids), options);
    }

    async #runRemoveWithProgress(
        userId: string,
        named: readonly ConversationId[],
        options: RemoveOptions,
        job?: CleanupJob,
    ): Promise<RemoveResult> {
        await this.#resuming?.catch(() => undefined);

        const depth = (id: ConversationId) => {
            let count = 0;

            for (let at = this.#app.forkedFrom(id); at !== undefined && count < 64; count++) {
                at = this.#app.forkedFrom(at.id as unknown as ConversationId);
            }

            return count;
        };

        // Forks before the sessions they came from.
        const chosen = [...named].sort((a, b) => depth(b) - depth(a));
        const removed = new Set<number>();
        const outcomes = new Map<number, RemoveOutcome>();

        for (let index = 0; index < chosen.length; index++) {
            const id = chosen[index]!;
            let outcome: RemoveOutcome;

            try {
                outcome = await this.#removeOne(
                    userId,
                    id,
                    new Set([...removed, Number(id)]),
                    options,
                );
            } catch (error) {
                outcome = { id: Number(id), done: false, why: describe(error) };
            }

            if (outcome.done) {
                removed.add(Number(id));
            }

            outcomes.set(Number(id), outcome);

            if (job !== undefined) {
                job.completed = index + 1;

                if (outcome.done) {
                    job.removedCount++;
                    job.pendingDrainCount += Number(outcome.drain === "pending");
                } else {
                    job.failedCount++;
                    job.firstError ??= outcome.why;
                }

                job.detail = `Removing ${job.completed} of ${job.total} ${job.total === 1 ? "session" : "sessions"}…`;

                if ((index + 1) % 5 === 0) {
                    await yieldTurn();
                }
            }
        }

        return {
            outcomes: named.map((id) => outcomes.get(Number(id))!),
        };
    }

    /** Check the session and its helpers in the transaction that removes or fences them. */
    async requireInactive(
        tx: Tx,
        conversations: readonly ConversationId[],
        action: "bulk" | "release",
    ) {
        const numbers = new Set(conversations.map(Number));
        const hooksDoc = await tx.doc(HooksDoc);
        const watchesDoc = await tx.doc(RepoWatchesDoc);
        let scheduleCount = 0;
        let hasPrWatch = false;
        let backgroundCount = 0;

        for (const conv of conversations) {
            scheduleCount += pendingCount((await tx.doc(ScheduleDoc, conv)).items);

            if (!hasPrWatch && (await tx.doc(WatchDoc, conv)).watch?.status === "watching") {
                hasPrWatch = true;
            }

            const bgDoc = await tx.doc(BackgroundDoc, conv);

            for (const item of Object.values(bgDoc.items)) {
                if (item.status === "running" || item.status === "starting") {
                    backgroundCount++;
                }
            }
        }

        const hookCount = Object.values(hooksDoc.items).filter((hook) =>
            numbers.has(hook.target),
        ).length;
        const repoWatchCount = Object.values(watchesDoc.items).filter((watch) =>
            numbers.has(watch.target),
        ).length;
        const skip = activeWorkReason(
            {
                schedules: scheduleCount,
                prWatch: hasPrWatch,
                hooks: hookCount,
                repoWatches: repoWatchCount,
                background: backgroundCount,
            },
            action,
        );

        if (skip !== undefined) {
            throw new HttpError(409, skip);
        }
    }

    async #removeOne(
        userId: string,
        id: ConversationId,
        leaving: ReadonlySet<number>,
        options: RemoveOptions,
    ): Promise<RemoveOutcome> {
        const app = this.#app;
        const docs = await this.#docs();
        const plan = await this.#planOne(id, docs, {
            bulk: options.bulk,
            includeRetiredBot: options.includeRetiredBot,
        });

        if (plan === undefined) {
            return { id: Number(id), done: false, why: "There is no such session." };
        }

        if (plan.blocked !== undefined) {
            return { id: Number(id), done: false, why: plan.blocked };
        }

        const conversations = app.conversationsOf(id);
        const tree = conversations.map(Number);
        const numbers = new Set(tree);
        const watchTasks: TaskId[] = [];

        if (tree.some((each) => app.isBusy(each as unknown as ConversationId))) {
            return { id: Number(id), done: false, why: "Pi is working in it. Stop it first." };
        }

        await app.harness.commit(async (tx) => {
            const sessionsDoc = await tx.doc(SessionsDoc);
            const meta = sessionsDoc.items[String(id)];

            if (meta === undefined) {
                throw new HttpError(404, "There is no such session.");
            }

            // A Group binds its rooms: removing one would break the Group, so it stays.
            if (meta.groupRoom !== undefined) {
                throw new HttpError(409, "A Group's room is kept with its Group.");
            }

            const deleted = await tx.doc(DeletedDoc);
            const delegationsDoc = await tx.doc(DelegationsDoc);
            const groupsDoc = await tx.doc(GroupsDoc);
            const botBlocked = botDeletionBlocker(
                Number(id),
                meta,
                options.includeRetiredBot === true,
                {
                    sessions: sessionsDoc.items,
                    deleted: deleted.items,
                    delegations: delegationsDoc.items,
                    groups: groupsDoc.groups,
                },
            );

            if (botBlocked !== undefined) {
                throw new HttpError(409, botBlocked);
            }

            if (meta.archived !== true) {
                throw new HttpError(409, "Archive it first.");
            }

            const hooksDoc = await tx.doc(HooksDoc);
            const watchesDoc = await tx.doc(RepoWatchesDoc);

            if (options.bulk === true) {
                await this.requireInactive(tx, conversations, "bulk");
            }

            const retention = uploadRetention(sessionsDoc.items, deleted.items, leaving);
            const keepUploads = tree.filter((each) => retention(each) !== undefined);
            const worktree = plan.worktree?.state === "clean" ? meta.worktree : undefined;

            if (
                worktree !== undefined &&
                (worktree.path !== plan.worktree?.path || worktree.branch !== plan.worktree.branch)
            ) {
                throw new HttpError(409, "The session worktree changed during cleanup.");
            }

            const folders: NonNullable<RemovedSession["folders"]> = { uploads: {} };

            for (const each of tree) {
                const name = String(each);

                folders.uploads[name] = app.managedStorage.capture("uploads", name);
            }

            if (worktree !== undefined && !worktree.environment) {
                folders.worktree = app.managedStorage.capture(
                    "worktrees",
                    managedName(app.managedStorage.canonicalDataDir, worktree),
                );
            }

            // Atomically remove from SessionsDoc and write tombstone into DeletedDoc.
            delete sessionsDoc.items[String(id)];

            // Prune ONLY matching receipt keys in pendingProfileSessions and routineCreates.
            if (sessionsDoc.pendingProfileSessions !== undefined) {
                for (const [key, entry] of Object.entries(sessionsDoc.pendingProfileSessions)) {
                    if (numbers.has(entry.id) || numbers.has(entry.anchor)) {
                        delete sessionsDoc.pendingProfileSessions[key];
                    }
                }
            }

            if (sessionsDoc.routineCreates !== undefined) {
                for (const [key, receipt] of Object.entries(sessionsDoc.routineCreates)) {
                    if (numbers.has(receipt.sessionId) || numbers.has(receipt.anchor)) {
                        delete sessionsDoc.routineCreates[key];
                    }
                }
            }

            const record: RemovedSession = {
                ...(meta.title === undefined ? {} : { title: meta.title }),
                cwd: meta.cwd,
                ...(meta.forkedFrom === undefined ? {} : { forkedFrom: meta.forkedFrom }),
                ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom }),
                ...(meta.botStartedFrom === undefined
                    ? {}
                    : { botStartedFrom: meta.botStartedFrom }),
                ...(meta.profileSession === undefined
                    ? {}
                    : { profileSession: meta.profileSession }),
                ...(meta.bot === undefined ? {} : { bot: meta.bot, botId: meta.bot.id }),
                conversations: tree,
                folders,
                by: userId,
                at: Date.now(),
                ...(worktree === undefined ? {} : { worktree }),
                ...(keepUploads.length === 0 ? {} : { keepUploads }),
            };

            deleted.items[String(id)] = record;

            for (const [key, hook] of Object.entries(hooksDoc.items)) {
                if (numbers.has(hook.target)) {
                    delete hooksDoc.items[key];
                }
            }

            for (const [key, watch] of Object.entries(watchesDoc.items)) {
                if (numbers.has(watch.target)) {
                    watchTasks.push(watch.taskId);
                    delete watchesDoc.items[key];
                }
            }

            const policies = await tx.doc(BotPoliciesDoc);

            for (const convId of tree) {
                const convKey = String(convId);

                if (policies.sessionFile !== undefined) {
                    delete policies.sessionFile[convKey];
                }

                if (policies.derivedSkills !== undefined) {
                    delete policies.derivedSkills[convKey];
                }

                if (policies.derivedPreloadSkills !== undefined) {
                    delete policies.derivedPreloadSkills[convKey];
                }

                for (const workers of [policies.namedChildren, policies.selfWorkers]) {
                    delete workers?.[convKey];
                }

                // Clear the logical persisted Samskara copy at chat removal; physical purge follows normal retention.
                delete (await tx.doc(SamskaraSnapshotDoc, convId as ConversationId)).snapshot;
            }

            if (meta.bot !== undefined) {
                const botId = meta.bot.id;

                delete policies.bots[botId];

                for (const group of Object.values(groupsDoc.groups)) {
                    if (group.members.includes(botId)) {
                        group.members = group.members.filter((member) => member !== botId);
                    }
                }

                const relay = await tx.doc(BotMailRelayDoc);

                for (const pair of Object.keys(relay.pairs)) {
                    if (pair.split("|").includes(botId)) {
                        delete relay.pairs[pair];
                    }
                }
            }
        }, context);

        return {
            id: Number(id),
            done: true,
            drain: await this.#drainRemoved(id, tree, watchTasks),
        };
    }

    /** Removal has committed; a later failure can only make drain completion unconfirmed. */
    async #drainRemoved(
        id: ConversationId,
        tree: readonly number[],
        watchTasks: readonly TaskId[],
    ): Promise<DrainStatus> {
        const app = this.#app;

        try {
            // Immediately abort and drain any in-flight upload streams for the tombstoned conversations.
            await app.drainUploads(tree);

            for (const task of watchTasks) {
                await app.harness.abortTask(task, context).catch(() => undefined);
            }

            const record = (await app.harness.snapshot(DeletedDoc, context))?.items[String(id)];

            if (record !== undefined && (await this.#finish(id, record))) {
                return "complete";
            }
        } catch (error) {
            app.log(
                `Session ${String(id)} was removed, but cleanup could not be confirmed: ${describe(error)}`,
            );
        }

        return "pending";
    }

    /**
     * Stage 1 finish: discovers all owned sub-conversations, aborts and drains ALL live runs, background tasks,
     * queued inbox submissions (including `onAbort: "keep"`), schedules, PR watches, uploads, and browser pages,
     * verifies zero active tasks/submissions remain, and stamps `done` ONLY when drain succeeds cleanly.
     * Does NOT unlink managed files (`uploads/`, `worktrees/`) — those stay intact until Stage 2 purge succeeds.
     */
    async #finish(id: ConversationId, record: RemovedSession): Promise<boolean> {
        const app = this.#app;
        const left: string[] = [];

        const step = async (what: string, run: () => Promise<unknown>) => {
            try {
                await run();
            } catch (error) {
                left.push(`${what}: ${describe(error)}`);
            }
        };

        const discovered = new Set<number>([Number(id), ...record.conversations]);

        const discoverSubtree = async (): Promise<void> => {
            const scanned = new Set<number>();

            for (;;) {
                const pending = [...discovered].filter((conv) => !scanned.has(conv));

                if (pending.length === 0) {
                    break;
                }

                await app.harness.commit(async (tx) => {
                    for (const owner of pending) {
                        scanned.add(owner);
                        let cursor;

                        do {
                            const page = await tx.scanConversations(
                                { ownerConversationId: owner as unknown as ConversationId },
                                200,
                                cursor,
                            );

                            for (const child of page.items) {
                                discovered.add(Number(child.id));
                            }

                            cursor = page.next;
                        } while (cursor !== undefined);
                    }
                }, context);

                const inspected = await app.harness.inspect(context);
                const taskIds = inspected.tasks
                    .filter((task) => discovered.has(Number(task.record.conversationId)))
                    .map((task) => task.record.id);

                if (taskIds.length > 0) {
                    await app.harness.commit(async (tx) => {
                        for (const taskId of taskIds) {
                            let cursor;

                            do {
                                const page = await tx.scanConversations(
                                    { ownerTaskId: taskId },
                                    200,
                                    cursor,
                                );

                                for (const child of page.items) {
                                    discovered.add(Number(child.id));
                                }

                                cursor = page.next;
                            } while (cursor !== undefined);
                        }
                    }, context);
                }
            }
        };

        await step("subtree discovery", discoverSubtree);

        const allIds = [...discovered];

        await step("in-flight uploads", () => app.drainUploads(allIds));

        for (const each of allIds) {
            const conversation = each as unknown as ConversationId;

            await step("its detached background tasks", () =>
                app.background.stopAllForRemoval(conversation),
            );

            await step("its schedules", async () => {
                for (const schedule of await app.schedules.list(conversation)) {
                    await app.schedules.cancel(conversation, schedule.id);
                }
            });

            await step("its PR watch", () => app.watches.stop(conversation));
            await step("its browser page", () => app.browsers.close(each));

            await step("its durable run and background tasks", async () => {
                const handle = await app.harness.conversation(conversation, context);

                if (handle !== undefined) {
                    await handle.abort(context, { background: true });
                }
            });

            await step("its queued inbox", async () => {
                const inbox = await app.harness.snapshot(InboxDoc, conversation, context);

                for (const item of inbox?.items ?? []) {
                    await app.harness.abortSubmission(item.id, context, conversation);
                }
            });
        }

        await step("remaining durable tasks and submissions", async () => {
            await discoverSubtree();
            const inspection = await app.harness.inspect(context);
            const remainingTasks = inspection.tasks.filter((task) =>
                discovered.has(Number(task.record.conversationId)),
            );

            for (const task of remainingTasks) {
                await app.harness.abortTask(task.record.id, context);
            }

            for (const task of remainingTasks) {
                await app.harness.waitForTask(task.record.id, context);
            }

            const afterTasks = await app.harness.inspect(context);

            for (const submission of afterTasks.submissions) {
                if (discovered.has(Number(submission.conversationId))) {
                    await app.harness.abortSubmission(
                        submission.id,
                        context,
                        submission.conversationId,
                    );
                }
            }

            const finalCheck = await app.harness.inspect(context);
            const stillLiveTasks = finalCheck.tasks.filter((task) =>
                discovered.has(Number(task.record.conversationId)),
            );
            const stillLiveSubmissions = finalCheck.submissions.filter((submission) =>
                discovered.has(Number(submission.conversationId)),
            );

            if (stillLiveTasks.length > 0 || stillLiveSubmissions.length > 0) {
                throw new Error(
                    `Still active after abort: ${stillLiveTasks.length} task(s), ${stillLiveSubmissions.length} submission(s).`,
                );
            }
        });

        return this.#recordDrain(id, discovered, left);
    }

    async #recordDrain(
        id: ConversationId,
        discovered: ReadonlySet<number>,
        left: string[],
    ): Promise<boolean> {
        const app = this.#app;

        if (left.length > 0) {
            app.log(
                `Session ${String(id)} was removed, but some cleanup failed: ${left.join("; ")}`,
            );
        }

        return app.harness.commit(async (tx) => {
            const item = (await tx.doc(DeletedDoc)).items[String(id)];

            if (item !== undefined) {
                const merged = new Set([...item.conversations, ...discovered]);

                item.conversations = [...merged];

                if (left.length === 0) {
                    item.done = Date.now();
                    delete item.left;
                } else {
                    // Leave `done` unset so restart recovery (`resume()`) retries cleanly and Stage 2 refuses to purge.
                    item.left = left;
                }
            }

            return item !== undefined && left.length === 0;
        }, context);
    }

    async #eligibleForPurge(): Promise<{
        eligible: Record<string, number[]>;
        retainedByForks: number;
    }> {
        const sessions = (await this.#app.harness.snapshot(SessionsDoc, context))?.items ?? {};
        const items = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};
        const unpurged = Object.entries(items).filter(
            ([, record]) => record.done !== undefined && record.purged === undefined,
        );

        // Identify removed sessions still in the fork or bot-policy ancestry of any surviving session.
        const retained = new Set<string>();

        for (const [sessionKey, meta] of Object.entries(sessions)) {
            const seen = new Set<number>([Number(sessionKey)]);
            const stack = ancestryParents(meta);

            while (stack.length > 0) {
                const parentId = stack.pop()!;

                if (seen.has(parentId)) {
                    continue;
                }

                seen.add(parentId);
                const key = String(parentId);

                if (items[key] !== undefined && items[key]!.purged === undefined) {
                    retained.add(key);
                }

                const node = sessions[key] ?? items[key];

                for (const next of ancestryParents(node)) {
                    stack.push(next);
                }
            }
        }

        const eligible: Record<string, number[]> = {};
        let retainedByForks = 0;

        for (const [key, record] of unpurged) {
            if (retained.has(key)) {
                retainedByForks++;
            } else if (record.conversations.length > 0) {
                eligible[key] = [...record.conversations];
            }
        }

        return { eligible, retainedByForks };
    }

    /** Current database disk usage, removed sessions awaiting purge, and any scheduled startup maintenance. */
    async storageStatus(userId: string): Promise<StorageStatus> {
        this.#requireOwner(userId);
        const sqlite = this.#app.sqliteDatabase();
        const stats =
            sqlite === undefined
                ? {
                      fileBytes: 0,
                      freeBytes: 0,
                      availableBytes: 0,
                      estimatedCompactBytes: 0,
                      largeDatabase: false,
                  }
                : await databaseStats(sqlite.db, sqlite.path);
        const { eligible, retainedByForks } = await this.#eligibleForPurge();
        const pending = readPendingPurge(this.#app.dataDir);
        const last = readLastPurge(this.#app.dataDir);

        return {
            fileBytes: stats.fileBytes,
            freeBytes: stats.freeBytes,
            availableBytes: stats.availableBytes,
            estimatedCompactBytes: stats.estimatedCompactBytes,
            largeDatabase: stats.largeDatabase,
            pendingPurge: Object.keys(eligible).length,
            retainedByForks,
            scheduledPurge:
                pending === undefined
                    ? null
                    : {
                          sessions: Object.keys(pending.groups).length,
                          compact: pending.compact,
                          requestedAt: pending.requestedAt,
                      },
            lastPurge:
                last === undefined
                    ? null
                    : {
                          completedAt: last.completedAt,
                          purgedSessions: last.purgedKeys.length,
                          keptForForks: last.keptKeys.length,
                          skippedSessions: last.skippedKeys?.length ?? 0,
                          compacted: last.compacted,
                          freedBytes: last.freedBytes,
                          fileBytesFreed: last.fileBytesFreed ?? 0,
                          afterBytes: last.afterBytes,
                          ...(last.error === undefined ? {} : { error: last.error }),
                      },
        };
    }

    /**
     * Schedules a pre-open SQLite purge (and optional `VACUUM`, default `compact: false`) for the next server restart.
     * Nothing is deleted from SQLite while Pi Durable's `Harness` is open.
     */
    async schedulePurge(
        userId: string,
        options: {
            compact?: boolean;
            availableBytesOverride?: number;
            tempAvailableBytesOverride?: number;
        } = {},
    ): Promise<ScheduledPurgeSummary> {
        this.#requireOwner(userId);
        await this.#resuming?.catch(() => undefined);

        const compact = options.compact === true;
        const { eligible } = await this.#eligibleForPurge();
        const sessions = Object.keys(eligible).length;

        if (sessions === 0 && !compact) {
            throw new HttpError(400, "There are no removed sessions waiting to be purged.");
        }

        const sqlite = this.#app.sqliteDatabase();

        if (sqlite === undefined) {
            throw new HttpError(409, "The database is not open.");
        }

        if (compact) {
            try {
                await checkCompactSpace(sqlite.db, sqlite.path, {
                    availableBytesOverride: options.availableBytesOverride,
                    tempAvailableBytesOverride: options.tempAvailableBytesOverride,
                });
            } catch (error) {
                throw new HttpError(409, describe(error));
            }
        }

        const requestedAt = Date.now();
        const nextSeq = await durableNextSeq(sqlite.db);

        writePendingPurge(this.#app.dataDir, {
            version: 1,
            requestedAt,
            requestedBy: userId,
            compact,
            groups: eligible,
            nextSeq,
        });

        return { sessions, compact, requestedAt };
    }

    /** Cancels a scheduled startup database purge before the server restarts. */
    cancelPurge(userId: string): { cancelled: boolean } {
        this.#requireOwner(userId);

        return { cancelled: clearPendingPurge(this.#app.dataDir) };
    }

    /** Records `purged` timestamps in `DeletedDoc` for any rows purged before Pi Durable opened on this startup. */
    async #syncLastStartupPurge(): Promise<void> {
        const last = readLastPurge(this.#app.dataDir);

        if (last === undefined || last.synced || last.purgedKeys.length === 0) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(DeletedDoc);

            for (const key of last.purgedKeys) {
                const item = doc.items[key];

                if (item !== undefined && item.purged === undefined) {
                    item.purged = last.completedAt;
                }
            }
        }, context);
        writeLastPurge(this.#app.dataDir, { ...last, synced: true });
    }

    /** Finishes crash-interrupted Stage 1 removals and records any pre-open Stage 2 startup purge. */
    resume(): Promise<void> {
        const work = this.#runResume();

        this.#resuming = work;

        return work.finally(() => {
            if (this.#resuming === work) {
                this.#resuming = undefined;
            }
        });
    }

    async #runResume(): Promise<void> {
        await reconcileWorktreeReleases(this.#app);
        await this.#syncLastStartupPurge().catch((error: unknown) =>
            this.#app.log(`Could not record startup database purge: ${describe(error)}`),
        );
        const items = (await this.#app.harness.snapshot(DeletedDoc, context))?.items ?? {};

        for (const [key, record] of Object.entries(items)) {
            if (record.done === undefined) {
                await this.#finish(Number(key) as unknown as ConversationId, record).catch(
                    (error: unknown) =>
                        this.#app.log(`A session's removal could not go on: ${describe(error)}`),
                );
            }
        }
    }
}
