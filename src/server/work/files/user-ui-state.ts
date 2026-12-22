import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc } from "@earendil-works/pi-durable";
import { type ApiRequest, json, readJson } from "../../http/io.ts";
import { HttpError } from "../../runtime/errors.ts";
import { rebased } from "../../storage/docs.ts";
import { canSync, record } from "./sidebar-layout.ts";

export type DraftEntry = { text: string; updatedAt: number };
export type DiffMark = { print: string; updatedAt: number };
export type UserUiStateEntry = {
    drafts: Record<string, DraftEntry>;
    diffViewed: Record<string, Record<string, DiffMark>>;
    diffViewedAt?: Record<string, number>;
};

export const UserUiStateDoc = defineDoc<{ users: Record<string, UserUiStateEntry> }>({
    kind: "nadi.user-ui-state",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

const RESERVED = new Set(["__proto__", "constructor", "prototype"]);
const DRAFT_KEY = /^(?:home|[1-9]\d{0,15}|chat-[1-9]\d{0,15})$/;
const CONV_KEY = /^[1-9]\d{0,15}$/;
const MAX_DRAFTS = 128;
const MAX_DRAFT_BYTES = 16 * 1024;
const TOMBSTONE_KEEP_MS = 7 * 24 * 60 * 60_000;
const MAX_DIFF_CONVERSATIONS = 64;
const MAX_DIFF_FILES = 500;
const REQUEST_BYTES = 512 * 1024;
const UI_ROUTES: Record<string, (route: ApiRequest) => Promise<void>> = {
    "GET ui-state": getUserUiState,
    "POST ui-state/drafts": updateUserDrafts,
    "POST ui-state/diff-viewed": updateUserDiffViewed,
};

/** Deterministic LWW: newer timestamp wins; equal timestamp breaks ties with "" (clear) first, then lexicographical. */
export function lwwWins(
    inVal: string,
    inAt: number,
    curVal: string | undefined,
    curAt: number,
): boolean {
    if (curVal === undefined || inAt > curAt) {
        return true;
    }

    if (inAt < curAt || inVal === curVal) {
        return false;
    }

    if (inVal === "" || curVal === "") {
        return inVal === "";
    }

    return inVal > curVal;
}

function parseBody(body: unknown, userId: string, label: string): Record<string, unknown> {
    if (!record(body)) {
        throw new HttpError(400, `Invalid ${label} payload.`);
    }

    if (body.user !== undefined && body.user !== userId) {
        throw new HttpError(409, "The signed-in person changed.");
    }

    return body;
}

function clampTimestamp(value: unknown, latest: number, label: string): number {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        throw new HttpError(400, `Invalid ${label} timestamp.`);
    }

    return Math.min(value, latest);
}

function parseDrafts(value: unknown): Record<string, DraftEntry> {
    if (!record(value)) {
        throw new HttpError(400, "Invalid drafts payload.");
    }

    const entries = Object.entries(value);

    if (entries.length > MAX_DRAFTS) {
        throw new HttpError(400, "Too many drafts in one update.");
    }

    const latest = Date.now() + 60_000;
    const out: Record<string, DraftEntry> = {};

    for (const [key, raw] of entries) {
        if (RESERVED.has(key) || !DRAFT_KEY.test(key) || !record(raw)) {
            throw new HttpError(400, "Invalid draft entry.");
        }

        if (typeof raw.text !== "string" || Buffer.byteLength(raw.text, "utf8") > MAX_DRAFT_BYTES) {
            throw new HttpError(400, "Invalid draft text.");
        }

        out[key] = { text: raw.text, updatedAt: clampTimestamp(raw.updatedAt, latest, "draft") };
    }

    return out;
}

function trimEntries<T extends { updatedAt: number }>(
    map: Record<string, T>,
    isLive: (entry: T) => boolean,
    max: number,
): Record<string, T> {
    const cutoff = Date.now() - TOMBSTONE_KEEP_MS;

    return Object.fromEntries(
        Object.entries(map)
            .filter(([, entry]) => isLive(entry) || entry.updatedAt > cutoff)
            .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
            .slice(0, max),
    );
}

function parseConversationId(value: unknown): string {
    const id = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;

    if (typeof id !== "string" || RESERVED.has(id) || !CONV_KEY.test(id)) {
        throw new HttpError(400, "Invalid conversation id.");
    }

    return id;
}

function parseDiffMarks(value: unknown): Record<string, DiffMark> {
    if (!record(value)) {
        throw new HttpError(400, "Invalid diff viewed payload.");
    }

    const entries = Object.entries(value);

    if (entries.length > MAX_DIFF_FILES) {
        throw new HttpError(400, "Too many diff viewed entries.");
    }

    const latest = Date.now() + 60_000;
    const out: Record<string, DiffMark> = {};

    for (const [path, raw] of entries) {
        const badPath =
            RESERVED.has(path) || path.length === 0 || path.length > 512 || path.includes("\0");

        if (badPath || !record(raw) || typeof raw.print !== "string" || raw.print.length > 256) {
            throw new HttpError(400, "Invalid diff viewed entry.");
        }

        out[path] = {
            print: raw.print,
            updatedAt: clampTimestamp(raw.updatedAt, latest, "diff viewed"),
        };
    }

    return out;
}

function trimDiffViewed(
    diffViewed: Record<string, Record<string, DiffMark>>,
    diffViewedAt: Record<string, number>,
) {
    const cleaned = Object.entries(diffViewed)
        .map(
            ([id, marks]) =>
                [id, trimEntries(marks, (m) => m.print !== "", MAX_DIFF_FILES)] as const,
        )
        .filter(([, marks]) => Object.keys(marks).length > 0)
        .sort((a, b) => (diffViewedAt[b[0]] ?? 0) - (diffViewedAt[a[0]] ?? 0))
        .slice(0, MAX_DIFF_CONVERSATIONS);

    return {
        diffViewed: Object.fromEntries(cleaned),
        diffViewedAt: Object.fromEntries(cleaned.map(([id]) => [id, diffViewedAt[id] ?? 0])),
    };
}

export async function getUserUiState({ app, response, user }: ApiRequest): Promise<void> {
    app.sidebarLayout.requireAccess(user);
    const doc = await app.harness.snapshot(UserUiStateDoc, context);

    if (!canSync(app.config.userById(user.id))) {
        throw new HttpError(403, "Only people who can steer and access all sessions can sync.");
    }

    const saved = doc?.users[user.id];
    const drafts = trimEntries(saved?.drafts ?? {}, (e) => e.text !== "", MAX_DRAFTS);
    const { diffViewed } = trimDiffViewed(saved?.diffViewed ?? {}, saved?.diffViewedAt ?? {});

    return json(response, 200, { drafts, diffViewed });
}

export async function updateUserDrafts({
    app,
    request,
    response,
    user,
}: ApiRequest): Promise<void> {
    app.sidebarLayout.requireAccess(user);
    const body = parseBody(await readJson<unknown>(request, REQUEST_BYTES), user.id, "drafts");
    const incoming = parseDrafts(body.drafts);

    const applied = await app.harness.commit(async (tx) => {
        const doc = await tx.doc(UserUiStateDoc);

        app.sidebarLayout.requireAccess(user);
        const current = doc.users[user.id] ?? { drafts: {}, diffViewed: {} };
        const nextDrafts: Record<string, DraftEntry> = { ...current.drafts };
        const changed: Record<string, DraftEntry> = {};

        for (const [key, entry] of Object.entries(incoming)) {
            const cur = Object.hasOwn(nextDrafts, key) ? nextDrafts[key] : undefined;

            if (lwwWins(entry.text, entry.updatedAt, cur?.text, cur?.updatedAt ?? -1)) {
                nextDrafts[key] = entry;
                changed[key] = entry;
            }
        }

        doc.users[user.id] = {
            ...current,
            drafts: trimEntries(nextDrafts, (e) => e.text !== "", MAX_DRAFTS),
        };

        return changed;
    }, context);

    if (Object.keys(applied).length > 0) {
        app.revisions.bump("uiState", user.id);
        app.sidebarLayout.broadcast(user, { drafts: applied }, "ui-state");
    }

    return json(response, 200, { ok: true, drafts: applied });
}

export async function updateUserDiffViewed(route: ApiRequest): Promise<void> {
    const { app, request, response, user } = route;

    app.sidebarLayout.requireAccess(user);
    const body = parseBody(await readJson<unknown>(request, REQUEST_BYTES), user.id, "diff viewed");
    const id = parseConversationId(body.conversationId);
    const incoming = parseDiffMarks(body.marks);

    const applied = await app.harness.commit(async (tx) => {
        const doc = await tx.doc(UserUiStateDoc);

        app.sidebarLayout.requireAccess(user);
        const current = doc.users[user.id] ?? { drafts: {}, diffViewed: {} };
        const nextViewed = { ...current.diffViewed };
        const nextAt = { ...current.diffViewedAt };
        const convMarks: Record<string, DiffMark> = { ...nextViewed[id] };
        const changed: Record<string, DiffMark> = {};

        for (const [path, mark] of Object.entries(incoming)) {
            const cur = Object.hasOwn(convMarks, path) ? convMarks[path] : undefined;

            if (lwwWins(mark.print, mark.updatedAt, cur?.print, cur?.updatedAt ?? -1)) {
                convMarks[path] = mark;
                changed[path] = mark;
            }
        }

        if (Object.keys(changed).length > 0) {
            nextViewed[id] = convMarks;
            nextAt[id] = Math.max(Date.now(), Math.max(0, ...Object.values(nextAt)) + 1);
        }

        doc.users[user.id] = { drafts: current.drafts, ...trimDiffViewed(nextViewed, nextAt) };

        return changed;
    }, context);

    if (Object.keys(applied).length > 0) {
        app.revisions.bump("uiState", user.id);
        app.sidebarLayout.broadcast(user, { diffViewed: { [id]: applied } }, "ui-state");
    }

    return json(response, 200, { ok: true, marks: applied });
}

export const isUserSyncRoute = (path: string): boolean =>
    path === "POST seen" || path === "POST sidebar-layout" || Object.hasOwn(UI_ROUTES, path);

export async function userUiStateRoute(route: ApiRequest, path: string): Promise<void> {
    const handler = Object.hasOwn(UI_ROUTES, path) ? UI_ROUTES[path] : undefined;

    if (!handler) {
        throw new HttpError(404, "Unknown API route");
    }

    return handler(route);
}

export async function userSyncRoute(route: ApiRequest, path: string): Promise<void> {
    if (Object.hasOwn(UI_ROUTES, path)) {
        return userUiStateRoute(route, path);
    }

    const { app, request, response, user } = route;

    if (path === "POST seen") {
        return json(
            response,
            200,
            await app.userAttention.update(user, await readJson(request, REQUEST_BYTES)),
        );
    }

    const body = await readJson<Record<string, unknown>>(
        request,
        app.sidebarLayout.requestBytes,
    ).catch((error: unknown) => {
        if (error instanceof HttpError && error.status === 413) {
            throw new HttpError(400, "Sidebar layout is too large.");
        }

        throw error;
    });

    return json(response, 200, await app.sidebarLayout.set(user, body));
}
