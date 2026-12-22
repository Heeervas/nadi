/**
 * A routine that starts a fresh chat per run. The chat is created by the server-only `routine-run` start namespace,
 * keyed by the sending's request id, so a replay after a crash finds the chat it already made. The chat carries the
 * routine's schedule id (`routine`) and a `routineRun` marker, so Sessions hides it and Routines lists it.
 */
import { createHash } from "node:crypto";
import {
    AgentDoc,
    InboxDoc,
    LiveDoc,
    type ConversationId,
    type Tx,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { NadiApp } from "../app.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { saveSpeed } from "../models/providers/request-speed.ts";
import { checkRoutineSpeed, routineSelector } from "./routine-model.ts";
import { checkDelegationPair, type DelegationPick } from "../nadi/bots/profile-model.ts";
import { startProfileSession } from "../nadi/bots/coordination/profile-sessions.ts";
import { HttpError } from "../runtime/errors.ts";
import {
    chatIsArchived,
    ScheduleDoc,
    SessionsDoc,
    type Schedule,
    type SessionMeta,
} from "../storage/docs.ts";
import { isDeletedInTx, MAX_SESSIONS } from "../sessions/lifecycle/session-cleanup.ts";

const LATEST_RUN_CHATS = 5;

/** Every routine's run chats by `<home>:<schedule>`, found in one pass over the sessions. */
export function indexRunChats(catalogue: Readonly<Record<string, SessionMeta>>) {
    const runChats = new Map<string, [string, SessionMeta][]>();

    for (const [id, meta] of Object.entries(catalogue)) {
        const run = meta.routineRun;

        // A run settled quietly left an empty chat, archived (`Schedules.quietEnded`): nothing to open.
        if (run?.admitted === true && !(meta.routineQuiet !== undefined && chatIsArchived(meta))) {
            const key = `${run.home}:${run.schedule}`;
            const chats = runChats.get(key);

            if (chats === undefined) {
                runChats.set(key, [[id, meta]]);
            } else {
                chats.push([id, meta]);
            }
        }
    }

    return runChats;
}

export type RunChats = ReturnType<typeof indexRunChats>;

/** A routine's latest run chats, as its row shows them. */
export function runChatsOf(index: RunChats, home: string, schedule: Schedule) {
    const runChats = (index.get(`${home}:${schedule.id}`) ?? [])
        .sort(([aId, a], [bId, b]) => b.createdAt - a.createdAt || Number(bId) - Number(aId))
        .slice(0, LATEST_RUN_CHATS)
        .map(([id, meta]) => ({
            sessionId: Number(id),
            title: meta.title ?? "Run",
            createdAt: meta.createdAt,
            ...(meta.archived === true ? { archived: true as const } : {}),
        }));

    return {
        ...(schedule.perRun === undefined ? {} : { perRun: true as const }),
        ...(runChats.length === 0 ? {} : { runChats }),
    };
}

/** Capture the current pair without refreshing sign-ins or substituting a profile default. */
export async function routineModelPin(app: NadiApp, tx: Tx, chat: ConversationId) {
    await app.assertNotDeletedInTx(tx, chat);
    const { model, thinkingLevel } = await tx.doc(AgentDoc, chat);

    if (model === undefined) {
        throw new HttpError(409, "Pick a model for the routine's chat first.");
    }

    const known = app.models.getModel(model.provider, model.modelId);
    const thinking = thinkingLevel ?? "off";

    return {
        selector: {
            model: `${model.provider}/${model.modelId}`,
            thinking: known === undefined ? thinking : clampThinkingLevel(known, thinking),
        },
    };
}

/** Start (or find) the chat for one sending of a per-run routine. Throws an HttpError when it cannot start. */
export async function startRunChat(
    app: NadiApp,
    home: ConversationId,
    schedule: Schedule,
    requestId: string,
    reserve = false,
    options?: { passive?: boolean },
): Promise<ConversationId> {
    const owner = ownerOf(app);
    const anchor = app.sessionMeta(home)?.profileSession?.anchor;

    if (owner === undefined || anchor === undefined || schedule.perRun === undefined) {
        throw new HttpError(409, "This routine cannot start a chat for its run.");
    }

    const passive = options?.passive === true || schedule.perRun.passive === true;
    const keyInput = reserve
        ? `${requestId}:${schedule.next}:${String(schedule.gateRevision ?? 0)}`
        : requestId;
    const digest = createHash("sha256").update(keyInput).digest("hex").slice(0, 32);
    const key = `${String(schedule.taskId)}-${digest}`;
    const started = await startProfileSession(
        app,
        owner,
        anchor as unknown as ConversationId,
        key,
        {
            origin: "routine-run",
            ...(passive ? {} : { selector: routineSelector(schedule) }),
            routineRun: {
                home: Number(home),
                schedule: schedule.id,
                key,
                ...(reserve
                    ? {
                          reserve: {
                              requestId,
                              gateRevision: schedule.gateRevision,
                              perRun: schedule.perRun,
                              modelChoice: schedule.modelChoice,
                          },
                      }
                    : {}),
            },
        },
    );

    return started.id;
}

/** Admit a fresh per-run chat for a passive (no-model) script/report delivery without requiring a model pin or quota. */
export async function admitPassiveRunChat(
    app: NadiApp,
    tx: Tx,
    home: ConversationId,
    schedule: Schedule,
    chat: ConversationId,
    { title, now }: { title: string; now: number },
) {
    const owner = ownerOf(app);
    const meta = (await tx.doc(SessionsDoc)).items[String(chat)];
    const run = meta?.routineRun;

    if (
        meta === undefined ||
        run?.home !== Number(home) ||
        run.schedule !== schedule.id ||
        meta.archived === true ||
        owner === undefined ||
        !app.isOwnerPrivateSession(owner, chat, { reservedRoutineRun: true })
    ) {
        throw new HttpError(409, "The fresh chat for this run is no longer available and private.");
    }

    if (run.admitted === true || !(await pristineRunChat(tx, chat))) {
        throw new HttpError(409, "The fresh chat for this run already has work in it.");
    }

    run.admitted = true;

    if (title.trim() !== "") {
        meta.title = title.trim();
        meta.autoTitle = "manual";
    }

    meta.updatedAt = Math.max(meta.updatedAt, now);
    meta.lastEndedAt = Math.max(meta.lastEndedAt ?? 0, now);
}

/** Authenticate and reserve the first native input, inside the admission transaction. */
export async function admitRunChat(
    app: NadiApp,
    tx: Tx,
    home: ConversationId,
    schedule: Schedule,
    chat: ConversationId,
) {
    const owner = ownerOf(app);
    const meta = (await tx.doc(SessionsDoc)).items[String(chat)];
    const run = meta?.routineRun;
    const pick = meta?.profileSession?.delegationPick;

    if (
        run?.home !== Number(home) ||
        run.schedule !== schedule.id ||
        meta?.archived === true ||
        owner === undefined ||
        !app.isOwnerPrivateSession(owner, chat, { reservedRoutineRun: true }) ||
        pick === undefined
    ) {
        throw new HttpError(409, "The fresh chat for this run is no longer available and private.");
    }

    if (run.admitted === true || !(await pristineRunChat(tx, chat))) {
        throw new HttpError(409, "The fresh chat for this run already has work in it.");
    }

    const model = await checkRunPin(app, tx, chat, pick);

    if (schedule.modelChoice) {
        await saveSpeed(tx, chat, checkRoutineSpeed(model, schedule.modelChoice.speed));
    }

    run.admitted = true;
}

async function pristineRunChat(tx: Tx, chat: ConversationId): Promise<boolean> {
    // Live and queued work may not have entries yet. Even a settled direct input or native note
    // must not become context for the first routine turn. An untouched allocation has no entries.
    return (
        (await tx.doc(LiveDoc, chat)).run === undefined &&
        (await tx.doc(InboxDoc, chat)).items.length === 0 &&
        (await tx.latestEntryId(chat)) === undefined
    );
}

async function checkRunPin(app: NadiApp, tx: Tx, chat: ConversationId, pick: DelegationPick) {
    const agent = await tx.doc(AgentDoc, chat);

    if (
        agent.model?.provider !== pick.model.provider ||
        agent.model.modelId !== pick.model.modelId ||
        agent.thinkingLevel !== pick.thinkingLevel
    ) {
        throw new HttpError(
            409,
            "The fresh chat no longer has the routine's pinned model and thinking.",
        );
    }

    return checkDelegationPair(app, pick.model, pick.thinkingLevel);
}

const DAY = 86_400_000;

function pastArchiveAge(meta: SessionMeta, cutoff: number, now: number): boolean {
    if (meta.routineRun && meta.routineRun.admitted !== true) {
        return meta.updatedAt < now - DAY;
    }

    return meta.routineRun !== undefined && meta.archived !== true && meta.updatedAt < cutoff;
}

/** Run independently of delivery tasks: a cancelled, paused or re-pointed routine still has old chats. */
export async function archiveRoutineRuns(app: NadiApp, now = app.now()): Promise<void> {
    const cutoff = () => now - app.config.limit("routineRunArchiveDays") * DAY;
    const candidates = Object.entries(app.sessionCatalogue()).filter(([, meta]) =>
        pastArchiveAge(meta, cutoff(), now),
    );

    if (candidates.length === 0) {
        return;
    }

    // A programmable observer can have durable work without a live model turn.
    const { tasks } = await app.harness.inspect(context);
    const active = new Set(tasks.map(({ record }) => app.rootOf(record.conversationId)));

    // Recheck authoritative metadata and activity on the mutation line rather than archiving a stale list.
    const purge = await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);
        const observers: number[] = [];

        for (const [chat] of candidates) {
            const meta = items[chat];
            const id = Number(chat) as unknown as ConversationId;

            if (meta && pastArchiveAge(meta, cutoff(), now)) {
                if (meta.routineRun!.admitted === true) {
                    await archiveIdleRun(app, tx, meta, id);
                } else if (!active.has(id) && (await archiveIdleRun(app, tx, meta, id))) {
                    observers.push(Number(id));
                }
            }
        }

        return observers;
    }, context);
    const owner = ownerOf(app);

    // Cleanup rechecks the archive fence, prunes receipts and tombstones each session.
    while (owner && purge.length) {
        const batch = purge.splice(0, MAX_SESSIONS);

        await app.sessionCleanup.removeWithStats(owner.id, batch, { bulk: true });
    }
}

async function archiveIdleRun(app: NadiApp, tx: Tx, meta: SessionMeta, id: ConversationId) {
    if (await isDeletedInTx(tx, id)) {
        return false;
    }

    const live = await tx.doc(LiveDoc, id);
    const inbox = await tx.doc(InboxDoc, id);
    const { home, schedule } = meta.routineRun!;
    const holder = home as unknown as ConversationId;
    const allocation = (await isDeletedInTx(tx, holder))
        ? undefined
        : (await tx.doc(ScheduleDoc, holder)).items[schedule]?.runAllocation;

    if (
        live.run === undefined &&
        inbox.items.length === 0 &&
        allocation?.chat !== Number(id) &&
        !app.busyConversations().some((chat) => app.rootOf(chat) === id) &&
        (!meta.program || (await tx.task(meta.program.root))?.state.status === "terminal")
    ) {
        meta.archived = true;

        return true;
    }

    return false;
}
