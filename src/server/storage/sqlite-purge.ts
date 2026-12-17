/**
 * Startup-only deletion of removed sessions from Nadi's SQLite database (`pocket.sqlite`), deferred cleanup of their
 * managed files (`uploads/`, `worktrees/`), and optional disk compaction (`VACUUM`).
 *
 * Pi Durable caches conversations and document trackers while its `Harness` is open, so SQLite rows are NEVER deleted
 * behind a running `Harness`. Instead, when the owner schedules a purge from Session cleanup, Nadi writes
 * `<dataDir>/pending-purge.json`. On the next server startup — BEFORE `SqliteStorage.open()` and `Harness.open()` are
 * called — `runStartupPurgeIfScheduled()` verifies the exact Pi Durable 1.8.0 schema and DB-level `SessionsDoc` /
 * `DeletedDoc` tombstones, deletes eligible removed sessions in one atomic transaction, unlinks only unretained managed
 * files after SQLite deletion succeeds, optionally runs `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)`, and writes
 * `<dataDir>/last-purge.json` so `SessionCleanup.resume()` can mark those entries `purged` through a normal commit.
 *
 * Safety invariants:
 * - Never touches `pocket.sqlite` for writes while `Harness` is open.
 * - Never auto-purges or auto-VACUUMs on upgrade without explicit owner action (`pending-purge.json`).
 * - Never trusts `pending-purge.json` or `next_seq` blindly: reads `pocket.sessions` and `pocket.deleted` directly
 *   inside the target SQLite database and skips any candidate still live or lacking a `done && !purged` tombstone.
 * - Never touches `durable_metadata`, `durable_schema`, or `scope_kind = 'session'` documents.
 * - Never deletes any conversation with a non-terminal task or an active (`queued`/`placed`) submission.
 * - Never deletes any conversation referenced (directly or transitively) via `parent.conversationId`,
 *   `owner_conversation_id`, or `owner_task_id` (`noid-evals` trials) by any surviving conversation.
 */
import {
    existsSync,
    readFileSync,
    renameSync,
    rmSync,
    statfsSync,
    statSync,
    writeFileSync,
} from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, opendir, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { apply, type Op } from "@earendil-works/chord/delta";
import type { JsonObject } from "@earendil-works/pi-durable";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { RemovedSession, SessionMeta, SessionsCatalogue } from "./docs.ts";
import { describe } from "../runtime/errors.ts";
import { onComputer } from "../nadi/computer/computer.ts";
import { HOST_GIT } from "../work/code/git.ts";
import { type ManagedFolderProof, ManagedStorage } from "../work/files/managed-storage.ts";
import { checkoutState, inWorktree, managedName } from "../work/code/worktrees.ts";

/** Maximum IDs per `json_each(?)` batch to keep statement payloads modest even for huge sessions. */
const CHUNK = 5_000;

/** Databases above 256 MiB show an explicit pause/space warning and confirmation before scheduling `VACUUM`. */
export const LARGE_DATABASE_BYTES = 256 * 1024 * 1024;

export const PENDING_PURGE_FILE = "pending-purge.json";
export const LAST_PURGE_FILE = "last-purge.json";

/** Maximum files walked when inspecting a managed folder tree. */
export const MAX_COUNTED = 200_000;

const EXPECTED_TABLES = [
    "durable_schema",
    "durable_metadata",
    "record_ids",
    "conversations",
    "entries",
    "tasks",
    "submissions",
    "documents",
    "document_revisions",
] as const;

export type PendingPurgePlan = {
    version: 1;
    requestedAt: number;
    requestedBy: string;
    compact: boolean;
    /** Map of `DeletedDoc` key -> conversation IDs authorized for pre-open SQLite purge. */
    groups: Record<string, number[]>;
    /** Pi Durable's `next_seq` when the plan was made. */
    nextSeq: number;
};

export type LastPurgeRecord = {
    version: 1;
    completedAt: number;
    purgedKeys: string[];
    purgedConversations: number[];
    keptKeys: string[];
    skippedKeys?: string[];
    skippedReasons?: Record<string, string>;
    rowsDeleted: number;
    fileBytesFreed?: number;
    fileErrors?: string[];
    compacted: boolean;
    beforeBytes: number;
    afterBytes: number;
    freedBytes: number;
    synced: boolean;
    error?: string;
};

export type DatabaseStats = {
    fileBytes: number;
    freeBytes: number;
    availableBytes: number;
    estimatedCompactBytes: number;
    largeDatabase: boolean;
};

export type PurgeResult = {
    /** Keys from `groups` whose rows are now absent from SQLite (purged now or already absent). */
    purgedKeys: string[];
    /** Conversation IDs whose rows were deleted in this pass. */
    purgedConversations: number[];
    /** Keys from `groups` kept because a live fork/child/task still references them or a task is not terminal. */
    keptKeys: string[];
    rowsDeleted: number;
};

export type CompactResult = {
    beforeBytes: number;
    afterBytes: number;
    freedBytes: number;
};

export type UploadHold = "all" | undefined;
export type UploadRetention = (owner: number) => UploadHold;

function validId(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Which conversation upload folders must stay on disk because a surviving session (or its `forkedFrom` lineage walking
 * through `DeletedDoc` tombstones) may still read them. A damaged catalogue retains all uploads rather than losing files.
 */
export function uploadRetention(
    sessions: Record<string, SessionMeta> | undefined,
    deleted: Record<string, RemovedSession>,
    leaving: ReadonlySet<number>,
): UploadRetention {
    const holds = new Set<number>();
    let unknownOwner = sessions === undefined;

    for (const [key, meta] of Object.entries(sessions ?? {})) {
        const id = Number(key);

        if (leaving.has(id)) {
            continue;
        }

        holds.add(id);

        if (meta.forkedFrom === undefined) {
            continue;
        }

        const seen = new Set<number>([id]);
        let link: { id: number } | undefined = meta.forkedFrom;

        while (link !== undefined) {
            if (!validId(link.id) || seen.has(link.id)) {
                unknownOwner = true;
                break;
            }

            seen.add(link.id);
            holds.add(link.id);
            const source: SessionMeta | RemovedSession | undefined =
                sessions?.[String(link.id)] ?? deleted[String(link.id)];

            if (source === undefined) {
                // A missing record can hide an earlier fork ancestor whose uploads are still read.
                unknownOwner = true;
                break;
            }

            link = source.forkedFrom;
        }
    }

    return (owner) => (unknownOwner || holds.has(owner) ? "all" : undefined);
}

/** Pi Durable's commit counter: it only moves forward. */
export async function durableNextSeq(db: NodeSqliteDatabase): Promise<number> {
    const hasMetadata = (await db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'durable_metadata'",
    )) as { name?: string } | undefined;

    if (hasMetadata === undefined) {
        return 0;
    }

    const row = (await db.get("SELECT next_seq AS seq FROM durable_metadata")) as
        { seq?: number | bigint } | undefined;

    return Number(row?.seq ?? 0);
}

function fileSizeOrZero(path: string): number {
    try {
        return statSync(path).size;
    } catch {
        return 0;
    }
}

/** Total bytes on disk for `pocket.sqlite` plus its WAL and SHM sidecars. */
export function sqliteDiskBytes(dbPath: string): number {
    return (
        fileSizeOrZero(dbPath) + fileSizeOrZero(`${dbPath}-wal`) + fileSizeOrZero(`${dbPath}-shm`)
    );
}

/** Free bytes available to non-root users on the filesystem containing `path`, or `undefined` if unavailable. */
export function availableDiskBytes(path: string): number | undefined {
    try {
        const stats = statfsSync(path);

        return Number(stats.bavail) * Number(stats.bsize);
    } catch {
        return undefined;
    }
}

/**
 * Conservative estimate of free disk space required on the database filesystem for `VACUUM` in WAL mode:
 * SQLite writes the compacted database into the WAL (plus temporary journal/scratch space) before truncating.
 */
export function requiredCompactSpaceBytes(fileBytes: number, freeBytes: number): number {
    const compactedEstimate = Math.max(0, fileBytes - freeBytes);

    return Math.ceil(compactedEstimate * 1.35) + 32 * 1024 * 1024;
}

/** Current database size on disk, unused freelist bytes, and available disk space. */
export async function databaseStats(
    db: NodeSqliteDatabase,
    dbPath: string,
): Promise<DatabaseStats> {
    const pageSizeRow = (await db.get("PRAGMA page_size")) as { page_size?: number } | undefined;
    const freelistRow = (await db.get("PRAGMA freelist_count")) as
        { freelist_count?: number } | undefined;
    const pageSize = Number(pageSizeRow?.page_size ?? 0);
    const freelistCount = Number(freelistRow?.freelist_count ?? 0);
    const fileBytes = sqliteDiskBytes(dbPath);
    const freeBytes = pageSize * freelistCount;
    const availableBytes = availableDiskBytes(dirname(dbPath)) ?? 0;

    return {
        fileBytes,
        freeBytes,
        availableBytes,
        estimatedCompactBytes: requiredCompactSpaceBytes(fileBytes, freeBytes),
        largeDatabase: fileBytes > LARGE_DATABASE_BYTES,
    };
}

/**
 * Estimates stored payload bytes in SQLite for each conversation ID in one batched pass (indexed GROUP BY queries),
 * instead of issuing per-session scans when planning cleanup of hundreds of sessions.
 */
export async function estimateConversationBytesMap(
    db: NodeSqliteDatabase,
    conversationIds: readonly number[],
): Promise<Map<number, number>> {
    const unique = [...new Set(conversationIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
    const totals = new Map<number, number>();

    if (unique.length === 0) {
        return totals;
    }

    const add = (rows: unknown[]) => {
        for (const row of rows as { id: number; bytes: number | null }[]) {
            const id = Number(row.id);
            const bytes = Number(row.bytes ?? 0);

            if (bytes > 0) {
                totals.set(id, (totals.get(id) ?? 0) + bytes);
            }
        }
    };

    for (let offset = 0; offset < unique.length; offset += CHUNK) {
        const json = JSON.stringify(unique.slice(offset, offset + CHUNK));

        add(
            await db.all(
                `SELECT id, LENGTH(record) AS bytes FROM conversations WHERE id IN (SELECT value FROM json_each(?))`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT conversation_id AS id, SUM(LENGTH(record)) AS bytes FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?)) GROUP BY conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT owner_id AS id, SUM(LENGTH(record)) AS bytes FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?)) GROUP BY owner_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT d.owner_id AS id, SUM(LENGTH(r.content)) AS bytes FROM documents d JOIN document_revisions r ON r.document_id = d.id WHERE d.scope_kind = 'conversation' AND d.owner_id IN (SELECT value FROM json_each(?)) GROUP BY d.owner_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT t.conversation_id AS id, SUM(LENGTH(d.record)) AS bytes FROM tasks t JOIN documents d ON d.scope_kind = 'task' AND d.owner_id = t.id WHERE t.conversation_id IN (SELECT value FROM json_each(?)) GROUP BY t.conversation_id`,
                json,
            ),
        );
        add(
            await db.all(
                `SELECT t.conversation_id AS id, SUM(LENGTH(r.content)) AS bytes FROM tasks t JOIN documents d ON d.scope_kind = 'task' AND d.owner_id = t.id JOIN document_revisions r ON r.document_id = d.id WHERE t.conversation_id IN (SELECT value FROM json_each(?)) GROUP BY t.conversation_id`,
                json,
            ),
        );
    }

    return totals;
}

async function runChunkedDelete(
    tx: { runCounted(sql: string, ...params: unknown[]): Promise<number> },
    sql: string,
    ids: readonly number[],
): Promise<number> {
    let deleted = 0;

    for (let offset = 0; offset < ids.length; offset += CHUNK) {
        deleted += await tx.runCounted(sql, JSON.stringify(ids.slice(offset, offset + CHUNK)));
    }

    return deleted;
}

async function queryChunkedIds(
    tx: { all(sql: string, ...params: unknown[]): Promise<unknown[]> },
    sql: string,
    ids: readonly number[],
): Promise<number[]> {
    const out: number[] = [];

    for (let offset = 0; offset < ids.length; offset += CHUNK) {
        const rows = (await tx.all(sql, JSON.stringify(ids.slice(offset, offset + CHUNK)))) as {
            id: number;
        }[];

        for (const row of rows) {
            out.push(Number(row.id));
        }
    }

    return out;
}

/**
 * Verifies that `db` matches the exact Pi Durable 1.8.0 SQLite schema before pre-open reads or deletes.
 * Returns `"empty"` for a brand-new database without durable tables, `"ok"` when exact schema matches,
 * or `{ error }` when the schema differs.
 */
export async function verifyDurableSqliteSchema(
    db: NodeSqliteDatabase,
): Promise<"ok" | "empty" | { error: string }> {
    const tableRows = (await db.all(`SELECT name FROM sqlite_master WHERE type = 'table'`)) as {
        name: string;
    }[];
    const tables = new Set(tableRows.map((row) => row.name));

    if (!tables.has("durable_schema") && !tables.has("conversations")) {
        return "empty";
    }

    for (const expected of EXPECTED_TABLES) {
        if (!tables.has(expected)) {
            return {
                error: `Unexpected SQLite schema: table "${expected}" is missing (expected Pi Durable 1.8.0 schema v${CURRENT_SQLITE_SCHEMA_VERSION}).`,
            };
        }
    }

    const versionRow = (await db.get(`SELECT version FROM durable_schema WHERE singleton = 1`)) as
        { version?: number | bigint } | undefined;
    const version = versionRow?.version === undefined ? undefined : Number(versionRow.version);

    if (version !== CURRENT_SQLITE_SCHEMA_VERSION) {
        return {
            error: `Unexpected durable_schema version ${String(version)} (expected ${CURRENT_SQLITE_SCHEMA_VERSION} for Pi Durable 1.8.0).`,
        };
    }

    const convCols = (await db.all(`PRAGMA table_info(conversations)`)) as { name: string }[];
    const colNames = new Set(convCols.map((col) => col.name));

    if (!colNames.has("owner_conversation_id") || !colNames.has("owner_task_id")) {
        return {
            error: "Unexpected conversations table columns (missing owner_conversation_id or owner_task_id).",
        };
    }

    return "ok";
}

/**
 * Materializes a live `scope_kind = 'session'` document directly from SQLite (`documents` + `document_revisions`)
 * before `SqliteStorage.open()` / `Harness.open()`. Mirrors `SqliteStorage.materializeDocument()`.
 */
export async function readSessionDocFromSqlite<T extends JsonObject>(
    db: NodeSqliteDatabase,
    kind: string,
): Promise<T | undefined> {
    // Schema 3 (Pi Durable 1.8.0) stores indexed strings (`documents.kind`) as plain text; schema 2 stored them as
    // JSON string literals. Only the current schema gets here: `verifyDurableSqliteSchema` refuses any other.
    const docRow = (await db.get(
        `SELECT id FROM documents
         WHERE kind = ? AND scope_kind = 'session' AND family = 0 AND retired_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 1`,
        kind,
    )) as { id?: number | bigint } | undefined;

    if (docRow?.id === undefined) {
        return undefined;
    }

    const docId = Number(docRow.id);
    const base = (await db.get(
        `SELECT seq, kind, version, content FROM document_revisions
         WHERE document_id = ? AND kind = 'base'
         ORDER BY seq DESC LIMIT 1`,
        docId,
    )) as { seq: number | bigint; kind: string; version: number; content: string } | undefined;

    if (base === undefined) {
        throw new Error(`Session document "${kind}" (${docId}) is missing a base revision.`);
    }

    let value = JSON.parse(base.content) as JsonObject;
    const tail = (await db.all(
        `SELECT seq, kind, version, content FROM document_revisions
         WHERE document_id = ? AND seq > ?
         ORDER BY seq ASC`,
        docId,
        Number(base.seq),
    )) as { seq: number | bigint; kind: string; version: number; content: string }[];

    for (const revision of tail) {
        if (revision.kind !== "delta" || revision.version !== base.version) {
            throw new Error(
                `Session document "${kind}" (${docId}) crosses a stored version boundary without a base.`,
            );
        }

        value = apply(value, JSON.parse(revision.content) as readonly Op[]) as JsonObject;
    }

    return value as T;
}

/**
 * Deletes every eligible removed session group from Pi Durable's SQLite tables in one atomic transaction.
 * Groups still referenced by any surviving fork/child/task (`parent.conversationId`, `owner_conversation_id`,
 * `owner_task_id`) or still holding a non-terminal task or active submission are left intact and reported in `keptKeys`.
 */
export async function purgeConversationsFromSqlite(
    db: NodeSqliteDatabase,
    groups: ReadonlyMap<string, readonly number[]>,
): Promise<PurgeResult> {
    if (groups.size === 0) {
        return { purgedKeys: [], purgedConversations: [], keptKeys: [], rowsDeleted: 0 };
    }

    return db.transaction(async (tx) => {
        const allConvRows = (await tx.all(
            `SELECT id, owner_conversation_id AS ownerId, owner_task_id AS ownerTaskId, json_extract(record, '$.parent.conversationId') AS parentId FROM conversations`,
        )) as {
            id: number;
            ownerId: number | null;
            ownerTaskId: number | null;
            parentId: number | null;
        }[];

        const allTaskOwners = (await tx.all(
            `SELECT id, conversation_id AS conversationId FROM tasks`,
        )) as { id: number; conversationId: number }[];
        const taskOwnerConv = new Map<number, number>();

        for (const row of allTaskOwners) {
            taskOwnerConv.set(Number(row.id), Number(row.conversationId));
        }

        const convInfo = new Map<
            number,
            {
                ownerId: number | null;
                ownerTaskId: number | null;
                ownerTaskConvId: number | null;
                parentId: number | null;
            }
        >();
        const ownedBy = new Map<number, number[]>();

        const addOwned = (owner: number, child: number) => {
            const list = ownedBy.get(owner) ?? [];

            list.push(child);
            ownedBy.set(owner, list);
        };

        for (const row of allConvRows) {
            const id = Number(row.id);
            const ownerId = row.ownerId === null ? null : Number(row.ownerId);
            const ownerTaskId = row.ownerTaskId === null ? null : Number(row.ownerTaskId);
            const ownerTaskConvId =
                ownerTaskId === null ? null : (taskOwnerConv.get(ownerTaskId) ?? null);
            const parentId = row.parentId === null ? null : Number(row.parentId);

            convInfo.set(id, { ownerId, ownerTaskId, ownerTaskConvId, parentId });

            if (ownerId !== null) {
                addOwned(ownerId, id);
            }

            if (ownerTaskConvId !== null) {
                addOwned(ownerTaskConvId, id);
            }
        }

        // Expand each group with any owned subagents or task-owned (`owner_task_id`) trial conversations in SQLite.
        const expanded = new Map<string, Set<number>>();
        const alreadyAbsent: string[] = [];

        for (const [key, seedIds] of groups) {
            const set = new Set<number>();
            const queue = seedIds.filter((id) => convInfo.has(id));

            while (queue.length > 0) {
                const current = queue.pop()!;

                if (set.has(current)) {
                    continue;
                }

                set.add(current);

                for (const child of ownedBy.get(current) ?? []) {
                    if (!set.has(child)) {
                        queue.push(child);
                    }
                }
            }

            if (set.size === 0) {
                alreadyAbsent.push(key);
            } else {
                expanded.set(key, set);
            }
        }

        if (expanded.size === 0) {
            return {
                purgedKeys: alreadyAbsent,
                purgedConversations: [],
                keptKeys: [],
                rowsDeleted: 0,
            };
        }

        const allCandidateIds = [...new Set([...expanded.values()].flatMap((set) => [...set]))];

        // Refuse to purge any group that still has a non-terminal task or an active submission.
        const activeConvIds = new Set<number>();

        for (let offset = 0; offset < allCandidateIds.length; offset += CHUNK) {
            const json = JSON.stringify(allCandidateIds.slice(offset, offset + CHUNK));
            const busyTasks = (await tx.all(
                `SELECT DISTINCT conversation_id AS id FROM tasks WHERE status != 'terminal' AND conversation_id IN (SELECT value FROM json_each(?))`,
                json,
            )) as { id: number }[];
            const activeSubs = (await tx.all(
                `SELECT DISTINCT conversation_id AS id FROM submissions WHERE status IN ('queued', 'placed') AND conversation_id IN (SELECT value FROM json_each(?))`,
                json,
            )) as { id: number }[];

            for (const row of busyTasks) {
                activeConvIds.add(Number(row.id));
            }

            for (const row of activeSubs) {
                activeConvIds.add(Number(row.id));
            }
        }

        // Fixed-point retention: keep any group that has active work OR is needed by any surviving conversation
        // via fork lineage (`parentId`), conversation ownership (`ownerId`), or task ownership (`ownerTaskConvId`).
        const activeKeys = new Set<string>();
        const keptKeys = new Set<string>();

        for (const [key, set] of expanded) {
            if ([...set].some((id) => activeConvIds.has(id))) {
                keptKeys.add(key);
            } else {
                activeKeys.add(key);
            }
        }

        let changed = true;

        while (changed) {
            changed = false;
            const candidateSet = new Set<number>();

            for (const key of activeKeys) {
                for (const id of expanded.get(key)!) {
                    candidateSet.add(id);
                }
            }

            const protectedIds = new Set<number>();
            const walk: number[] = [];

            for (const id of convInfo.keys()) {
                if (!candidateSet.has(id)) {
                    protectedIds.add(id);
                    walk.push(id);
                }
            }

            while (walk.length > 0) {
                const current = walk.pop()!;
                const info = convInfo.get(current);

                if (info === undefined) {
                    continue;
                }

                // Protect ancestors (fork parent, owning conversation, owning task's conversation).
                for (const ancestor of [info.parentId, info.ownerId, info.ownerTaskConvId]) {
                    if (ancestor !== null && !protectedIds.has(ancestor)) {
                        protectedIds.add(ancestor);
                        walk.push(ancestor);
                    }
                }

                // Protect owned descendants (subagents and `owner_task_id` trial conversations of surviving sessions).
                for (const child of ownedBy.get(current) ?? []) {
                    if (!protectedIds.has(child)) {
                        protectedIds.add(child);
                        walk.push(child);
                    }
                }
            }

            for (const key of [...activeKeys]) {
                const set = expanded.get(key)!;

                if ([...set].some((id) => protectedIds.has(id))) {
                    activeKeys.delete(key);
                    keptKeys.add(key);
                    changed = true;
                }
            }
        }

        const purgeIds = [...new Set([...activeKeys].flatMap((key) => [...expanded.get(key)!]))];

        if (purgeIds.length === 0) {
            return {
                purgedKeys: alreadyAbsent,
                purgedConversations: [],
                keptKeys: [...keptKeys],
                rowsDeleted: 0,
            };
        }

        const taskIds = await queryChunkedIds(
            tx,
            `SELECT id FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const entryIds = await queryChunkedIds(
            tx,
            `SELECT id FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const submissionIds = await queryChunkedIds(
            tx,
            `SELECT id FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const convDocIds = await queryChunkedIds(
            tx,
            `SELECT id FROM documents WHERE scope_kind = 'conversation' AND owner_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        const taskDocIds =
            taskIds.length === 0
                ? []
                : await queryChunkedIds(
                      tx,
                      `SELECT id FROM documents WHERE scope_kind = 'task' AND owner_id IN (SELECT value FROM json_each(?))`,
                      taskIds,
                  );
        const docIds = [...new Set([...convDocIds, ...taskDocIds])];
        const recordIds = [
            ...new Set([...purgeIds, ...taskIds, ...entryIds, ...submissionIds, ...docIds]),
        ];

        let rowsDeleted = 0;

        if (docIds.length > 0) {
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM document_revisions WHERE document_id IN (SELECT value FROM json_each(?))`,
                docIds,
            );
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM documents WHERE id IN (SELECT value FROM json_each(?))`,
                docIds,
            );
        }

        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM entries WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM submissions WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM tasks WHERE conversation_id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );
        rowsDeleted += await runChunkedDelete(
            tx,
            `DELETE FROM conversations WHERE id IN (SELECT value FROM json_each(?))`,
            purgeIds,
        );

        if (recordIds.length > 0) {
            rowsDeleted += await runChunkedDelete(
                tx,
                `DELETE FROM record_ids WHERE id IN (SELECT value FROM json_each(?))`,
                recordIds,
            );
        }

        return {
            purgedKeys: [...alreadyAbsent, ...activeKeys],
            purgedConversations: purgeIds,
            keptKeys: [...keptKeys],
            rowsDeleted,
        };
    });
}

function formatMiB(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) {
        return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    }

    return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

function writeJsonAtomic(file: string, value: unknown): void {
    const tmp = `${file}.${process.pid}.tmp`;

    writeFileSync(tmp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
    renameSync(tmp, file);
}

export function readPendingPurge(dataDir: string): PendingPurgePlan | undefined {
    const file = join(dataDir, PENDING_PURGE_FILE);

    if (!existsSync(file)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<PendingPurgePlan>;

        if (
            parsed.version !== 1 ||
            typeof parsed.requestedAt !== "number" ||
            typeof parsed.requestedBy !== "string" ||
            typeof parsed.compact !== "boolean" ||
            typeof parsed.nextSeq !== "number" ||
            !Number.isFinite(parsed.nextSeq) ||
            parsed.groups === null ||
            typeof parsed.groups !== "object"
        ) {
            return undefined;
        }

        const groups: Record<string, number[]> = {};

        for (const [key, list] of Object.entries(parsed.groups)) {
            if (Array.isArray(list)) {
                const clean = list.filter(
                    (id): id is number =>
                        typeof id === "number" && Number.isSafeInteger(id) && id > 0,
                );

                if (clean.length > 0) {
                    groups[key] = clean;
                }
            }
        }

        return {
            version: 1,
            requestedAt: parsed.requestedAt,
            requestedBy: parsed.requestedBy,
            compact: parsed.compact,
            groups,
            nextSeq: parsed.nextSeq,
        };
    } catch {
        return undefined;
    }
}

export function writePendingPurge(dataDir: string, plan: PendingPurgePlan): void {
    writeJsonAtomic(join(dataDir, PENDING_PURGE_FILE), plan);
}

export function clearPendingPurge(dataDir: string): boolean {
    const file = join(dataDir, PENDING_PURGE_FILE);

    if (!existsSync(file)) {
        return false;
    }

    rmSync(file, { force: true });

    return true;
}

export function readLastPurge(dataDir: string): LastPurgeRecord | undefined {
    const file = join(dataDir, LAST_PURGE_FILE);

    if (!existsSync(file)) {
        return undefined;
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<LastPurgeRecord>;

        if (
            parsed.version !== 1 ||
            typeof parsed.completedAt !== "number" ||
            !Array.isArray(parsed.purgedKeys)
        ) {
            return undefined;
        }

        return parsed as LastPurgeRecord;
    } catch {
        return undefined;
    }
}

export function writeLastPurge(dataDir: string, record: LastPurgeRecord): void {
    writeJsonAtomic(join(dataDir, LAST_PURGE_FILE), record);
}

/** Validates sufficient free space on both the database filesystem and `tmpdir()` before running `VACUUM`. */
export async function checkCompactSpace(
    db: NodeSqliteDatabase,
    dbPath: string,
    options: { availableBytesOverride?: number; tempAvailableBytesOverride?: number } = {},
): Promise<DatabaseStats> {
    const stats = await databaseStats(db, dbPath);
    const available = options.availableBytesOverride ?? availableDiskBytes(dirname(dbPath));
    const needed = stats.estimatedCompactBytes;

    if (available !== undefined && available < needed) {
        throw new Error(
            `Not enough free disk space to compact database (need about ${formatMiB(needed)} free, ${formatMiB(available)} available). You can still purge removed sessions without compacting and SQLite will reuse their space automatically.`,
        );
    }

    const tempAvail = options.tempAvailableBytesOverride ?? availableDiskBytes(tmpdir());
    const tempNeeded = Math.max(0, stats.fileBytes - stats.freeBytes) + 32 * 1024 * 1024;

    if (tempAvail !== undefined && tempAvail < tempNeeded) {
        throw new Error(
            `Not enough free temporary space in ${tmpdir()} to compact database (need about ${formatMiB(tempNeeded)} free, ${formatMiB(tempAvail)} available). You can still purge removed sessions without compacting and SQLite will reuse their space automatically.`,
        );
    }

    return stats;
}

/**
 * Rewrites `pocket.sqlite` to release free pages back to the OS and truncates the WAL file.
 * Verifies sufficient free disk space first so compacting a large database can never fill the user's drive.
 */
export async function compactSqliteDatabase(
    db: NodeSqliteDatabase,
    dbPath: string,
    options: { availableBytesOverride?: number; tempAvailableBytesOverride?: number } = {},
): Promise<CompactResult> {
    const stats = await checkCompactSpace(db, dbPath, options);
    const beforeBytes = stats.fileBytes;

    await db.exec("VACUUM");
    await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const afterBytes = sqliteDiskBytes(dbPath);

    return {
        beforeBytes,
        afterBytes,
        freedBytes: Math.max(0, beforeBytes - afterBytes),
    };
}

/** Unlinks a flat managed uploads folder after verifying its birth-time proof; refuses unexpected layouts. */
async function unlinkVerifiedUploadFolder(
    storage: ManagedStorage,
    convId: number,
    proof: ManagedFolderProof | undefined,
): Promise<number> {
    const checkedFolder = () => storage.verifiedFolder("uploads", String(convId), proof);
    const folder = checkedFolder();

    if (folder === undefined) {
        return 0;
    }

    const entries = new Map<string, Pick<BigIntStats, "size" | "dev" | "ino" | "ctimeNs">>();
    const dir = await opendir(folder);

    for await (const entry of dir) {
        if (!entry.isFile() || entries.size >= MAX_COUNTED) {
            return 0;
        }

        const stat = await lstat(join(folder, entry.name), { bigint: true });

        if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) {
            return 0;
        }

        const { size, dev, ino, ctimeNs } = stat;

        entries.set(entry.name, { size, dev, ino, ctimeNs });
    }

    let removedBytes = 0;

    for (const [name, stat] of entries) {
        const path = join(folder, name);
        const current = await lstat(path, { bigint: true });

        if (
            checkedFolder() !== folder ||
            current.dev !== stat.dev ||
            current.ino !== stat.ino ||
            current.ctimeNs !== stat.ctimeNs
        ) {
            throw new Error("Upload file changed during purge.");
        }

        await unlink(path);
        removedBytes += Number(stat.size);
    }

    if (checkedFolder() !== folder) {
        throw new Error("Upload folder changed during purge.");
    }

    await rmdir(folder);

    return removedBytes;
}

/** Computer paths must never reach Host filesystem checks, even with a stale proof. */
function hostWorktree(record: RemovedSession) {
    const tree = record.worktree;

    return tree && tree.environment === undefined && !onComputer(tree.path) ? tree : undefined;
}

/**
 * Unlinks managed files (`uploads/<conv>` and verified clean unshared `worktrees/<name>`) ONLY AFTER SQLite purge
 * succeeded, preserving surviving fork upload chains (`A -> B -> C`) and shared worktrees.
 */
async function unlinkPurgedFiles(
    storage: ManagedStorage,
    purgedKeys: readonly string[],
    liveSessions: Record<string, SessionMeta>,
    deletedItems: Record<string, RemovedSession>,
): Promise<{ bytesFreed: number; errors: string[] }> {
    const retention = uploadRetention(liveSessions, deletedItems, new Set());
    let bytesFreed = 0;
    const errors: string[] = [];

    const liveCwds = Object.values(liveSessions)
        .filter((meta) => !onComputer(meta.cwd))
        .map((meta) => meta.cwd);

    for (const key of purgedKeys) {
        const record = deletedItems[key];

        if (record === undefined) {
            continue;
        }

        const tree = hostWorktree(record);

        if (tree && record.folders?.worktree !== undefined) {
            try {
                if (liveCwds.some((cwd) => inWorktree(tree, cwd))) {
                    // Shared with a surviving session: never remove.
                } else {
                    const name = managedName(storage.canonicalDataDir, tree);
                    const folder = storage.verifiedFolder(
                        "worktrees",
                        name,
                        record.folders.worktree,
                    );

                    if (folder !== undefined) {
                        const state = await checkoutState(tree, HOST_GIT);

                        if (
                            state === "clean" &&
                            storage.verifiedFolder("worktrees", name, record.folders.worktree) ===
                                folder
                        ) {
                            await HOST_GIT.git(tree.source, ["worktree", "remove", folder]);
                        }
                    }
                }
            } catch (error) {
                errors.push(`worktree ${tree.path}: ${describe(error)}`);
            }
        }

        for (const convId of record.conversations) {
            if (retention(convId) !== undefined) {
                continue;
            }

            const proof = record.folders?.uploads?.[String(convId)];

            if (proof === undefined) {
                continue;
            }

            try {
                bytesFreed += await unlinkVerifiedUploadFolder(storage, convId, proof);
            } catch (error) {
                errors.push(`uploads/${convId}: ${describe(error)}`);
            }
        }
    }

    return { bytesFreed, errors };
}

/**
 * Runs an owner-scheduled SQLite purge (and optional `VACUUM`) BEFORE Pi Durable opens `SqliteStorage`/`Harness`.
 * Verifies the exact Pi Durable 1.8.0 schema and DB-level `SessionsDoc`/`DeletedDoc` tombstones inside `db`
 * so a restored older DB can never purge a live session.
 */
export async function runStartupPurgeIfScheduled(
    db: NodeSqliteDatabase,
    dbPath: string,
    dataDir: string,
    log?: (line: string) => void,
    options?: {
        defer?: boolean;
        managedStorage?: ManagedStorage;
        availableBytesOverride?: number;
        tempAvailableBytesOverride?: number;
    },
): Promise<LastPurgeRecord | undefined> {
    const plan = readPendingPurge(dataDir);

    if (plan === undefined) {
        return undefined;
    }

    if (options?.defer === true) {
        log?.(
            "Deferred the scheduled database purge: an app update is starting. It stays scheduled for the next normal restart.",
        );

        return undefined;
    }

    // Clear the pending marker first so a failure during maintenance can never create a restart loop.
    clearPendingPurge(dataDir);

    const schemaCheck = await verifyDurableSqliteSchema(db);

    if (schemaCheck === "empty") {
        return undefined;
    }

    const beforeBytes = sqliteDiskBytes(dbPath);

    if (schemaCheck !== "ok") {
        const record: LastPurgeRecord = {
            version: 1,
            completedAt: Date.now(),
            purgedKeys: [],
            purgedConversations: [],
            keptKeys: [],
            rowsDeleted: 0,
            compacted: false,
            beforeBytes,
            afterBytes: beforeBytes,
            freedBytes: 0,
            synced: true,
            error: schemaCheck.error,
        };

        writeLastPurge(dataDir, record);
        log?.(`Skipped the scheduled database purge: ${schemaCheck.error}`);

        return record;
    }

    let purgedKeys: string[] = [];
    let purgedConversations: number[] = [];
    let keptKeys: string[] = [];
    const skippedKeys: string[] = [];
    const skippedReasons: Record<string, string> = {};
    let rowsDeleted = 0;
    let fileBytesFreed = 0;
    let fileErrors: string[] = [];
    let compacted = false;
    let afterBytes = beforeBytes;
    let freedBytes = 0;
    let errorMessage: string | undefined;

    try {
        const sessionsDoc = await readSessionDocFromSqlite<SessionsCatalogue>(
            db,
            "pocket.sessions",
        );
        const deletedDoc = await readSessionDocFromSqlite<{
            items: Record<string, RemovedSession>;
        }>(db, "pocket.deleted");
        const liveSessions = sessionsDoc?.items ?? {};
        const deletedItems = deletedDoc?.items ?? {};

        // Verify every candidate key against THIS exact database's SessionsDoc and DeletedDoc.
        const verifiedGroups = new Map<string, readonly number[]>();

        for (const [key, ids] of Object.entries(plan.groups)) {
            const tombstone = deletedItems[key];

            if (
                liveSessions[key] !== undefined ||
                ids.some((id) => liveSessions[String(id)] !== undefined)
            ) {
                skippedKeys.push(key);
                skippedReasons[key] =
                    "Still live in pocket.sessions in this database (restored backup?).";
                continue;
            }

            if (tombstone === undefined) {
                skippedKeys.push(key);
                skippedReasons[key] = "No matching tombstone in pocket.deleted in this database.";
                continue;
            }

            if (tombstone.done === undefined) {
                skippedKeys.push(key);
                skippedReasons[key] = "Removal tombstone is not marked done in this database.";
                continue;
            }

            if (tombstone.purged !== undefined) {
                skippedKeys.push(key);
                skippedReasons[key] = "Already marked purged in this database.";
                continue;
            }

            const allowed = new Set(tombstone.conversations);

            if (!ids.every((id) => allowed.has(id))) {
                skippedKeys.push(key);
                skippedReasons[key] =
                    "Candidate conversation IDs do not match tombstone record in this database.";
                continue;
            }

            verifiedGroups.set(key, ids);
        }

        if (skippedKeys.length > 0) {
            log?.(
                `Skipped ${skippedKeys.length} scheduled purge key(s) after DB tombstone verification: ${skippedKeys.join(", ")}.`,
            );
        }

        if (verifiedGroups.size > 0) {
            const result = await purgeConversationsFromSqlite(db, verifiedGroups);

            purgedKeys = result.purgedKeys;
            purgedConversations = result.purgedConversations;
            keptKeys = result.keptKeys;
            rowsDeleted = result.rowsDeleted;

            if (purgedKeys.length > 0) {
                const storage = options?.managedStorage ?? new ManagedStorage(dataDir);
                const files = await unlinkPurgedFiles(
                    storage,
                    purgedKeys,
                    liveSessions,
                    deletedItems,
                );

                fileBytesFreed = files.bytesFreed;
                fileErrors = files.errors;
            }
        }

        if (plan.compact) {
            const compactResult = await compactSqliteDatabase(db, dbPath, {
                availableBytesOverride: options?.availableBytesOverride,
                tempAvailableBytesOverride: options?.tempAvailableBytesOverride,
            });

            compacted = true;
            afterBytes = compactResult.afterBytes;
            freedBytes = compactResult.freedBytes;
        } else if (rowsDeleted > 0) {
            await db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            afterBytes = sqliteDiskBytes(dbPath);
            freedBytes = Math.max(0, beforeBytes - afterBytes);
        }
    } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error);
        afterBytes = sqliteDiskBytes(dbPath);
        log?.(`Startup database purge/compaction finished with an error: ${errorMessage}`);
    }

    const record: LastPurgeRecord = {
        version: 1,
        completedAt: Date.now(),
        purgedKeys,
        purgedConversations,
        keptKeys,
        ...(skippedKeys.length === 0 ? {} : { skippedKeys, skippedReasons }),
        rowsDeleted,
        ...(fileBytesFreed > 0 ? { fileBytesFreed } : {}),
        ...(fileErrors.length > 0 ? { fileErrors } : {}),
        compacted,
        beforeBytes,
        afterBytes,
        freedBytes,
        synced: purgedKeys.length === 0,
        ...(errorMessage === undefined ? {} : { error: errorMessage }),
    };

    writeLastPurge(dataDir, record);
    log?.(
        `Startup database maintenance complete: purged ${purgedKeys.length} session(s) (${rowsDeleted} rows)${skippedKeys.length > 0 ? `, skipped ${skippedKeys.length}` : ""}${compacted ? `, compacted (${formatMiB(freedBytes)} freed)` : ""}.`,
    );

    return record;
}
