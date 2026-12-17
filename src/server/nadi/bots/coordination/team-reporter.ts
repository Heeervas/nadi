/**
 * Durable reporter task and startup reconciliation for `team` `session`-engine worker operations (M6).
 * Binds delivered reports to the exact completed submission's `answer` entry and delivers once via
 * `admitDelegatedWake` + `helperRoute` + `admitWithColdResume`, honoring spend limits and stop gates.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
    AssistantEntry,
    type ConversationId,
    defineTask,
    type EntryId,
    type SubmissionId,
    type SubmissionRecord,
    type TaskId,
    type TaskRuntime,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import { describe } from "../../../runtime/errors.ts";
import {
    chatIsArchived,
    type HelperOrigin,
    TeamWorkDoc,
    type TeamWorkerOperation,
} from "../../../storage/docs.ts";
import { isDeletedInTx } from "../../../sessions/lifecycle/session-cleanup.ts";
import { admitWithColdResume } from "../../context/cold-resume.ts";
import { CHAT_SEARCH_TOOL } from "../../context/chat-search.ts";
import { GROUP_SOFT_CAP_NOTE } from "./groups.ts";
import type { WorkRole } from "./work-guard.ts";
import {
    assistantText,
    BACKGROUND_TASK,
    formatSessionReport,
    isTeamOperationActive,
    pauseWithSignal,
    pruneAsks,
    pruneCalls,
    pruneOperations,
    teamReportRequestId,
} from "./team-ops.ts";

const BG = BACKGROUND_CONTEXT;
const HOLD_MS = 30_000;
const WAIT_RETRY_MS = 1_500;

export type SessionReportInput = {
    opId: string;
    source: ConversationId;
    worker: ConversationId;
    requestId: string;
    userId: string;
    replyTo: string;
};

type SessionReportState =
    | { phase: "wait" }
    | {
          phase: "report";
          outcome: "done" | "failed" | "aborted";
          body: string;
          answerEntry?: EntryId;
      };

type ReportRuntime = TaskRuntime<SessionReportInput, SessionReportState, null, object>;

type SettledLike = {
    status: "done" | "unanswered";
    type?: string;
    answer?: EntryId;
    reason?: string;
    detail?: unknown;
};

async function waitForSpendLimit(
    app: NadiApp,
    source: ConversationId,
    signal: AbortSignal,
): Promise<void> {
    if (app.spend.heldBack(source) === undefined) {
        return;
    }

    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const done = (error?: unknown) => {
            clearTimeout(timer);
            unsub();
            signal.removeEventListener("abort", onAbort);

            if (error !== undefined) {
                reject(error);
            } else {
                resolve();
            }
        };

        const onAbort = () => done(signal.reason);
        const unsub = app.spend.onLimitsChanged(() => {
            if (app.spend.heldBack(source) === undefined) {
                done();
            }
        });
        const timer = setTimeout(() => done(), HOLD_MS);

        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function unansweredBody(settled: SettledLike): { outcome: "failed" | "aborted"; body: string } {
    if (settled.reason === "aborted") {
        return { outcome: "aborted", body: "its run was stopped" };
    }

    const detail =
        typeof settled.detail === "object" && settled.detail !== null && "message" in settled.detail
            ? String((settled.detail as { message?: unknown }).message ?? "")
            : "";

    return {
        outcome: "failed",
        body: detail || `its run failed (${settled.reason ?? "unanswered"})`,
    };
}

function clipAnswer(raw: string, maxChars: number): string {
    if (raw === "") {
        return "(no final answer: open the session for what it did)";
    }

    return raw.length > maxChars
        ? `${raw.slice(0, maxChars)}\n… (${String(raw.length - maxChars)} more characters: open the session for the rest)`
        : raw;
}

async function resolveSettledReport(
    app: NadiApp,
    tx: Tx,
    input: SessionReportInput,
    settled: SettledLike,
) {
    const doc = await tx.doc(TeamWorkDoc, input.source);
    const op = doc.operations[input.opId];

    if (op === undefined || op.status === "stopped") {
        return {
            status: "terminal" as const,
            outcome: { status: "completed" as const, result: null },
        };
    }

    const now = app.now();

    if (settled.status === "unanswered") {
        const { outcome, body } = unansweredBody(settled);

        op.status = "reporting";
        op.error = body;
        op.updatedAt = now;

        return {
            status: "running" as const,
            checkpoint: { phase: "report" as const, outcome, body },
        };
    }

    if (
        settled.answer !== undefined &&
        Object.values(doc.operations).some(
            (other) =>
                other.id !== op.id &&
                other.worker === op.worker &&
                other.answerEntry === settled.answer &&
                (other.status === "reporting" || other.status === "delivered"),
        )
    ) {
        op.answerEntry = settled.answer;
        op.status = "delivered";
        op.updatedAt = now;

        return {
            status: "terminal" as const,
            outcome: { status: "completed" as const, result: null },
        };
    }

    const entry =
        settled.answer === undefined ? undefined : await tx.entry(AssistantEntry, settled.answer);
    const body = clipAnswer(
        assistantText(entry?.model?.[0] as AssistantMessage | undefined),
        app.config.limit("sessionAnswerChars"),
    );

    op.status = "reporting";
    op.answerEntry = settled.answer;
    op.updatedAt = now;

    return {
        status: "running" as const,
        checkpoint: {
            phase: "report" as const,
            outcome: "done" as const,
            body,
            answerEntry: settled.answer,
        },
    };
}

async function handleNonSendRoute(
    app: NadiApp,
    tx: Tx,
    op: TeamWorkerOperation,
    route: "wait" | "held" | "stopped",
    ctx: { source: ConversationId; reportRequestId: string; fullText: string; now: number },
): Promise<"done" | "wait"> {
    if (route === "wait") {
        return "wait";
    }

    if (route === "held") {
        op.status = "held";
        op.updatedAt = ctx.now;

        return "done";
    }

    if (op.origin?.delegation !== undefined) {
        await app.bots.delegations.admitDelegatedWake(
            tx,
            ctx.source,
            op.origin.delegation,
            ctx.reportRequestId,
            undefined,
            ctx.fullText,
        );
    }

    op.status = "stopped";
    op.updatedAt = ctx.now;

    return "done";
}

async function admitTeamReport(
    app: NadiApp,
    tx: Tx,
    op: TeamWorkerOperation,
    route: "send" | "send-final",
    ctx: {
        source: ConversationId;
        sourceHandle: NonNullable<Awaited<ReturnType<ReportRuntime["conversation"]>>>;
        reportRequestId: string;
        fullText: string;
        now: number;
    },
): Promise<void> {
    const content = route === "send-final" ? `${ctx.fullText}${GROUP_SOFT_CAP_NOTE}` : ctx.fullText;
    const admitFn = () =>
        admitWithColdResume(
            tx,
            ctx.sourceHandle,
            { type: "input", content, whenBusy: "steer", requestId: ctx.reportRequestId },
            {
                now: ctx.now,
                idleMinutes: app.config.limit("coldResumeIdleMinutes"),
                minTokens: app.config.limit("coldResumeMinTokens"),
                deferred: app.config.deferredTools.includes(CHAT_SEARCH_TOOL),
                excluded: false,
            },
        );
    const wakeId =
        op.origin?.delegation !== undefined
            ? await app.bots.delegations.admitDelegatedWake(
                  tx,
                  ctx.source,
                  op.origin.delegation,
                  ctx.reportRequestId,
                  admitFn,
                  ctx.fullText,
              )
            : await admitFn();

    op.reportRequestId = ctx.reportRequestId;
    op.updatedAt = ctx.now;

    if (wakeId === undefined) {
        op.status = "stopped";

        return;
    }

    op.wakeSubmission = wakeId;
    op.status = "delivered";
}

async function deliverTeamReportInTx(
    app: NadiApp,
    tx: Tx,
    input: SessionReportInput,
    checkpoint: Extract<SessionReportState, { phase: "report" }>,
    sourceHandle: NonNullable<Awaited<ReturnType<ReportRuntime["conversation"]>>>,
    now: number,
): Promise<"done" | "wait"> {
    const source = input.source;
    const op = (await tx.doc(TeamWorkDoc, source)).operations[input.opId];

    if (op === undefined || op.status === "stopped" || op.status === "delivered") {
        return "done";
    }

    if ((await isDeletedInTx(tx, source)) || chatIsArchived(app.sessionMeta(source))) {
        op.status = "stopped";
        op.updatedAt = now;

        return "done";
    }

    const reportRequestId = op.reportRequestId ?? teamReportRequestId(op, input.userId);
    const existing = await tx.submissionByRequest(source, reportRequestId);

    if (existing !== undefined) {
        op.reportRequestId = reportRequestId;
        op.wakeSubmission = existing.id;
        op.status = "delivered";
        op.updatedAt = now;

        return "done";
    }

    const route = op.origin
        ? await app.bots.delegations.helperRoute(tx, source, op.origin)
        : "send";
    const fullText = formatSessionReport(input.replyTo, checkpoint.outcome, checkpoint.body);

    if (route !== "send" && route !== "send-final") {
        return handleNonSendRoute(app, tx, op, route, { source, reportRequestId, fullText, now });
    }

    if (app.sessionMeta(source)?.worktree?.release !== undefined) {
        op.status = "held";
        op.error = "Parent session is read-only.";
        op.updatedAt = now;

        return "done";
    }

    await admitTeamReport(app, tx, op, route, {
        source,
        sourceHandle,
        reportRequestId,
        fullText,
        now,
    });

    return "done";
}

async function runWaitPhase(
    app: NadiApp,
    input: SessionReportInput,
    runtime: ReportRuntime,
    ctx: Context,
): Promise<void> {
    let stopped = false;
    let sub: SubmissionRecord | undefined;

    await runtime.commit(async (tx) => {
        const op = (await tx.doc(TeamWorkDoc, input.source)).operations[input.opId];

        if (op === undefined || op.status === "stopped") {
            stopped = true;

            return undefined;
        }

        sub =
            op.submission !== undefined
                ? await tx.submission(op.submission)
                : await tx.submissionByRequest(input.worker, input.requestId);

        if (sub !== undefined && op.submission === undefined) {
            op.submission = sub.id;
            op.status = "running";
            op.updatedAt = app.now();
        }

        return undefined;
    }, ctx);

    if (stopped) {
        await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            ctx,
        );

        return;
    }

    if (sub === undefined) {
        const signal = AbortSignal.any(
            [runtime.signal, ctx.abortSignal].filter((s): s is AbortSignal => s !== undefined),
        );

        await pauseWithSignal(500, signal);

        return;
    }

    const handle = await app.harness.submission(sub.id, ctx);

    if (handle === undefined) {
        await runtime.commit(async (tx) => {
            const op = (await tx.doc(TeamWorkDoc, input.source)).operations[input.opId];

            if (op !== undefined && isTeamOperationActive(op)) {
                op.status = "failed";
                op.error = "Submission missing.";
                op.updatedAt = app.now();
            }

            return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);

        return;
    }

    const settled = await handle.wait(ctx);

    await runtime.commit((tx) => resolveSettledReport(app, tx, input, settled), ctx);
}

async function runReportPhase(
    app: NadiApp,
    input: SessionReportInput,
    checkpoint: Extract<SessionReportState, { phase: "report" }>,
    runtime: ReportRuntime,
    ctx: Context,
): Promise<void> {
    const signal = AbortSignal.any(
        [runtime.signal, ctx.abortSignal].filter((s): s is AbortSignal => s !== undefined),
    );

    await waitForSpendLimit(app, input.source, signal);
    const sourceHandle = await runtime.conversation(input.source, ctx);

    if (sourceHandle === undefined) {
        await runtime.commit(
            () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
            ctx,
        );

        return;
    }

    let result = "done" as "done" | "wait";

    await runtime.commit(async (tx) => {
        result = await deliverTeamReportInTx(app, tx, input, checkpoint, sourceHandle, app.now());

        return result === "done"
            ? { status: "terminal", outcome: { status: "completed", result: null } }
            : undefined;
    }, ctx);

    if (result === "wait") {
        await pauseWithSignal(WAIT_RETRY_MS, signal);
    }
}

export function defineTeamReportTask(app: NadiApp) {
    return defineTask<SessionReportInput, SessionReportState, null>({
        name: "nadi.team-session-reporter",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
            wait: (task, runtime, ctx) => runWaitPhase(app, task.input, runtime, ctx),
            report: (task, runtime, ctx) =>
                runReportPhase(
                    app,
                    task.input,
                    task.state.checkpoint as Extract<SessionReportState, { phase: "report" }>,
                    runtime,
                    ctx,
                ),
        },
        abort: (task, runtime, ctx) =>
            runtime.commit(async (tx) => {
                const op = (await tx.doc(TeamWorkDoc, task.input.source)).operations[
                    task.input.opId
                ];

                if (op !== undefined && isTeamOperationActive(op)) {
                    op.status = "stopped";
                    op.updatedAt = app.now();
                }

                return { status: "terminal", outcome: { status: "aborted" } };
            }, ctx),
    });
}

export type TeamReportTask = ReturnType<typeof defineTeamReportTask>;

async function reconcileOneOp(
    app: NadiApp,
    reportTask: TeamReportTask,
    source: ConversationId,
    op: TeamWorkerOperation,
): Promise<void> {
    const replyTo = await app.linkedSessions.addressOf(op.worker!, source).catch(() => op.handle);

    await app.harness.commit(async (tx) => {
        const current = (await tx.doc(TeamWorkDoc, source)).operations[op.id];

        if (!current || !isTeamOperationActive(current) || current.worker === undefined) {
            return;
        }

        const existingTask =
            current.reporter === undefined ? undefined : await tx.task(current.reporter);

        if (existingTask !== undefined && existingTask.state.status !== "terminal") {
            return;
        }

        const sub =
            current.submission !== undefined
                ? await tx.submission(current.submission)
                : await tx.submissionByRequest(current.worker, current.requestId);

        if (sub === undefined) {
            if (current.status !== "admitting") {
                current.status = "failed";
                current.error = "Worker submission missing after restart.";
                current.updatedAt = app.now();
            }

            return;
        }

        current.submission = sub.id;
        current.status = current.status === "admitting" ? "running" : current.status;
        current.reporter = await tx.createTask(
            reportTask,
            {
                opId: current.id,
                source,
                worker: current.worker,
                requestId: current.requestId,
                userId: current.requestedBy ?? "",
                replyTo,
            },
            { ...BACKGROUND_TASK, conversationId: source },
        );
        current.updatedAt = app.now();
    }, BG);
}

/** Persist a new `session`-engine operation and call binding in the creation commit. */
export async function recordSessionStartInTx(
    app: NadiApp,
    tx: Tx,
    opts: {
        source: ConversationId;
        made: { session: ConversationId; address: string };
        opId: string;
        token: string;
        requestId: string;
        userId: string;
        origin?: HelperOrigin;
        ownerDirect: boolean;
        role?: WorkRole;
        resourceKey?: string;
    },
): Promise<void> {
    const doc = await tx.doc(TeamWorkDoc, opts.source);
    const now = app.now();

    pruneOperations(doc.operations, now);
    pruneCalls(doc.calls, now);
    pruneAsks(doc.asks, now);
    doc.operations[opts.opId] ??= {
        id: opts.opId,
        engine: "session",
        handle: opts.made.address,
        worker: opts.made.session,
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(opts.ownerDirect ? { ownerDirect: true as const, ownerId: opts.userId } : {}),
        requestedBy: opts.userId,
        requestId: opts.requestId,
        status: "admitting",
        ...(opts.role ? { role: opts.role } : {}),
        ...(opts.resourceKey ? { resourceKey: opts.resourceKey } : {}),
        createdAt: now,
        updatedAt: now,
    };
    doc.calls[opts.token] = {
        action: "start",
        engine: "session",
        handle: opts.made.address,
        worker: opts.made.session,
        operationId: opts.opId,
        by: opts.userId,
        at: now,
    };
}

/** Persist a `session`-engine `send` call binding and optional lead-owned admitting operation. */
export async function recordSessionSendInTx(
    app: NadiApp,
    tx: Tx,
    opts: {
        source: ConversationId;
        taskId: TaskId;
        worker: ConversationId;
        handle: string;
        opId: string;
        token: string;
        requestId: string;
        userId: string;
        leads: boolean;
        ownerDirect: boolean;
    },
): Promise<void> {
    const doc = await tx.doc(TeamWorkDoc, opts.source);
    const now = app.now();

    pruneOperations(doc.operations, now);
    pruneCalls(doc.calls, now);
    pruneAsks(doc.asks, now);
    await app.linkedSessions.recordCallInTx(tx, opts.source, opts.token, opts.worker, opts.userId);

    if (opts.leads) {
        const origin = await app.bots.delegations.helperOrigin(tx, opts.source, opts.taskId);

        doc.operations[opts.opId] ??= {
            id: opts.opId,
            engine: "session",
            handle: opts.handle,
            worker: opts.worker,
            ...(origin ? { origin } : {}),
            ...(opts.ownerDirect ? { ownerDirect: true as const, ownerId: opts.userId } : {}),
            requestedBy: opts.userId,
            requestId: opts.requestId,
            status: "admitting",
            createdAt: now,
            updatedAt: now,
        };
    }

    doc.calls[opts.token] = {
        action: "send",
        engine: "session",
        handle: opts.handle,
        worker: opts.worker,
        ...(opts.leads ? { operationId: opts.opId } : {}),
        by: opts.userId,
        at: now,
    };
}

/**
 * Deliver a session-engine message; if delivery throws before any submission is recorded for the
 * admitting op, terminalize that op to `failed` so callers/delegations never hang in `admitting`.
 */
export async function deliverSessionOp(
    app: NadiApp,
    opts: Parameters<NadiApp["linkedSessions"]["deliverTeamMessage"]>[0] & {
        opId?: string;
        ctx: Context;
    },
): Promise<{ submissionId: SubmissionId; requestId: string; replyTo: string }> {
    try {
        return await app.linkedSessions.deliverTeamMessage(opts);
    } catch (error) {
        if (opts.opId !== undefined) {
            await app.harness
                .commit(async (tx) => {
                    const op = (await tx.doc(TeamWorkDoc, opts.source)).operations[opts.opId!];

                    if (op === undefined || op.status !== "admitting") {
                        return;
                    }

                    const sub = await tx.submissionByRequest(opts.target, op.requestId);

                    if (sub !== undefined) {
                        return;
                    }

                    op.status = "failed";
                    op.error = describe(error);
                    op.updatedAt = app.now();
                }, opts.ctx)
                .catch(() => undefined);
        }

        throw error;
    }
}

/** Attach the worker submission id, spawn the durable reporter task, and record the tool result. */
export async function finalizeSessionOp(
    app: NadiApp,
    reportTask: TeamReportTask,
    opts: {
        source: ConversationId;
        worker: ConversationId;
        opId?: string;
        token: string;
        userId: string;
        delivered: { submissionId: SubmissionId; requestId: string; replyTo: string };
        text: string;
        ctx: Context;
    },
): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(TeamWorkDoc, opts.source);
        const op = opts.opId ? doc.operations[opts.opId] : undefined;

        if (op !== undefined) {
            op.submission = opts.delivered.submissionId;

            if (op.status === "admitting") {
                op.status = "running";
            }

            if (op.reporter === undefined && isTeamOperationActive(op)) {
                op.reporter = await tx.createTask(
                    reportTask,
                    {
                        opId: opts.opId!,
                        source: opts.source,
                        worker: opts.worker,
                        requestId: opts.delivered.requestId,
                        userId: opts.userId,
                        replyTo: opts.delivered.replyTo,
                    },
                    { ...BACKGROUND_TASK, conversationId: opts.source },
                );
            }

            op.updatedAt = app.now();
        }

        const call = doc.calls[opts.token];

        if (call !== undefined) {
            call.result = opts.text;
        }
    }, opts.ctx);
}

/** Reconcile any interrupted `admitting` or reporter-less `session` operations on startup. */
export async function reconcileTeamOperations(
    app: NadiApp,
    reportTask: TeamReportTask,
): Promise<void> {
    const chats = Object.keys(app.sessionCatalogue()).map(
        (id) => Number(id) as unknown as ConversationId,
    );

    for (const source of chats) {
        const doc = await app.harness.snapshot(TeamWorkDoc, source, BG);

        if (!doc) {
            continue;
        }

        for (const op of Object.values(doc.operations)) {
            if (op.engine === "session" && isTeamOperationActive(op) && op.worker !== undefined) {
                await reconcileOneOp(app, reportTask, source, op);
            }
        }
    }
}
