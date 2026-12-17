/** Authorized cross-coordinator soft-guard for concurrent `(resourceKey, role)` workers. */
import {
    type ConversationId,
    type TaskId,
    type Tx,
    InboxDoc,
    LiveDoc,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import type { User } from "../../../runtime/config.ts";
import { blankAsUndefined } from "../../../runtime/optional-args.ts";
import { canonicalHostPath, expandHome } from "../../../runtime/paths.ts";
import { isDeletedInTx } from "../../../sessions/lifecycle/session-cleanup.ts";
import { duration } from "../../../sessions/runs/background.ts";
import { quoted } from "../../../sessions/runs/fence.ts";
import { SessionsDoc, SubagentsDoc, type SubagentWork } from "../../../storage/docs.ts";
import { posix } from "node:path";
import { onComputer } from "../../computer/computer.ts";
import { ownerOf } from "../owner.ts";
import {
    DelegationsDoc,
    sameThread,
    stopOf,
    taskTree,
    type Receipt,
    type Receipts,
} from "./delegation-provenance.ts";
import type { GroupOrigin } from "./groups.ts";

export const WORK_ROLES = ["build", "review"] as const;
export type WorkRole = (typeof WORK_ROLES)[number];

const MAX_RESOURCE_KEY_CHARS = 256;
const WORKTREE_SEGMENT = /^(.*?\/(?:\.worktrees\/[^/]+|worktrees\/[a-z0-9-]+-[a-f0-9]{6}))(?:\/|$)/;
const WORKTREE_PREFIX = "worktree:";

export type WorkConflict = {
    kind: "delegation" | "subagent" | "linked session";
    id: string;
    label: string;
    targetChat: ConversationId;
    ownerChat: ConversationId;
    resourceKey: string;
    role: WorkRole;
    startedAt?: number;
};

export type WorkConflictQuery = {
    callerChat: ConversationId;
    resourceKey: string;
    role: WorkRole;
    groupId?: string;
    excludeReceiptId?: string;
    sameTargetChat?: ConversationId;
    excludeSubagentName?: string;
    callerDelegation?: string;
};

type ConflictScope =
    | { kind: "group"; groupId: string }
    | { kind: "owner"; owner: User }
    | { kind: "local"; chat: ConversationId };

/**
 * Derive a worktree resource key for repository checkouts and Nadi-generated checkout names.
 * Never locks a shared repository root or arbitrary directory automatically.
 */
export function worktreeResourceKey(path: string | undefined): string | undefined {
    const trimmed = blankAsUndefined(path)?.trim();

    if (trimmed === undefined || trimmed.startsWith("eval://")) {
        return undefined;
    }

    const canonical = onComputer(trimmed)
        ? posix.normalize(trimmed)
        : canonicalHostPath(expandHome(trimmed)).replaceAll("\\", "/");
    const match = WORKTREE_SEGMENT.exec(canonical);

    if (match === null) {
        return undefined;
    }

    const root = match[1]!;

    return `${WORKTREE_PREFIX}${onComputer(trimmed) ? "computer" : "host"}:${root}`;
}

/** Normalize an explicit resource key (empty treated as absent), else auto-derive from a worktree path. */
export function resolveResourceKey(
    explicit: string | undefined,
    fallbackPath?: string,
): string | undefined {
    const trimmed = blankAsUndefined(explicit)?.trim();

    if (trimmed === undefined) {
        return worktreeResourceKey(fallbackPath);
    }

    let key = trimmed;

    if (trimmed.startsWith(`${WORKTREE_PREFIX}/`) || trimmed.startsWith(`${WORKTREE_PREFIX}~/`)) {
        const rawPath = trimmed.slice(WORKTREE_PREFIX.length);
        const derived = worktreeResourceKey(rawPath);

        key =
            derived ??
            (onComputer(rawPath)
                ? `worktree:computer:${posix.normalize(rawPath)}`
                : `worktree:host:${canonicalHostPath(expandHome(rawPath)).replaceAll("\\", "/")}`);
    }

    return key.slice(0, MAX_RESOURCE_KEY_CHARS);
}

/** Infer `"build"` / `"review"` from `builder` / `reviewer` when a resource key is present, or use explicit role. */
export function resolveWorkRole(
    explicit: string | undefined,
    targetName: string | undefined,
    hasResourceKey: boolean,
): WorkRole | undefined {
    const cleaned = blankAsUndefined(explicit)?.trim().toLowerCase();

    if (cleaned === "build" || cleaned === "review") {
        return cleaned;
    }

    if (!hasResourceKey) {
        return undefined;
    }

    const normalizedTarget = blankAsUndefined(targetName)?.trim().toLowerCase();

    if (normalizedTarget === "builder") {
        return "build";
    }

    if (normalizedTarget === "reviewer") {
        return "review";
    }

    return undefined;
}

function asChatId(id: string): ConversationId {
    return Number(id) as unknown as ConversationId;
}

function activeReceipt(items: Receipts, id: string): boolean {
    const item = items[id];

    return item !== undefined && item.outcome === undefined && stopOf(items, id) === undefined;
}

function groupOriginBotId(
    app: NadiApp,
    origin: GroupOrigin,
    fallback?: string,
): string | undefined {
    return (
        app.sessionMeta(origin.originRoom as unknown as ConversationId)?.groupRoom?.botId ??
        fallback
    );
}

async function receiptInScope(
    app: NadiApp,
    tx: Tx,
    scope: ConflictScope,
    item: Receipt,
): Promise<boolean> {
    if (scope.kind === "group") {
        if (item.group?.groupId !== scope.groupId) {
            return false;
        }

        return app.groups.audienceHolds(
            tx,
            item.group,
            groupOriginBotId(app, item.group, item.sender?.id),
        );
    }

    if (scope.kind === "owner") {
        return (
            item.owner === scope.owner.id &&
            item.group === undefined &&
            app.isOwnerPrivateSession(scope.owner, item.source) &&
            app.isOwnerPrivateSession(scope.owner, item.route.target)
        );
    }

    return false;
}

function callerAncestors(items: Receipts, delegationId: string | undefined): Set<string> {
    const ancestors = new Set<string>();
    const origin = delegationId === undefined ? undefined : items[delegationId];

    for (let current = delegationId; current !== undefined && !ancestors.has(current);) {
        ancestors.add(current);
        current = items[current]?.parent;
    }

    if (origin !== undefined) {
        for (const [id, other] of Object.entries(items)) {
            if (sameThread(origin, other)) {
                ancestors.add(id);
            }
        }
    }

    return ancestors;
}

async function activeInScopeReceipts(
    app: NadiApp,
    tx: Tx,
    scope: ConflictScope,
    items: Receipts,
): Promise<[string, Receipt][]> {
    if (scope.kind === "local") {
        return [];
    }

    const active: [string, Receipt][] = [];

    for (const [id, item] of Object.entries(items)) {
        if (activeReceipt(items, id) && (await receiptInScope(app, tx, scope, item))) {
            active.push([id, item]);
        }
    }

    return active;
}

function reusedReceiptTree(
    items: Receipts,
    scoped: readonly [string, Receipt][],
    query: WorkConflictQuery,
): Set<string> {
    const reused = new Set<string>();

    if (query.sameTargetChat === undefined) {
        return reused;
    }

    for (const [id, item] of scoped) {
        if (item.source === query.callerChat && item.route.target === query.sameTargetChat) {
            for (const descendant of taskTree(items, id)) {
                reused.add(descendant);
            }
        }
    }

    return reused;
}

function findReceiptConflict(
    scoped: readonly [string, Receipt][],
    query: WorkConflictQuery,
    ancestors: ReadonlySet<string>,
    reused: ReadonlySet<string>,
): WorkConflict | undefined {
    for (const [id, item] of scoped) {
        if (
            id === query.excludeReceiptId ||
            ancestors.has(id) ||
            reused.has(id) ||
            (query.sameTargetChat !== undefined && item.route.target === query.sameTargetChat)
        ) {
            continue;
        }

        if (
            resolveResourceKey(item.resourceKey) === query.resourceKey &&
            item.role === query.role
        ) {
            return {
                kind: "delegation",
                id,
                label: item.route.name,
                targetChat: item.route.target,
                ownerChat: item.source,
                resourceKey: query.resourceKey,
                role: query.role,
                startedAt: item.startedAt ?? item.lastActivityAt,
            };
        }
    }

    return undefined;
}

async function chatsToScan(
    app: NadiApp,
    tx: Tx,
    scope: ConflictScope,
    scoped: readonly [string, Receipt][],
    callerChat: ConversationId,
): Promise<ConversationId[]> {
    const chats = new Set<ConversationId>([callerChat]);

    if (scope.kind === "local") {
        return [callerChat];
    }

    for (const [, item] of scoped) {
        if (!app.isDeleted(item.route.target)) {
            chats.add(item.route.target);
        }

        if (!app.isDeleted(item.source)) {
            chats.add(item.source);
        }
    }

    if (scope.kind === "group") {
        const sessions = (await tx.doc(SessionsDoc)).items;

        for (const [id, meta] of Object.entries(sessions)) {
            if (meta.groupRoom?.groupId === scope.groupId) {
                const chat = asChatId(id);

                if (!app.isDeleted(chat)) {
                    chats.add(chat);
                }
            }
        }
    }

    return [...chats];
}

async function workInScope(
    app: NadiApp,
    tx: Tx,
    scope: ConflictScope,
    items: Receipts,
    work: SubagentWork,
): Promise<boolean> {
    const receipt =
        work.origin.delegation === undefined ? undefined : items[work.origin.delegation];
    const workGroup = work.origin.group ?? receipt?.group;

    if (scope.kind === "group") {
        if (workGroup?.groupId !== scope.groupId) {
            return false;
        }

        return app.groups.audienceHolds(
            tx,
            workGroup,
            groupOriginBotId(app, workGroup, receipt?.sender?.id),
        );
    }

    return workGroup === undefined;
}

async function reporterAlive(tx: Tx, reporterKey: string): Promise<boolean> {
    const parsed = Number(reporterKey);

    if (!Number.isInteger(parsed)) {
        return true;
    }

    const task = await tx.task(parsed as unknown as TaskId);

    return task === undefined || task.state.status !== "terminal";
}

function isSubagentExcluded(
    chat: ConversationId,
    work: SubagentWork,
    query: WorkConflictQuery,
    reused: ReadonlySet<string>,
): boolean {
    return (
        (query.sameTargetChat !== undefined && work.child === query.sameTargetChat) ||
        (work.origin.delegation !== undefined && reused.has(work.origin.delegation)) ||
        (query.excludeSubagentName !== undefined &&
            chat === query.callerChat &&
            work.name === query.excludeSubagentName)
    );
}

type SubagentScanContext = {
    scope: ConflictScope;
    items: Receipts;
    query: WorkConflictQuery;
    reused: ReadonlySet<string>;
};

async function scanChatSubagents(
    app: NadiApp,
    tx: Tx,
    chat: ConversationId,
    ctx: SubagentScanContext,
): Promise<WorkConflict | undefined> {
    const { scope, items, query, reused } = ctx;
    const subDoc = await tx.doc(SubagentsDoc, chat);

    for (const [reporterKey, work] of Object.entries(subDoc.work ?? {})) {
        if (
            resolveResourceKey(work.resourceKey) !== query.resourceKey ||
            work.role !== query.role ||
            isSubagentExcluded(chat, work, query, reused) ||
            !(await workInScope(app, tx, scope, items, work))
        ) {
            continue;
        }

        if ((await isDeletedInTx(tx, work.child)) || !(await reporterAlive(tx, reporterKey))) {
            continue;
        }

        return {
            kind: "subagent",
            id: work.name,
            label: work.name,
            targetChat: work.child,
            ownerChat: chat,
            resourceKey: query.resourceKey,
            role: query.role,
            startedAt: work.startedAt ?? subDoc.agents[work.name]?.askedAt,
        };
    }

    return undefined;
}

function scopeFor(app: NadiApp, query: WorkConflictQuery): ConflictScope {
    const groupId = query.groupId ?? app.sessionMeta(query.callerChat)?.groupRoom?.groupId;

    if (groupId !== undefined) {
        return { kind: "group", groupId };
    }

    const owner = ownerOf(app);

    if (owner !== undefined && app.isOwnerPrivateSession(owner, query.callerChat)) {
        return { kind: "owner", owner };
    }

    return { kind: "local", chat: query.callerChat };
}

function privateLink(app: NadiApp, owner: User, chat: ConversationId, parent: ConversationId) {
    return (
        !app.sessionMeta(parent)?.groupRoom &&
        app.isOwnerPrivateSession(owner, chat) &&
        app.isOwnerPrivateSession(owner, parent)
    );
}

/** Links convey no access: both ends must be private to this owner. */
async function linkedConflict(
    app: NadiApp,
    tx: Tx,
    owner: User,
    query: WorkConflictQuery,
    chats: ConversationId[],
): Promise<WorkConflict | undefined> {
    for (const [key, meta] of Object.entries((await tx.doc(SessionsDoc)).items)) {
        const link = meta.linkedFrom;

        if (!link || meta.worktree?.release || meta.groupRoom) {
            continue;
        }

        const chat = asChatId(key);
        const parent = asChatId(String(link.id));

        if (!privateLink(app, owner, chat, parent)) {
            continue;
        }

        if (!chats.includes(chat)) {
            chats.push(chat);
        }

        if (
            chat === query.callerChat ||
            chat === query.sameTargetChat ||
            (link.role ?? "build") !== query.role ||
            worktreeResourceKey(meta.cwd) !== query.resourceKey
        ) {
            continue;
        }

        if ((await tx.doc(LiveDoc, chat)).run || (await tx.doc(InboxDoc, chat)).items.length) {
            return {
                kind: "linked session",
                id: key,
                label: key,
                targetChat: chat,
                ownerChat: parent,
                role: query.role,
                resourceKey: query.resourceKey,
            };
        }
    }

    return undefined;
}

/**
 * Shared authorized conflict lookup across active delegations and subagents in the caller's scope.
 * Never crosses Group/private boundaries, pre-join Group audiences, or unauthorized sessions.
 */
export async function findWorkConflict(
    app: NadiApp,
    tx: Tx,
    query: WorkConflictQuery,
): Promise<WorkConflict | undefined> {
    query = { ...query, resourceKey: resolveResourceKey(query.resourceKey) ?? query.resourceKey };
    const scope = scopeFor(app, query);
    const { items } = await tx.doc(DelegationsDoc);
    const scoped = await activeInScopeReceipts(app, tx, scope, items);
    const ancestors = callerAncestors(items, query.callerDelegation);
    const reused = reusedReceiptTree(items, scoped, query);
    const receiptConflict = findReceiptConflict(scoped, query, ancestors, reused);

    if (receiptConflict !== undefined) {
        return receiptConflict;
    }

    const chats = await chatsToScan(app, tx, scope, scoped, query.callerChat);

    if (scope.kind === "owner") {
        const linked = await linkedConflict(app, tx, scope.owner, query, chats);

        if (linked) {
            return linked;
        }
    }

    const scanCtx: SubagentScanContext = { scope, items, query, reused };

    for (const chat of chats) {
        const subConflict = await scanChatSubagents(app, tx, chat, scanCtx);

        if (subConflict !== undefined) {
            return subConflict;
        }
    }

    return undefined;
}

/** Format a refusal message naming the active worker, its `/s/<id>` pointer, elapsed time, and `replace: true` caveat. */
export function formatWorkConflict(
    conflict: WorkConflict,
    now: number,
    callerChat?: ConversationId,
): string {
    const elapsed =
        conflict.startedAt !== undefined && now >= conflict.startedAt
            ? `, elapsed ${duration(now - conflict.startedAt)}`
            : "";

    if (conflict.kind === "delegation") {
        const inspect =
            callerChat === conflict.ownerChat
                ? `Inspect status with bot_delegate(id: "${conflict.id}")`
                : `Inspect status from the owning coordinator chat /s/${String(conflict.ownerChat)}`;

        return (
            `Active ${conflict.role} delegation ${conflict.id} (${quoted(conflict.label, 60)}, /s/${String(conflict.targetChat)}${elapsed}) ` +
            `already holds ${quoted(conflict.resourceKey, 200)}. ` +
            `${inspect} or wait for it to finish; ` +
            `pass replace: true only to override explicitly (replace does not stop or prove the prior worker stopped).`
        );
    }

    return (
        `Active ${conflict.role} ${conflict.kind} ${quoted(conflict.id, 60)} (parent /s/${String(conflict.ownerChat)}, chat /s/${String(conflict.targetChat)}${elapsed}) ` +
        `already holds ${quoted(conflict.resourceKey, 200)}. ` +
        `Inspect its status or wait for it to finish; ` +
        `pass replace: true only to override explicitly (replace does not stop or prove the prior worker stopped).`
    );
}
