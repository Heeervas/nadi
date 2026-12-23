/**
 * Bot home ("Portada del bot"): server-synced pinned child sessions, optional 1-level folders, and bounded
 * session previews (latest artifact metadata first, falling back to Nadi's existing `peekLines` without
 * opening cold rooms).
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { HttpError } from "../../runtime/errors.ts";
import { requireOwner } from "./owner.ts";
import type { User } from "../../runtime/config.ts";
import {
    ArtifactsDoc,
    type ArtifactMeta,
    type ArtifactType,
    BotWorkspaceDoc,
    type BotWorkspaceFolder,
    type BotWorkspaceState,
    SidebarLayoutDoc,
    type SidebarState,
} from "../../storage/docs.ts";
import type { Tx } from "@earendil-works/pi-durable";
import {
    type ClientEntry,
    type PeekLine,
    peekLines,
    projectEntry,
    stripGateFence,
} from "../../sessions/records/projection.ts";
import {
    summarizeBotCapabilities,
    type BotCapabilitySummary,
} from "../tools/capability-summary.ts";
import type { NadiApp } from "../../app.ts";
import { comparePriorityRecency } from "../../sessions/lifecycle/order.ts";

export const MAX_WORKSPACE_FOLDERS = 30;
export const MAX_WORKSPACE_PINS = 24;
export const MAX_FOLDER_NAME_LENGTH = 48;
export const RECENT_PREVIEW_LIMIT = 12;

const COLD_ENTRY_PAGE_SIZE = 32;
const PREVIEW_PEEK_LINES = 4;

export type BotHomeArtifactPreview = {
    artifactId: string;
    title: string;
    type: ArtifactType;
    version: number;
    size: number;
    createdAt: number;
};

export type BotHomePreview = {
    conversationId: number;
    artifact?: BotHomeArtifactPreview;
    lines: PeekLine[];
};

export type BotHomeResponse = {
    anchor: number;
    infinite: BotHomePreview;
    workspace: {
        pinnedSessionIds: number[];
        folders: BotWorkspaceFolder[];
        sessionFolder: Record<string, string>;
        folderCounts: Record<string, number>;
    };
    activeFolderId: string | null;
    recentIds: number[];
    totalRecentCount: number;
    previews: Record<string, BotHomePreview>;
    capabilities: BotCapabilitySummary;
};

export function currentOwner(app: NadiApp, user: User): User {
    requireOwner(user, "Only the owner can access bot workspaces.");
    const current = app.config.userById(user.id);

    if (
        current?.role !== "owner" ||
        user.sessions !== undefined ||
        current.sessions !== undefined
    ) {
        throw new HttpError(403, "Only the owner can access bot workspaces.");
    }

    return current;
}

export function activeAnchor(app: NadiApp, user: User, anchor: ConversationId) {
    const meta = app.sessionMeta(anchor);

    if (
        meta === undefined ||
        meta.bot === undefined ||
        meta.archived === true ||
        !app.canSee(user, anchor)
    ) {
        throw new HttpError(404, "Bot not found.");
    }

    return meta;
}

function numericId(id: ConversationId): number {
    return Number(id);
}

/** A Bot Home row's place: newest first, the higher id first on a tie. */
const newestFirst = (session: { id: number | string; updatedAt?: number; createdAt?: number }) => ({
    rank: 0,
    recency: session.updatedAt ?? session.createdAt ?? 0,
    index: Number(session.id),
});

const MAX_FORK_ANCESTOR_WALK = 16;

function isRecognizedBotFork(
    app: NadiApp,
    anchor: ConversationId,
    anchorBotId: string,
    candidate: ConversationId,
): boolean {
    const anchorNum = numericId(anchor);
    const seen = new Set<number>([numericId(candidate)]);
    let current:
        | {
              forkedFrom?: { id: number; ownerBot?: { anchor: number; botId: string } };
              routine?: string;
              routineRun?: unknown;
              groupRoom?: unknown;
          }
        | undefined = app.sessionMeta(candidate);

    for (let depth = 0; depth < MAX_FORK_ANCESTOR_WALK && current !== undefined; depth++) {
        if (
            current.routine !== undefined ||
            current.routineRun !== undefined ||
            current.groupRoom !== undefined
        ) {
            return false;
        }

        const fork = current.forkedFrom;

        if (fork === undefined) {
            return false;
        }

        if (fork.ownerBot !== undefined) {
            return fork.ownerBot.anchor === anchorNum && fork.ownerBot.botId === anchorBotId;
        }

        if (fork.id === anchorNum) {
            return true;
        }

        if (seen.has(fork.id)) {
            return false;
        }

        seen.add(fork.id);
        const parentId = fork.id as unknown as ConversationId;
        const parentMeta = app.sessionMeta(parentId);

        if (parentMeta !== undefined) {
            if (
                parentMeta.routine !== undefined ||
                parentMeta.routineRun !== undefined ||
                parentMeta.groupRoom !== undefined
            ) {
                return false;
            }

            if (parentMeta.profileSession !== undefined) {
                return Number(parentMeta.profileSession.anchor) === anchorNum;
            }

            if (parentMeta.bot !== undefined) {
                return Number(parentId) === anchorNum;
            }

            current = parentMeta;

            continue;
        }

        // Follow DeletedDoc tombstones through deleted intermediate forks without exposing tombstones.
        const tombstone = app.deletedSession(parentId);

        if (tombstone === undefined) {
            return false;
        }

        if (tombstone.profileSession !== undefined) {
            return Number(tombstone.profileSession.anchor) === anchorNum;
        }

        if (tombstone.bot !== undefined) {
            return Number(parentId) === anchorNum;
        }

        current = tombstone;
    }

    return false;
}

export function isBotHomeSession(
    app: NadiApp,
    anchor: ConversationId,
    candidate: ConversationId,
): boolean {
    if (numericId(candidate) === numericId(anchor) || app.isDeleted(candidate)) {
        return false;
    }

    const anchorMeta = app.sessionMeta(anchor);
    const meta = app.sessionMeta(candidate);

    if (meta === undefined || anchorMeta?.bot === undefined || meta.groupRoom !== undefined) {
        return false;
    }

    if (meta.routineRun !== undefined) {
        return (
            meta.routineRun.admitted === true &&
            Number(meta.profileSession?.anchor) === numericId(anchor)
        );
    }

    if (meta.routine !== undefined) {
        return (
            Number(meta.profileSession?.anchor) === numericId(anchor) &&
            !app.isEmptyRoutineHome(candidate)
        );
    }

    if (Number(meta.profileSession?.anchor) === numericId(anchor)) {
        return true;
    }

    return isRecognizedBotFork(app, anchor, anchorMeta.bot.id, candidate);
}

function mergePinLists(
    primary: readonly number[],
    legacy: readonly number[] | undefined,
    allow: (id: number) => boolean,
): number[] {
    const merged: number[] = [];
    const seen = new Set<number>();

    for (const id of primary) {
        if (!seen.has(id) && allow(id)) {
            seen.add(id);
            merged.push(id);
        }
    }

    if (legacy !== undefined) {
        for (const id of legacy) {
            if (!seen.has(id) && allow(id)) {
                seen.add(id);
                merged.push(id);
            }
        }
    }

    return merged;
}

function isLiveBotSession(app: NadiApp, anchor: ConversationId, id: number): boolean {
    const sid = id as unknown as ConversationId;
    const meta = app.sessionMeta(sid);

    return (
        meta !== undefined &&
        meta.archived !== true &&
        meta.chatArchived !== true &&
        isBotHomeSession(app, anchor, sid)
    );
}

/** An explicit removal in either view wins over an unchanged copy in the other. */
function acceptedPins(
    app: NadiApp,
    anchor: ConversationId,
    saved: number[],
    requested: number[],
    removed: Set<number>,
) {
    const live = (id: number) => isLiveBotSession(app, anchor, id);
    // Do not evict saved overflow or lose archived pins when another session is pinned.
    const retained = saved.filter((id) => !removed.has(id) || !live(id));
    const slots = Math.max(0, MAX_WORKSPACE_PINS - retained.filter(live).length);
    const eligible = (id: number) => !removed.has(id) && !saved.includes(id) && live(id);
    const additions = requested.filter(eligible).slice(0, slots);
    const accepted = new Set([...retained, ...additions]);

    return mergePinLists(requested, retained, (id) => accepted.has(id));
}

type PinEdit = { previous?: SidebarState; target?: number; pinned?: boolean };

function pinDelta(bot: string, layout: SidebarState, edit: PinEdit, owns: (id: number) => boolean) {
    const { target, pinned, previous } = edit;
    const before = previous?.pinnedSessions[bot] ?? [];
    const after = layout.pinnedSessions[bot] ?? [];
    const global = layout.sessionPins.filter(owns);
    const oldGlobal = (previous?.sessionPins ?? []).filter(owns);

    if (!target && before.join() === after.join() && oldGlobal.join() === global.join()) {
        return;
    }

    const removed = new Set([
        ...before.filter((id) => !after.includes(id)),
        ...oldGlobal.filter((id) => !global.includes(id)),
    ]);
    const requested = [...new Set([...after, ...global])];

    if (target && pinned && !requested.includes(target)) {
        requested.unshift(target);
    } else if (target && !pinned) {
        removed.add(target);
    }

    return { before, global, requested, removed };
}

/** Project the same accepted pins into both sidebar lists inside the workspace commit. */
export async function syncBotWorkspacePinsFromSidebar(
    tx: Tx,
    app: NadiApp,
    anchor: ConversationId,
    layout: SidebarState,
    edit: PinEdit,
) {
    const bot = app.sessionMeta(anchor)!.bot!.id;
    const delta = pinDelta(bot, layout, edit, (id) =>
        isBotHomeSession(app, anchor, id as unknown as ConversationId),
    );

    if (!delta) {
        return;
    }

    const { before, global, requested, removed } = delta;
    const doc = await tx.doc(BotWorkspaceDoc, anchor);

    pruneDeadAndForeign(app, anchor, doc);
    const saved = mergePinLists(doc.pinnedSessionIds, before, (id) =>
        shouldRetainSavedOrganization(app, anchor, id),
    );
    const pins = acceptedPins(app, anchor, saved, requested, removed);

    if (edit.pinned && !pins.includes(edit.target!)) {
        throw new HttpError(400, `At most ${MAX_WORKSPACE_PINS} sessions can be pinned per bot.`);
    }

    doc.pinnedSessionIds = pins;
    doc.updatedAt = Date.now();
    const keep = (id: number) => !global.includes(id) || pins.includes(id);

    layout.sessionPins = mergePinLists(layout.sessionPins, pins, keep);

    if (pins.length) {
        layout.pinnedSessions[bot] = pins;
    } else {
        delete layout.pinnedSessions[bot];
    }
}

function requireLiveChildSession(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
    rawSessionId: unknown,
): ConversationId {
    if (
        typeof rawSessionId !== "number" ||
        !Number.isSafeInteger(rawSessionId) ||
        rawSessionId <= 0
    ) {
        throw new HttpError(400, "A valid sessionId is required.");
    }

    const target = rawSessionId as unknown as ConversationId;

    if (rawSessionId === numericId(anchor)) {
        throw new HttpError(
            400,
            "The bot's infinite session is always pinned and cannot be moved.",
        );
    }

    const meta = app.sessionMeta(target);

    if (
        meta === undefined ||
        meta.archived === true ||
        meta.chatArchived === true ||
        !isBotHomeSession(app, anchor, target) ||
        !app.canSee(user, target)
    ) {
        throw new HttpError(404, "Session not found for this bot.");
    }

    return target;
}

function normalizeFolderName(raw: unknown): string {
    if (typeof raw !== "string") {
        throw new HttpError(400, "Folder name is required.");
    }

    const trimmed = raw.trim().replace(/\s+/g, " ");

    if (trimmed.length === 0 || trimmed.length > MAX_FOLDER_NAME_LENGTH) {
        throw new HttpError(
            400,
            `Folder name must be between 1 and ${MAX_FOLDER_NAME_LENGTH} characters.`,
        );
    }

    return trimmed;
}

/**
 * Keep previously saved organization for live sessions of this bot, plus surviving live forks whose
 * intermediate ancestry was purged unless they explicitly belong to another bot, routine, or group room.
 */
function shouldRetainSavedOrganization(app: NadiApp, anchor: ConversationId, id: number): boolean {
    const sid = id as unknown as ConversationId;

    if (isBotHomeSession(app, anchor, sid)) {
        return true;
    }

    if (id === numericId(anchor) || app.isDeleted(sid)) {
        return false;
    }

    const meta = app.sessionMeta(sid);
    const anchorMeta = app.sessionMeta(anchor);

    if (
        meta === undefined ||
        anchorMeta?.bot === undefined ||
        meta.forkedFrom === undefined ||
        meta.routine !== undefined ||
        meta.routineRun !== undefined ||
        meta.groupRoom !== undefined ||
        meta.bot !== undefined ||
        (meta.profileSession !== undefined &&
            Number(meta.profileSession.anchor) !== numericId(anchor))
    ) {
        return false;
    }

    if (
        meta.forkedFrom.ownerBot !== undefined &&
        (meta.forkedFrom.ownerBot.anchor !== numericId(anchor) ||
            meta.forkedFrom.ownerBot.botId !== anchorMeta.bot.id)
    ) {
        return false;
    }

    return true;
}

/**
 * Prunes ONLY permanently deleted or clearly foreign child session IDs during a write mutation.
 * Archived sessions and surviving forks with purged intermediate ancestry retain their saved organization.
 */
function pruneDeadAndForeign(app: NadiApp, anchor: ConversationId, doc: BotWorkspaceState): void {
    const validFolders = new Set(doc.folders.map((folder) => folder.id));

    doc.pinnedSessionIds = doc.pinnedSessionIds.filter((id) =>
        shouldRetainSavedOrganization(app, anchor, id),
    );

    for (const [key, folderId] of Object.entries(doc.sessionFolder)) {
        const id = Number(key);

        if (
            !Number.isSafeInteger(id) ||
            !validFolders.has(folderId) ||
            !shouldRetainSavedOrganization(app, anchor, id)
        ) {
            delete doc.sessionFolder[key];
        }
    }
}

function latestArtifactPreview(
    items: Record<string, ArtifactMeta> | undefined,
): BotHomeArtifactPreview | undefined {
    if (items === undefined) {
        return undefined;
    }

    let best: BotHomeArtifactPreview | undefined;

    for (const [artifactId, meta] of Object.entries(items)) {
        const newest = meta.versions[meta.versions.length - 1];

        if (newest === undefined) {
            continue;
        }

        if (best === undefined || newest.createdAt > best.createdAt) {
            best = {
                artifactId,
                title: meta.title,
                type: meta.type,
                version: newest.version,
                size: newest.size,
                createdAt: newest.createdAt,
            };
        }
    }

    return best;
}

function cleanHumanPeek(lines: readonly PeekLine[]): PeekLine[] {
    return lines.map((line) =>
        line.kind === "note" ? { ...line, text: stripGateFence(line.text) } : line,
    );
}

function selectRecentBotHomeIds(
    liveChildren: readonly { id: number; routine?: string; routineRun?: { home: number } }[],
    pinnedSet: ReadonlySet<number>,
    activeFolderId: string | null,
    sessionFolder: Readonly<Record<string, string>>,
): number[] {
    const seenRoutines = new Set<string>();
    const out: number[] = [];

    for (const session of liveChildren) {
        const sid = Number(session.id);

        if (
            pinnedSet.has(sid) ||
            (activeFolderId !== null && sessionFolder[String(sid)] !== activeFolderId)
        ) {
            continue;
        }

        if (session.routine !== undefined) {
            const key = `${String(session.routineRun?.home ?? sid)}:${session.routine}`;

            if (seenRoutines.has(key)) {
                continue;
            }

            seenRoutines.add(key);
        }

        out.push(sid);
    }

    return out;
}

async function buildSessionPreview(app: NadiApp, id: ConversationId): Promise<BotHomePreview> {
    const [artifactsDoc, warmRoom] = await Promise.all([
        app.harness.snapshot(ArtifactsDoc, id, context),
        app.openRoom(id) ?? Promise.resolve(undefined),
    ]);
    const artifact = latestArtifactPreview(artifactsDoc?.items);

    let lines: PeekLine[] = [];

    if (warmRoom !== undefined) {
        const peek = warmRoom.peek();

        if (peek !== undefined) {
            lines = cleanHumanPeek(peek.lines.slice(-PREVIEW_PEEK_LINES));
        }
    } else {
        const conversation = await app.conversation(id);
        const page = await conversation.entries({}, COLD_ENTRY_PAGE_SIZE, undefined, context);
        const projected: ClientEntry[] = [];

        for (const entry of page.items) {
            const clientEntry = projectEntry(entry);

            if (clientEntry !== undefined) {
                projected.push(clientEntry);
            }
        }

        lines = cleanHumanPeek(peekLines(projected.reverse(), { busy: false }, PREVIEW_PEEK_LINES));
    }

    return {
        conversationId: numericId(id),
        ...(artifact === undefined ? {} : { artifact }),
        lines,
    };
}

/**
 * Strictly read-only workspace snapshot + bounded previews. Never mutates `BotWorkspaceDoc` and never
 * opens cold rooms.
 */
export async function getBotHome(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
    options: { folderId?: string } = {},
): Promise<BotHomeResponse> {
    const owner = currentOwner(app, user);

    const anchorMeta = activeAnchor(app, owner, anchor);

    const [storedRaw, sidebarDoc] = await Promise.all([
        app.harness.snapshot(BotWorkspaceDoc, anchor, context),
        app.harness.snapshot(SidebarLayoutDoc, context),
    ]);
    const stored = storedRaw ?? {
        pinnedSessionIds: [],
        folders: [],
        sessionFolder: {},
        updatedAt: 0,
    };
    const botId = anchorMeta.bot!.id;
    const legacySidebarPins = sidebarDoc?.users[owner.id]?.layout.pinnedSessions[botId];

    const folders = stored.folders.map((folder) => ({ ...folder }));
    const folderIds = new Set(folders.map((folder) => folder.id));
    const activeFolderId =
        options.folderId !== undefined && options.folderId !== "" ? options.folderId : null;

    if (activeFolderId !== null && !folderIds.has(activeFolderId)) {
        throw new HttpError(404, "Folder not found.");
    }

    // Enumerate authorized, live, non-archived child sessions from catalogue metadata first.
    const liveChildren = app
        .sessions(owner)
        .filter((session) => {
            const sid = Number(session.id) as unknown as ConversationId;

            return (
                session.archived !== true &&
                isBotHomeSession(app, anchor, sid) &&
                app.canSee(owner, sid)
            );
        })
        .sort((a, b) => comparePriorityRecency(newestFirst(a), newestFirst(b)));

    const liveChildIds = new Set(liveChildren.map((session) => Number(session.id)));
    const sessionFolder: Record<string, string> = {};
    const folderCounts: Record<string, number> = Object.fromEntries(
        folders.map((folder) => [folder.id, 0]),
    );

    for (const [rawId, folderId] of Object.entries(stored.sessionFolder)) {
        const sid = Number(rawId);

        if (liveChildIds.has(sid) && folderIds.has(folderId)) {
            sessionFolder[rawId] = folderId;
            folderCounts[folderId] = (folderCounts[folderId] ?? 0) + 1;
        }
    }

    const allPinned = mergePinLists(stored.pinnedSessionIds, legacySidebarPins, (sid) =>
        liveChildIds.has(sid),
    );
    const pinnedSet = new Set(allPinned);

    const inScopePinned =
        activeFolderId === null
            ? allPinned
            : allPinned.filter((sid) => sessionFolder[String(sid)] === activeFolderId);

    // Filter folder membership BEFORE applying the recent preview cap; deduplicate unpinned routine runs to max 1 per routine.
    const inScopeRecentAll = selectRecentBotHomeIds(
        liveChildren,
        pinnedSet,
        activeFolderId,
        sessionFolder,
    );

    const recentIds = inScopeRecentAll.slice(0, RECENT_PREVIEW_LIMIT);

    const previewTargets: ConversationId[] = [
        anchor,
        ...inScopePinned.map((sid) => sid as unknown as ConversationId),
        ...recentIds.map((sid) => sid as unknown as ConversationId),
    ];

    const [previewList, capabilities] = await Promise.all([
        Promise.all(previewTargets.map((id) => buildSessionPreview(app, id))),
        summarizeBotCapabilities(app, anchorMeta.bot!, anchor),
    ]);

    const infinite = previewList[0]!;
    const previews: Record<string, BotHomePreview> = {};

    for (const preview of previewList) {
        previews[String(preview.conversationId)] = preview;
    }

    return {
        anchor: numericId(anchor),
        infinite,
        workspace: {
            pinnedSessionIds: inScopePinned,
            folders,
            sessionFolder,
            folderCounts,
        },
        activeFolderId,
        recentIds,
        totalRecentCount: inScopeRecentAll.length,
        previews,
        capabilities,
    };
}

export async function setBotHomePin(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
    body: { sessionId?: unknown; pinned?: unknown } | null,
): Promise<{ pinnedSessionIds: number[] }> {
    const owner = currentOwner(app, user);

    const bot = activeAnchor(app, owner, anchor).bot!.id;

    if (typeof body?.pinned !== "boolean") {
        throw new HttpError(400, "A boolean `pinned` flag is required.");
    }

    const target = numericId(requireLiveChildSession(app, owner, anchor, body.sessionId));
    const pinned = body.pinned;
    const next = await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SidebarLayoutDoc);
        const current = doc.users[owner.id];
        const layout = app.sidebarLayout.copy(current?.layout);
        const edit = { previous: current?.layout, target, pinned };

        await syncBotWorkspacePinsFromSidebar(tx, app, anchor, layout, edit);
        app.sidebarLayout.validate(layout);
        const value = { rev: (current?.rev ?? 0) + 1, layout };

        doc.users[owner.id] = value;

        return value;
    }, context);

    app.sidebarLayout.broadcast(owner, next);

    return { pinnedSessionIds: next.layout.pinnedSessions[bot] ?? [] };
}

export async function mutateBotHomeFolder(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
    body: { action?: unknown; id?: unknown; name?: unknown } | null,
): Promise<{ folders: BotWorkspaceFolder[]; sessionFolder: Record<string, string> }> {
    const owner = currentOwner(app, user);

    activeAnchor(app, owner, anchor);

    const action = body?.action;

    if (action !== "create" && action !== "rename" && action !== "delete") {
        throw new HttpError(400, "Folder action must be create, rename, or delete.");
    }

    return app.harness.commit(async (tx) => {
        const doc = await tx.doc(BotWorkspaceDoc, anchor);

        pruneDeadAndForeign(app, anchor, doc);

        if (action === "create") {
            const name = normalizeFolderName(body?.name);

            if (doc.folders.length >= MAX_WORKSPACE_FOLDERS) {
                throw new HttpError(
                    400,
                    `At most ${MAX_WORKSPACE_FOLDERS} folders are allowed per bot.`,
                );
            }

            if (doc.folders.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
                throw new HttpError(409, "A folder with that name already exists.");
            }

            doc.folders.push({
                id: `f_${randomUUID().slice(0, 12)}`,
                name,
                createdAt: Date.now(),
            });
        } else {
            if (typeof body?.id !== "string" || body.id.trim() === "") {
                throw new HttpError(400, "Folder id is required.");
            }

            const idx = doc.folders.findIndex((f) => f.id === body.id);

            if (idx === -1) {
                throw new HttpError(404, "Folder not found.");
            }

            if (action === "rename") {
                const name = normalizeFolderName(body?.name);

                if (
                    doc.folders.some(
                        (f, i) => i !== idx && f.name.toLowerCase() === name.toLowerCase(),
                    )
                ) {
                    throw new HttpError(409, "A folder with that name already exists.");
                }

                doc.folders[idx]!.name = name;
            } else {
                const removedId = doc.folders[idx]!.id;

                doc.folders.splice(idx, 1);

                for (const [sid, fid] of Object.entries(doc.sessionFolder)) {
                    if (fid === removedId) {
                        delete doc.sessionFolder[sid];
                    }
                }
            }
        }

        doc.updatedAt = Date.now();

        return {
            folders: doc.folders.map((folder) => ({ ...folder })),
            sessionFolder: { ...doc.sessionFolder },
        };
    }, context);
}

export async function assignBotHomeFolder(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
    body: { sessionId?: unknown; folderId?: unknown } | null,
): Promise<{ sessionFolder: Record<string, string> }> {
    const owner = currentOwner(app, user);

    activeAnchor(app, owner, anchor);

    const target = requireLiveChildSession(app, owner, anchor, body?.sessionId);
    const folderId = body?.folderId;

    if (folderId !== null && (typeof folderId !== "string" || folderId.trim() === "")) {
        throw new HttpError(400, "folderId must be a non-empty string or null.");
    }

    const normalizedFolder = folderId === null ? null : folderId.trim();

    const sessionFolder = await app.harness.commit(async (tx) => {
        const doc = await tx.doc(BotWorkspaceDoc, anchor);

        pruneDeadAndForeign(app, anchor, doc);

        if (normalizedFolder !== null) {
            if (!doc.folders.some((folder) => folder.id === normalizedFolder)) {
                throw new HttpError(404, "Folder not found.");
            }

            doc.sessionFolder[String(numericId(target))] = normalizedFolder;
        } else {
            delete doc.sessionFolder[String(numericId(target))];
        }

        doc.updatedAt = Date.now();

        return { ...doc.sessionFolder };
    }, context);

    return { sessionFolder };
}
