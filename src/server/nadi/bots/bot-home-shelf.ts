/**
 * Bot Home Shelf read aggregate (`GET /api/bot-home/:anchor/shelf`): snapshots `ArtifactsDoc`, `PinsDoc`, and
 * `NotesDoc` metadata across all owner-visible sessions of a bot without opening cold rooms or reading bodies.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import { HttpError } from "../../runtime/errors.ts";
import type { User } from "../../runtime/config.ts";
import { artifactsView } from "../../sessions/room-parts.ts";
import {
    ArtifactsDoc,
    type ArtifactType,
    type Notes,
    NotesDoc,
    type Pin,
    PinsDoc,
} from "../../storage/docs.ts";
import {
    activeAnchor,
    assignBotHomeFolder,
    currentOwner,
    getBotHome,
    isBotHomeSession,
    mutateBotHomeFolder,
    setBotHomePin,
} from "./bot-home.ts";

const SNAPSHOT_BATCH_SIZE = 16;

type ShelfSession = { id: ConversationId; title: string; archived: boolean };

export type BotShelfArtifact = {
    conversationId: number;
    sessionTitle: string;
    archived: boolean;
    id: string;
    title: string;
    type: ArtifactType;
    versions: { version: number; size: number; createdAt: number }[];
    createdAt: number;
};

export type BotShelfPin = Pin & {
    conversationId: number;
    sessionTitle: string;
    archived: boolean;
};

export type BotShelfSessionNote = Notes & {
    conversationId: number;
    sessionTitle: string;
    archived: boolean;
};

export type BotHomeShelfResponse = {
    anchor: number;
    botId: string;
    artifacts: BotShelfArtifact[];
    pins: BotShelfPin[];
    anchorNotes: Notes;
    sessionNotes: BotShelfSessionNote[];
};

function collectBotSessions(app: NadiApp, owner: User, anchor: ConversationId): ShelfSession[] {
    const anchorNum = Number(anchor);
    const anchorMeta = app.sessionMeta(anchor);
    const list: ShelfSession[] = [
        {
            id: anchor,
            title: anchorMeta?.title?.trim() || "Infinite session",
            archived: anchorMeta?.archived === true,
        },
    ];

    for (const session of app.lineageSessions(owner)) {
        if (session.id === anchorNum) {
            continue;
        }

        const sid = session.id as unknown as ConversationId;

        if (!isBotHomeSession(app, anchor, sid) || !app.canSee(owner, sid)) {
            continue;
        }

        list.push({
            id: sid,
            title: session.title?.trim() || `Session #${session.id}`,
            archived: session.archived === true,
        });
    }

    return list;
}

async function readSessionShelf(app: NadiApp, session: ShelfSession) {
    const [artifactsDoc, pinsDoc, notesDoc] = await Promise.all([
        app.harness.snapshot(ArtifactsDoc, session.id, context),
        app.harness.snapshot(PinsDoc, session.id, context),
        app.harness.snapshot(NotesDoc, session.id, context),
    ]);

    return { session, artifactsDoc, pinsDoc, notesDoc };
}

/** Strictly read-only Bot Home Shelf aggregate across active, archived, Pulse, routine, delegation and fork chats. */
export async function getBotHomeShelf(
    app: NadiApp,
    user: User,
    anchor: ConversationId,
): Promise<BotHomeShelfResponse> {
    const owner = currentOwner(app, user);
    const anchorMeta = activeAnchor(app, owner, anchor);
    const anchorNum = Number(anchor);
    const sessions = collectBotSessions(app, owner, anchor);

    const artifacts: BotShelfArtifact[] = [];
    const pins: BotShelfPin[] = [];
    const sessionNotes: BotShelfSessionNote[] = [];
    let anchorNotes: Notes = { text: "", rev: 0 };

    for (let i = 0; i < sessions.length; i += SNAPSHOT_BATCH_SIZE) {
        const chunk = sessions.slice(i, i + SNAPSHOT_BATCH_SIZE);
        const results = await Promise.all(chunk.map((session) => readSessionShelf(app, session)));

        for (const { session, artifactsDoc, pinsDoc, notesDoc } of results) {
            const cid = Number(session.id);

            for (const item of artifactsView(artifactsDoc?.items ?? {})) {
                const latest = item.versions.at(-1);

                if (latest === undefined) {
                    continue;
                }

                artifacts.push({
                    conversationId: cid,
                    sessionTitle: session.title,
                    archived: session.archived,
                    ...item,
                    createdAt: latest.createdAt,
                });
            }

            for (const pin of pinsDoc?.items ?? []) {
                pins.push({
                    ...pin,
                    conversationId: cid,
                    sessionTitle: session.title,
                    archived: session.archived,
                });
            }

            if (cid === anchorNum) {
                anchorNotes = notesDoc ?? { text: "", rev: 0 };
            } else if (notesDoc !== undefined && notesDoc.text.trim() !== "") {
                sessionNotes.push({
                    ...notesDoc,
                    conversationId: cid,
                    sessionTitle: session.title,
                    archived: session.archived,
                });
            }
        }
    }

    artifacts.sort((a, b) => b.createdAt - a.createdAt || b.conversationId - a.conversationId);
    pins.sort((a, b) => b.at - a.at || b.conversationId - a.conversationId);
    sessionNotes.sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || b.conversationId - a.conversationId);

    return {
        anchor: anchorNum,
        botId: anchorMeta.bot!.id,
        artifacts,
        pins,
        anchorNotes,
        sessionNotes,
    };
}

type BotHomeRouteInput = {
    app: NadiApp;
    user: User;
    anchor: ConversationId;
    action: string | undefined;
    method: string;
    url: URL;
    readBody: () => Promise<unknown>;
};

/** HTTP route dispatcher for `/api/bot-home/:anchor[/:action]`. */
export async function dispatchBotHomeRoute({
    app,
    user,
    anchor,
    action,
    method,
    url,
    readBody,
}: BotHomeRouteInput): Promise<unknown> {
    if (action === undefined && method === "GET") {
        const folderId = url.searchParams.get("folder") ?? undefined;

        return getBotHome(app, user, anchor, { folderId });
    }

    if (action === "shelf" && method === "GET") {
        return getBotHomeShelf(app, user, anchor);
    }

    if (method !== "POST") {
        throw new HttpError(405, "Method not allowed");
    }

    const body = (await readBody()) as Record<string, unknown> | null;

    if (action === "pin") {
        return setBotHomePin(app, user, anchor, body);
    }

    if (action === "folders") {
        return mutateBotHomeFolder(app, user, anchor, body);
    }

    if (action === "assign") {
        return assignBotHomeFolder(app, user, anchor, body);
    }

    throw new HttpError(404, "Unknown API route");
}
