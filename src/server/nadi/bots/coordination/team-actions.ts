/**
 * Action handlers for the unified `team` tool beyond `start` and `send`:
 * `ask`, `reply`, `list`, `status`, `read`, `stop`, and `accept`.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    AssistantEntry,
    type ConversationId,
    type EntryId,
    InboxDoc,
    LiveDoc,
    type SubmissionId,
    type TaskId,
    type ToolExecutionApi,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import type {
    QuickWorkerEngine,
    TeamAction,
    TeamToolRequest,
} from "../../../extension-runtime/host.ts";
import { describe, HttpError } from "../../../runtime/errors.ts";
import {
    LinkedSessionPeersDoc,
    SubagentsDoc,
    type TeamAskRecord,
    type TeamCallOutcome,
    type TeamEngine,
    TeamWorkDoc,
    type TeamWorkerOperation,
} from "../../../storage/docs.ts";
import { quoted } from "../../../sessions/runs/fence.ts";
import { callKey } from "../../../sessions/lifecycle/linked-sessions.ts";
import { releaseSessionWorktree } from "../../../work/code/worktrees.ts";
import {
    assistantText,
    formatWorktreeTag,
    isTeamOperationActive,
    pruneAsks,
    pruneCalls,
    recordCallResult,
    type ResolvedTarget,
} from "./team-ops.ts";

export type TeamActionDeps = {
    app: NadiApp;
    quick: () => QuickWorkerEngine | undefined;
    engineCaps: (
        source: ConversationId,
        ctx: Context,
    ) => Promise<{ canQuick: boolean; canSession: boolean }>;
    authorizeEngine: (
        engine: TeamEngine,
        action: TeamAction,
        api: ToolExecutionApi,
        ctx: Context,
        worker?: ConversationId,
    ) => Promise<void>;
    resolveTarget: (
        source: ConversationId,
        rawHandle: string | undefined,
        ctx: Context,
        options?: { by?: string; requireSteer?: boolean },
    ) => Promise<ResolvedTarget>;
};

async function recordAskInTx(
    app: NadiApp,
    tx: Tx,
    opts: {
        source: ConversationId;
        target: ResolvedTarget;
        askId: string;
        replyAddress: string;
        question: string;
        token: string;
        by?: string;
        result?: string;
    },
): Promise<void> {
    const doc = await tx.doc(TeamWorkDoc, opts.source);
    const now = app.now();
    const entry: TeamAskRecord = {
        id: opts.askId,
        from: opts.source,
        to: opts.target.worker,
        fromAddress: opts.replyAddress,
        toAddress: opts.target.handle,
        question: opts.question.slice(0, 400),
        status: "pending",
        createdAt: now,
    };

    doc.asks ??= {};
    pruneAsks(doc.asks, now);
    doc.asks[opts.askId] ??= entry;

    if (opts.target.engine === "session") {
        const peerDoc = await tx.doc(TeamWorkDoc, opts.target.worker);

        peerDoc.asks ??= {};
        pruneAsks(peerDoc.asks, now);
        peerDoc.asks[opts.askId] ??= { ...entry };
    }

    pruneCalls(doc.calls, now);
    doc.calls[opts.token] = {
        action: "ask",
        engine: opts.target.engine,
        handle: opts.target.handle,
        worker: opts.target.worker,
        operationId: opts.askId,
        ...(opts.by === undefined ? {} : { by: opts.by }),
        ...(opts.result === undefined ? {} : { result: opts.result }),
        at: now,
    };
}

async function askQuick(
    deps: TeamActionDeps,
    opts: {
        target: ResolvedTarget;
        args: TeamToolRequest;
        askId: string;
        framed: string;
        token: string;
        api: ToolExecutionApi;
        ctx: Context;
    },
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const quick = deps.quick();

    if (quick === undefined) {
        throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
    }

    const { target, args, askId, framed, token, api, ctx } = opts;
    const text = `Asked ${target.handle} (${askId}). Its answer will come back when it finishes; do not poll.`;

    await quick.send(
        {
            name: target.handle,
            message: framed,
            followUp: args.steer === false,
            onCommit: (tx, info) =>
                recordAskInTx(deps.app, tx, {
                    source: api.conversationId,
                    target,
                    askId,
                    replyAddress: target.handle,
                    question: args.message!,
                    token,
                    by: info.requestedBy,
                    result: text,
                }),
        },
        api,
        ctx,
    );

    return { text, details: { action: "ask", id: askId, handle: target.handle } };
}

async function askSession(
    deps: TeamActionDeps,
    opts: {
        target: ResolvedTarget;
        args: TeamToolRequest;
        askId: string;
        replyAddress: string;
        framed: string;
        token: string;
        frozenBy?: string;
        api: ToolExecutionApi;
        ctx: Context;
    },
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const { app } = deps;
    const { target, args, askId, replyAddress, framed, token, frozenBy, api, ctx } = opts;
    const source = api.conversationId;
    const { user } = await app.linkedSessions.resolvePeer(source, target.handle, { by: frozenBy });

    await app.harness.commit(
        (tx) =>
            recordAskInTx(app, tx, {
                source,
                target,
                askId,
                replyAddress,
                question: args.message!,
                token,
                by: user.id,
            }),
        ctx,
    );
    await app.linkedSessions.deliverTeamMessage({
        source,
        target: target.worker,
        user,
        message: framed,
        steer: args.steer !== false,
        token,
    });
    const text = `Asked ${target.handle} (${askId}). Wait for its correlated reply; do not poll.`;

    await recordCallResult(app, source, token, text, ctx);

    return { text, details: { action: "ask", id: askId, handle: target.handle } };
}

export async function teamAsk(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    if (!args.message?.trim()) {
        throw new HttpError(400, "ask needs a message.");
    }

    const source = api.conversationId;
    const token = callKey(source, `${api.taskId}:${api.callId}`);
    const prior = (await deps.app.harness.snapshot(TeamWorkDoc, source, ctx))?.calls[token];

    if (prior?.result !== undefined) {
        return { text: prior.result };
    }

    const target = await deps.resolveTarget(source, prior?.handle ?? args.to ?? args.id, ctx, {
        by: prior?.by,
    });

    await deps.authorizeEngine(target.engine, "ask", api, ctx, target.worker);
    const askId = prior?.operationId ?? `ask-${token.slice(0, 12)}`;

    if (target.engine === "quick") {
        const framed = `[Team question ${askId}]\n${args.message}`;

        return askQuick(deps, { target, args, askId, framed, token, api, ctx });
    }

    const replyAddress = await deps.app.linkedSessions.addressOf(target.worker, source);
    const framed = `[Team question ${askId} from ${replyAddress} — reply with team(action: "reply", id: "${askId}", to: "${replyAddress}", message: "...")]\n${args.message}`;

    return askSession(deps, {
        target,
        args,
        askId,
        replyAddress,
        framed,
        token,
        frozenBy: prior?.by,
        api,
        ctx,
    });
}

async function markAskAnsweredInTx(
    tx: Tx,
    chat: ConversationId,
    askId: string | undefined,
    answer: string,
    now: number,
): Promise<void> {
    if (askId === undefined) {
        return;
    }

    const ask = (await tx.doc(TeamWorkDoc, chat)).asks?.[askId];

    if (ask === undefined) {
        return;
    }

    if (ask.status === "stopped") {
        throw new HttpError(409, `Question ${askId} was cancelled.`);
    }

    ask.status = "answered";
    ask.answer = answer.slice(0, 400);
    ask.answeredAt = now;
}

function resolveReplyAsk(
    doc: Readonly<ReturnType<typeof TeamWorkDoc.definition.initial>> | undefined,
    args: TeamToolRequest,
    prior: TeamCallOutcome | undefined,
): { askId?: string; handle?: string } {
    const askId = args.id ?? prior?.operationId;
    const ask = askId ? doc?.asks?.[askId] : undefined;

    if (ask?.status === "stopped") {
        throw new HttpError(409, `Question ${askId} was cancelled; do not send a reply.`);
    }

    return { askId, handle: prior?.handle ?? args.to ?? ask?.fromAddress };
}

async function replySession(
    deps: TeamActionDeps,
    opts: {
        target: ResolvedTarget;
        args: TeamToolRequest;
        askId: string | undefined;
        token: string;
        frozenBy: string | undefined;
        api: ToolExecutionApi;
        ctx: Context;
    },
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const { app } = deps;
    const { target, args, askId, token, frozenBy, api, ctx } = opts;
    const source = api.conversationId;
    const { user } = await app.linkedSessions.resolvePeer(source, target.handle, { by: frozenBy });
    const replyFrom = await app.linkedSessions.addressOf(target.worker, source);
    const framed =
        askId !== undefined
            ? `[Team reply to ${askId} from ${replyFrom}]\n${args.message}`
            : `[Team reply from ${replyFrom}]\n${args.message}`;

    await app.harness.commit(async (tx) => {
        const now = app.now();

        await markAskAnsweredInTx(tx, source, askId, args.message!, now);
        await markAskAnsweredInTx(tx, target.worker, askId, args.message!, now);
        const ownDoc = await tx.doc(TeamWorkDoc, source);

        pruneCalls(ownDoc.calls, now);
        ownDoc.calls[token] = {
            action: "reply",
            engine: "session",
            handle: target.handle,
            worker: target.worker,
            ...(askId === undefined ? {} : { operationId: askId }),
            by: user.id,
            at: now,
        };
    }, ctx);
    await app.linkedSessions.deliverTeamMessage({
        source,
        target: target.worker,
        user,
        message: framed,
        steer: args.steer !== false,
        token,
    });
    const text = askId ? `Replied to ${askId} (${target.handle}).` : `Replied to ${target.handle}.`;

    await recordCallResult(app, source, token, text, ctx);

    return {
        text,
        details: {
            action: "reply",
            ...(askId === undefined ? {} : { id: askId }),
            handle: target.handle,
        },
    };
}

async function replyQuick(
    deps: TeamActionDeps,
    opts: {
        target: ResolvedTarget;
        args: TeamToolRequest;
        askId: string | undefined;
        token: string;
        api: ToolExecutionApi;
        ctx: Context;
    },
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const quick = deps.quick();

    if (quick === undefined) {
        throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
    }

    const { target, args, askId, token, api, ctx } = opts;
    const source = api.conversationId;
    const framed =
        askId !== undefined
            ? `[Team reply to ${askId} from ${target.handle}]\n${args.message}`
            : `[Team reply from ${target.handle}]\n${args.message}`;
    const text = askId ? `Replied to ${askId} (${target.handle}).` : `Replied to ${target.handle}.`;

    await quick.send(
        {
            name: target.handle,
            message: framed,
            followUp: args.steer === false,
            onCommit: async (tx, info) => {
                const ownDoc = await tx.doc(TeamWorkDoc, source);
                const now = deps.app.now();

                pruneCalls(ownDoc.calls, now);
                ownDoc.calls[token] = {
                    action: "reply",
                    engine: "quick",
                    handle: target.handle,
                    worker: target.worker,
                    ...(askId === undefined ? {} : { operationId: askId }),
                    ...(info.requestedBy === undefined ? {} : { by: info.requestedBy }),
                    result: text,
                    at: now,
                };
            },
        },
        api,
        ctx,
    );

    return {
        text,
        details: {
            action: "reply",
            ...(askId === undefined ? {} : { id: askId }),
            handle: target.handle,
        },
    };
}

export async function teamReply(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    if (!args.message?.trim()) {
        throw new HttpError(400, "reply needs a message.");
    }

    const source = api.conversationId;
    const token = callKey(source, `${api.taskId}:${api.callId}`);
    const doc = await deps.app.harness.snapshot(TeamWorkDoc, source, ctx);
    const prior = doc?.calls[token];

    if (prior?.result !== undefined) {
        return { text: prior.result };
    }

    const { askId, handle } = resolveReplyAsk(doc, args, prior);
    const target = await deps.resolveTarget(source, handle, ctx, { by: prior?.by });

    await deps.authorizeEngine(target.engine, "reply", api, ctx, target.worker);

    if (target.engine === "session") {
        return replySession(deps, {
            target,
            args,
            askId,
            token,
            frozenBy: prior?.by,
            api,
            ctx,
        });
    }

    return replyQuick(deps, { target, args, askId, token, api, ctx });
}

function formatSessionPeerLine(
    app: NadiApp,
    each: Awaited<ReturnType<NadiApp["linkedSessions"]["list"]>>[number],
    peersMap: Readonly<Record<string, number>>,
): string {
    if (each.title === undefined) {
        return `${each.address} · not everyone here may see its details`;
    }

    const targetId = peersMap[each.address] as ConversationId | undefined;
    const wt = targetId === undefined ? undefined : app.sessionMeta(targetId)?.worktree;
    const archived = each.archived ? " · archived" : "";

    return `${each.address} · ${quoted(each.title)} · ${each.busy ? "working" : "idle"}${archived}${formatWorktreeTag(wt)} · ${quoted(each.cwd ?? "")}`;
}

export async function teamList(
    deps: TeamActionDeps,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<string> {
    const { app } = deps;
    const source = api.conversationId;
    const { canQuick, canSession } = await deps.engineCaps(source, ctx);
    const lines: string[] = [];

    if (canSession) {
        const peers = await app.linkedSessions.list(source);
        const peersMap =
            (await app.harness.snapshot(LinkedSessionPeersDoc, source, ctx))?.peers ?? {};

        for (const each of peers) {
            lines.push(formatSessionPeerLine(app, each, peersMap));
        }
    }

    if (canQuick) {
        const subDoc = await app.harness.snapshot(SubagentsDoc, source, ctx);
        const onHost = app.onHost(source);

        for (const [name, record] of Object.entries(subDoc?.agents ?? {})) {
            if (app.onHost(record.conversationId) !== onHost) {
                continue;
            }

            const live = await app.harness.snapshot(LiveDoc, record.conversationId, ctx);
            const state = live?.run !== undefined ? "working" : record.failed ? "failed" : "idle";

            lines.push(`${name} · quick · ${state}`);
        }
    }

    return lines.length === 0 ? "No linked sessions yet." : lines.join("\n");
}

async function readBoundAnswer(
    app: NadiApp,
    worker: ConversationId,
    boundEntry: EntryId | undefined,
    ctx: Context,
): Promise<string | undefined> {
    const raw = await app.harness.commit(async (tx) => {
        if (boundEntry !== undefined) {
            const entry = await tx.entry(AssistantEntry, boundEntry);

            return assistantText(entry?.model?.[0] as AssistantMessage | undefined);
        }

        const page = await tx.scanEntries({ conversationId: worker }, 8);
        const found = page.items.find((entry) => AssistantEntry.is(entry));

        return assistantText(found?.model?.[0] as AssistantMessage | undefined);
    }, ctx);

    if (!raw) {
        return undefined;
    }

    const maxChars = app.config.limit("sessionAnswerChars");

    return raw.length > maxChars
        ? `${raw.slice(0, maxChars)}\n… (${String(raw.length - maxChars)} more characters)`
        : raw;
}

async function sessionStatusLine(
    app: NadiApp,
    source: ConversationId,
    target: ResolvedTarget,
    ctx: Context,
    includeAnswer: boolean,
): Promise<string> {
    if (!app.linkedSessions.sharedAudience(source, target.worker)) {
        return `${target.handle} · session · not everyone here may see its details`;
    }

    const meta = app.sessionMeta(target.worker);
    const live = await app.harness.snapshot(LiveDoc, target.worker, ctx);
    const teamDoc = await app.harness.snapshot(TeamWorkDoc, source, ctx);
    const latestOp = Object.values(teamDoc?.operations ?? {})
        .filter((op) => op.engine === "session" && op.worker === target.worker)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const busy = live?.run !== undefined;
    const state = busy ? "working" : (latestOp?.status ?? "idle");
    const head = `${target.handle} · session · ${quoted(meta?.title ?? "Linked session")} · ${state}${formatWorktreeTag(meta?.worktree)}`;

    if (!includeAnswer || busy) {
        return head;
    }

    const report = await readBoundAnswer(app, target.worker, latestOp?.answerEntry, ctx);

    return report === undefined ? head : `${head}\n${report}`;
}

async function statusAll(
    deps: TeamActionDeps,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<string> {
    const { app } = deps;
    const source = api.conversationId;
    const { canQuick, canSession } = await deps.engineCaps(source, ctx);
    const parts: string[] = [];

    if (canSession) {
        const peers = await app.linkedSessions.list(source);
        const peersMap =
            (await app.harness.snapshot(LinkedSessionPeersDoc, source, ctx))?.peers ?? {};

        for (const peer of peers) {
            const targetId = peersMap[peer.address] as ConversationId | undefined;

            if (targetId !== undefined) {
                parts.push(
                    await sessionStatusLine(
                        app,
                        source,
                        { engine: "session", handle: peer.address, worker: targetId },
                        ctx,
                        false,
                    ),
                );
            }
        }
    }

    const quick = deps.quick();

    if (canQuick && quick !== undefined) {
        const sub = await quick.status("all", api, ctx);

        if (sub !== "No subagents.") {
            parts.push(sub);
        }
    }

    return parts.length === 0 ? "No team workers." : parts.join("\n");
}

export async function teamStatus(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<string> {
    const source = api.conversationId;
    const handle = args.to ?? args.id;

    if (handle === undefined || handle === "all") {
        return statusAll(deps, api, ctx);
    }

    const target = await deps.resolveTarget(source, handle, ctx, { requireSteer: false });

    await deps.authorizeEngine(target.engine, "status", api, ctx, target.worker);

    if (target.engine === "quick") {
        const quick = deps.quick();

        if (quick === undefined) {
            throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
        }

        return quick.status(target.handle, api, ctx);
    }

    return sessionStatusLine(deps.app, source, target, ctx, true);
}

export async function teamRead(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<string> {
    const source = api.conversationId;
    const target = await deps.resolveTarget(source, args.to ?? args.id, ctx, {
        requireSteer: false,
    });

    await deps.authorizeEngine(target.engine, "read", api, ctx, target.worker);

    if (target.engine === "quick") {
        const quick = deps.quick();

        if (quick === undefined) {
            throw new HttpError(503, "Quick worker engine (subagents) is not loaded.");
        }

        return quick.read(target.handle, api, ctx);
    }

    if (!deps.app.linkedSessions.sharedAudience(source, target.worker)) {
        throw new HttpError(403, "Not everyone in this session may read that worker's details.");
    }

    return sessionStatusLine(deps.app, source, target, ctx, true);
}

async function stopPendingAsksInTx(
    tx: Tx,
    source: ConversationId,
    target: ResolvedTarget,
): Promise<void> {
    const doc = await tx.doc(TeamWorkDoc, source);

    for (const ask of Object.values(doc.asks ?? {})) {
        if ((ask.to === target.worker || ask.from === target.worker) && ask.status === "pending") {
            ask.status = "stopped";
        }
    }

    if (target.engine !== "session") {
        return;
    }

    const workerDoc = await tx.doc(TeamWorkDoc, target.worker);

    for (const ask of Object.values(workerDoc.asks ?? {})) {
        if (ask.status === "pending" && (ask.from === source || ask.to === source)) {
            ask.status = "stopped";
        }
    }
}

async function stopQuickStateInTx(
    tx: Tx,
    source: ConversationId,
    handle: string,
    now: number,
): Promise<void> {
    const subDoc = await tx.doc(SubagentsDoc, source);

    if (subDoc.agents[handle] !== undefined) {
        subDoc.agents[handle]!.stoppedBy = { by: "parent", at: now };
    }
}

async function clearQueuedSubsInTx(
    tx: Tx,
    worker: ConversationId,
    boundSubs: readonly SubmissionId[],
): Promise<void> {
    if (boundSubs.length === 0) {
        return;
    }

    const inbox = await tx.doc(InboxDoc, worker);
    const subs = await Promise.all(boundSubs.map((subId) => tx.submission(subId)));
    const subSet = new Set(boundSubs);

    inbox.items = inbox.items.filter((item) => !subSet.has(item.id));

    for (const sub of subs) {
        if (sub?.status === "queued") {
            tx.settleSubmission(sub.id, { status: "unanswered", reason: "aborted" });
        }
    }
}

function markStoppedOps(
    ops: Record<string, TeamWorkerOperation>,
    worker: ConversationId,
    boundOpId: string | undefined,
    restrictToBound: boolean,
    now: number,
): { firstOpId?: string; reporters: TaskId[]; boundSubs: SubmissionId[] } {
    const reporters: TaskId[] = [];
    const boundSubs: SubmissionId[] = [];
    let firstOpId: string | undefined;

    for (const op of Object.values(ops)) {
        if (op.worker !== worker || !isTeamOperationActive(op)) {
            continue;
        }

        if (restrictToBound && op.id !== boundOpId) {
            continue;
        }

        firstOpId ??= op.id;
        op.status = "stopped";
        op.stoppedBy = { by: "parent", at: now };
        op.updatedAt = now;

        if (op.reporter !== undefined) {
            reporters.push(op.reporter);
        }

        if (op.submission !== undefined) {
            boundSubs.push(op.submission);
        }
    }

    return { firstOpId, reporters, boundSubs };
}

async function bindStopInTx(
    app: NadiApp,
    tx: Tx,
    source: ConversationId,
    target: ResolvedTarget,
    token: string,
): Promise<{ boundRunTaskId?: TaskId; reporters: TaskId[] }> {
    const doc = await tx.doc(TeamWorkDoc, source);
    const existing = doc.calls[token];
    const now = app.now();
    const live = await tx.doc(LiveDoc, target.worker);
    const boundRunTaskId = existing !== undefined ? existing.boundRunTaskId : live.run?.taskId;
    const { firstOpId, reporters, boundSubs } = markStoppedOps(
        doc.operations,
        target.worker,
        existing?.operationId,
        existing !== undefined,
        now,
    );

    await stopPendingAsksInTx(tx, source, target);

    if (target.engine === "quick") {
        await stopQuickStateInTx(tx, source, target.handle, now);
    }

    await clearQueuedSubsInTx(tx, target.worker, boundSubs);

    const requester = app.attribution.requesterOf(source);

    pruneCalls(doc.calls, now);
    doc.calls[token] ??= {
        action: "stop",
        engine: target.engine,
        handle: target.handle,
        worker: target.worker,
        ...(firstOpId === undefined ? {} : { operationId: firstOpId }),
        ...(boundRunTaskId === undefined ? {} : { boundRunTaskId }),
        ...(requester === undefined ? {} : { by: requester }),
        at: now,
    };

    return { boundRunTaskId, reporters };
}

export async function teamStop(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const { app } = deps;
    const source = api.conversationId;
    const token = callKey(source, `${api.taskId}:${api.callId}`);
    const prior = (await app.harness.snapshot(TeamWorkDoc, source, ctx))?.calls[token];

    if (prior?.result !== undefined) {
        return { text: prior.result };
    }

    const target =
        prior?.worker !== undefined && prior.handle !== undefined
            ? { engine: prior.engine, handle: prior.handle, worker: prior.worker }
            : await deps.resolveTarget(source, args.to ?? args.id, ctx, { by: prior?.by });

    await deps.authorizeEngine(target.engine, "stop", api, ctx, target.worker);

    if (target.engine === "session") {
        if (!app.linkedSessions.leads(source, target.worker)) {
            throw new HttpError(403, "Only the lead session that started this worker can stop it.");
        }

        const { user } = await app.linkedSessions.resolvePeer(source, target.handle, {
            by: prior?.by,
        });

        await app.requireDriver(target.worker, user);
    }

    const bound = await app.harness.commit(
        (tx) => bindStopInTx(app, tx, source, target, token),
        ctx,
    );

    if (bound.boundRunTaskId !== undefined) {
        await app.harness.abortTask(bound.boundRunTaskId, ctx).catch(() => undefined);
    }

    for (const reporter of bound.reporters) {
        await app.harness.abortTask(reporter, ctx).catch(() => undefined);
    }

    const text = `Stopped ${target.handle}.`;

    await recordCallResult(app, source, token, text, ctx);

    return {
        text,
        details: {
            action: "stop",
            engine: target.engine,
            handle: target.handle,
            worker: target.worker,
        },
    };
}

export async function teamAccept(
    deps: TeamActionDeps,
    args: TeamToolRequest,
    api: ToolExecutionApi,
    ctx: Context,
): Promise<{ text: string; details?: Record<string, JsonValue> }> {
    const { app } = deps;
    const source = api.conversationId;
    const token = callKey(source, `${api.taskId}:${api.callId}`);
    const prior = (await app.harness.snapshot(TeamWorkDoc, source, ctx))?.calls[token];

    if (prior?.result !== undefined) {
        return { text: prior.result };
    }

    const target =
        prior?.worker !== undefined && prior.handle !== undefined
            ? { engine: prior.engine, handle: prior.handle, worker: prior.worker }
            : await deps.resolveTarget(source, args.to ?? args.id, ctx, { by: prior?.by });

    if (target.engine !== "session") {
        throw new HttpError(
            400,
            "Quick workers do not have a git worktree to accept; only session workers started with worktree: true can be accepted.",
        );
    }

    await deps.authorizeEngine("session", "accept", api, ctx, target.worker);

    if (!app.linkedSessions.leads(source, target.worker)) {
        throw new HttpError(
            403,
            "Only the lead session that started this worker can accept its worktree.",
        );
    }

    const { user } = await app.linkedSessions.resolvePeer(source, target.handle, {
        by: prior?.by,
    });

    app.requireSee(user, target.worker);
    await app.requireDriver(target.worker, user);

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(TeamWorkDoc, source);
        const now = app.now();

        pruneCalls(doc.calls, now);
        doc.calls[token] ??= {
            action: "accept",
            engine: "session",
            handle: target.handle,
            worker: target.worker,
            by: user.id,
            at: now,
        };
    }, ctx);

    const branch = await releaseSessionWorktree(app, target.worker);

    await app.collab
        .activity(
            target.worker,
            user,
            `released the worktree; the branch ${branch} stays and this session is read-only`,
        )
        .catch((error: unknown) => app.log(`team accept activity note failed: ${describe(error)}`));
    const text = `Accepted worktree for ${target.handle}. Branch ${branch} is preserved (not auto-merged), checkout removed, and session history is now read-only.`;

    await recordCallResult(app, source, token, text, ctx);

    return {
        text,
        details: {
            action: "accept",
            engine: "session",
            handle: target.handle,
            worker: target.worker,
            branch,
        },
    };
}
