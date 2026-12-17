/**
 * Persistent background subagents, after Pi Durable's example 23. One `subagent` tool spawns named subagents,
 * messages them, stops them, and lists them. Each subagent is its own conversation, so a user can open it, watch it
 * work, and talk to it. Their answers go back to the parent at its next pause: after a tool call, or, when it is idle,
 * a moment after. Answers that arrive meanwhile wait together, and go as one message, so many subagents cost the
 * parent one extra turn at most rather than one each, and its queue holds one message of theirs at a time.
 *
 * Everything survives a restart: anchors, reporters, and the courier that delivers reports are durable tasks, and
 * request IDs keep a restarted task from delivering a message or a report twice.
 *
 * Models are a person's to choose: a subagent runs on its session's model unless the owner allowed other models for
 * subagents (`subagentModels`), and then only on one of those. It thinks at any level asked, its session's when none is
 * (Pi Pocket 5a45afd: levels do not compare across models, and the owner's list already limits cost). A subagent its model
 * or provider failed is reported as such, and Pi is told to stop and tell the user, never to try another model.
 */
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    type Agent,
    AgentDoc,
    AssistantEntry,
    type ConversationDocToken,
    type ConversationId,
    configure,
    defineExtension,
    defineTask,
    defineTool,
    type Extension,
    InboxDoc,
    LiveDoc,
    type ModelRef,
    section,
    type SettledSubmissionRecord,
    type SubmissionId,
    type SubmissionRecord,
    type TaskId,
    type TaskRuntime,
    type ToolExecutionApi,
    type ToolRegistration,
    type Tx,
} from "@earendil-works/pi-durable";
import {
    HeldDoc,
    type HelperOrigin,
    heldRequest,
    type PendingReport,
    REPORT_PREFIX,
    RequestSpeedDoc,
    STOPPED,
    type SubagentRecord,
    SubagentsDoc,
} from "../storage/docs.ts";
import { GROUP_SOFT_CAP_NOTE } from "../nadi/bots/coordination/groups.ts";
import { CHAT_SEARCH_TOOL } from "../nadi/context/chat-search.ts";
import { admitWithColdResume } from "../nadi/context/cold-resume.ts";
import { describe } from "../runtime/errors.ts";
import { blankAsUndefined, preserveEmpty } from "../runtime/optional-args.ts";
import {
    hasExposedTool,
    type ExtensionWeb,
    type NadiHost,
    type QuickDispatchCommitInfo,
    type QuickSendArgs,
    type QuickStartArgs,
    type QuickWorkerEngine,
} from "../extension-runtime/host.ts";
import { levelFor, sameModel, THINKING_LEVELS } from "../models/providers/models.ts";
import { modelFailure } from "../models/providers/provider-errors.ts";
import {
    REQUEST_SPEEDS,
    type RequestSpeed,
    saveSpeed,
    supportsFast,
    workerSpeed,
} from "../models/providers/request-speed.ts";
import { peerInfluence, requestFor } from "../sessions/submissions/requests.ts";
import { isDeletedInTx } from "../sessions/lifecycle/session-cleanup.ts";
import { formatSubagentNameSentence } from "../models/providers/shared-prompt-cache.ts";
import { whyUnanswered } from "../sessions/runs/subagent-runs.ts";
import { formatDuration } from "../nadi/tools/resource-signals.ts";
import {
    resolveResourceKey,
    resolveWorkRole,
    WORK_ROLES,
    type WorkRole,
} from "../nadi/bots/coordination/work-guard.ts";

// Exclude Agent Teams by name even while it is off; enabling it later must not give nested agents delegation.
const AgentTeams = defineExtension({ name: "pocket-agent-teams" });

function textOf(message: AssistantMessage | undefined): string {
    return (message?.content ?? [])
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("");
}

/** Why a report says its subagent went idle: its run ended without taking the message, and none will. */
const IDLE = "went idle without taking the message; send it again";

/**
 * A subagent's conversation is owned by an anchor: a background task that finishes at once. Background tasks are a
 * boundary, so the parent's Esc and idle waits do not reach the subagent, while `abort({ background: true })` still does.
 */
const Anchor = defineTask<null, { phase: "done" }, null>({
    name: "pocket.subagent-anchor",
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
        done: (_anchor, runtime, context) =>
            runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
            ),
    },
    abort: (_anchor, runtime, context) =>
        runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

/** `requestedBy`: whom the parent worked for when it sent the message, whose work the subagent's then is. */
type ReporterInput = {
    name: string;
    conversationId: ConversationId;
    message: string;
    followUp: boolean;
    requestedBy?: string;
    /** True only when the parent turn that dispatched this work passed `isDirectOwnerModelTurn`. */
    ownerDirect?: true;
    origin?: HelperOrigin;
    /** The inputs of the parent's run that sent this: a worker's memory checks them (`worker-admission.ts`). */
    dispatch?: SubmissionId[];
    /** That run carried another bot's outside input (`bot_intercom`): a worker's memory refuses it. */
    dispatchExternal?: true;
};
/**
 * "follow": a Stop took the message out of the queue; it goes again as `request` (`key`: its old submission), followed
 * `since` then.
 */
type ReporterState =
    | { phase: "deliver" }
    | { phase: "report"; report?: string }
    | { phase: "follow"; request: string; key: string; since?: number };

/** How a message to a subagent ended: settled, or dropped by a person from the queue a Stop held it in. */
type Settled =
    | SettledSubmissionRecord
    | { status: "unanswered"; reason: "dropped"; detail?: undefined; type?: undefined };

/** What a reporter concludes from a message that a person took out of the queue for good. */
const DROPPED = { status: "unanswered", reason: "dropped" } as const;

/** How often a reporter looks at a held message sent again, until it is answered. */
const FOLLOW_MS = 3_000;

/** Whether a message a Stop took out of `conversationId`'s queue still waits, held, to go again. */
async function heldAgain(
    runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
    conversationId: ConversationId,
    key: string,
    context: Context,
): Promise<boolean> {
    const items = (await runtime.snapshot(HeldDoc, conversationId, context))?.items ?? [];

    return items.some((item) => item.key === key);
}

type ReporterHost = DeliverHost &
    Pick<NadiHost, "notice" | "admitDelegatedWake" | "helperRoute" | "limit" | "deferredTools">;

async function reportTarget(
    runtime: Pick<TaskRuntime<ReporterInput, ReporterState, null, object>, "conversation" | "now">,
    id: ConversationId,
    host: ReporterHost,
    ctx: Context,
) {
    const child = (await runtime.conversation(id, ctx))!;

    return {
        admit: (tx: Tx, draft: Parameters<typeof child.admit>[1]) => {
            if (trialParent(host, id)) {
                return child.admit(tx, draft);
            }

            return admitWithColdResume(tx, child, draft, {
                now: runtime.now(),
                idleMinutes: host.limit?.("coldResumeIdleMinutes") ?? 0,
                minTokens: host.limit?.("coldResumeMinTokens") ?? Infinity,
                deferred: host.deferredTools?.includes(CHAT_SEARCH_TOOL) ?? false,
                excluded: false,
            });
        },
        submit: (...args: Parameters<typeof child.submit>) => child.submit(...args),
    };
}

/**
 * Delivers one message to a subagent, waits for the answer, and reports it to the parent, through `Courier`. A message
 * a person's Stop held (Pi Pocket e3aa23d1) is followed until it goes again and answers, or is dropped; a stop by a
 * person or by the parent is said as such, not as a failure.
 */
function reporterFor(Courier: CourierTask, host: ReporterHost) {
    /** Report how a message ended, or follow it when a Stop held it to go again (`sent`: its submission and request). */
    const conclude = async (
        reporter: { input: ReporterInput },
        runtime: TaskRuntime<ReporterInput, ReporterState, null, object>,
        context: Context,
        settled: Settled,
        withdrawn: boolean,
        sent: { id: SubmissionId; request: string } | undefined,
        since: number,
    ): Promise<void> => {
        const { name, conversationId } = reporter.input;
        // A failure of its model or provider (a sign-in, a model that is gone, a quota): named, with the model.
        const modelFailed =
            !withdrawn &&
            settled.status === "unanswered" &&
            modelFailure(settled.reason, settled.detail);
        const ran = modelFailed
            ? (await runtime.snapshot(AgentDoc, conversationId, context))?.model
            : undefined;
        const ranOn = ran === undefined ? "" : `${ran.provider}/${ran.modelId}: `;
        const stopped =
            !withdrawn && settled.status === "unanswered" && settled.reason === "aborted";
        // Only a message still in the queue can be held and sent again: one the run took (`entry`) ended with it.
        const queued = (settled as { entry?: unknown }).entry === undefined;
        const again =
            stopped && queued && sent !== undefined
                ? heldRequest(sent.request, Number(sent.id))
                : undefined;
        const held =
            again !== undefined &&
            (await heldAgain(runtime, conversationId, String(sent!.id), context));

        await runtime.commit(async (tx) => {
            const next = (report?: string) =>
                ({ status: "running", checkpoint: { phase: "report", report } }) as const;
            // Reads first: a commit reads the tables only before it writes one.
            const resent =
                again === undefined
                    ? undefined
                    : await tx.submissionByRequest(conversationId, again);

            if (again !== undefined && (held || resent !== undefined)) {
                // Held until a person acts, which can take long: the parent hears now that its answer comes later.
                if (held && resent === undefined) {
                    await putReports(tx, runtime.conversationId, Courier, [
                        {
                            name,
                            text: `${REPORT_PREFIX}${name} stopped: a person stopped it. Your message waits, held, until a person sends it or drops it; its answer then comes by itself]`,
                            ...originOf(reporter.input),
                        },
                    ]);
                }

                return {
                    status: "running",
                    checkpoint: {
                        phase: "follow",
                        request: again,
                        key: String(sent!.id),
                        since: Date.now(),
                    },
                } as const;
            }

            const agent = (await tx.doc(SubagentsDoc, runtime.conversationId)).agents[name];

            if (settled.status === "unanswered") {
                const why = withdrawn
                    ? IDLE
                    : settled.reason === "dropped"
                      ? STOPPED
                      : `${ranOn}${whyUnanswered(settled.reason, settled.detail)}`;
                // The stop that ended this message, not one before it was sent or followed.
                const by =
                    agent?.stoppedBy !== undefined && agent.stoppedBy.at > since
                        ? agent.stoppedBy.by
                        : undefined;

                if (agent !== undefined) {
                    agent.answeredAt = Date.now();
                    agent.failed = true;
                    agent.error = why;
                }

                if (settled.reason === "dropped") {
                    return next(
                        `${REPORT_PREFIX}${name} stopped: a person stopped it, and took your message out of its queue]`,
                    );
                }

                // A stop by someone known is no failure.
                if (stopped && by !== undefined) {
                    return next(
                        `${REPORT_PREFIX}${name} stopped: ${by === "parent" ? "you stopped it" : "a person stopped it"} before it answered]`,
                    );
                }

                // Pi may be waiting for its answer, and is told none comes. One its model failed tells Pi to stop and
                // tell its person, not to try again on another model.
                return next(
                    `${REPORT_PREFIX}${name} failed: ${why}]${modelFailed ? ` ${MODEL_FAILED}` : ""}`,
                );
            }

            if (settled.type !== "input") {
                return next();
            }

            if (agent === undefined || agent.reported.includes(settled.answer)) {
                return next();
            }

            agent.reported.push(settled.answer);
            agent.answeredAt = Date.now();
            agent.failed = false;
            delete agent.error;
            const answer = (await tx.entry(AssistantEntry, settled.answer))?.model?.[0] as
                AssistantMessage | undefined;
            const elapsed =
                agent.askedAt !== undefined && agent.answeredAt >= agent.askedAt
                    ? ` after ${formatDuration(agent.answeredAt - agent.askedAt)}`
                    : "";

            return next(
                `${REPORT_PREFIX}${name} answered${elapsed}, no reply needed] ${textOf(answer)}`,
            );
        }, context);

        // The people in the session see it at once, as well as in its report.
        if (modelFailed && !trialParent(host, runtime.conversationId)) {
            host.notice(
                "warning",
                `Subagent ${name} failed: ${ranOn}${whyUnanswered(settled.reason, settled.detail)}. Pi was told to stop and tell you, not to switch models.`,
                runtime.conversationId,
            );
        }
    };

    return defineTask<ReporterInput, ReporterState, null>({
        name: "pocket.subagent-reporter",
        version: 1,
        initial: () => ({ phase: "deliver" }),
        phases: {
            deliver: async (reporter, runtime, context) => {
                const { conversationId, message, followUp, requestedBy } = reporter.input;
                const subagent = await reportTarget(runtime, conversationId, host, context);
                const request = {
                    type: "input",
                    content: message,
                    whenBusy: followUp ? "followUp" : "steer",
                } as const;
                const requestId =
                    requestedBy === undefined
                        ? `subagent:${reporter.id}`
                        : requestFor(requestedBy, `subagent-${reporter.id}`);
                const sentAt = Date.now();
                let admittedId: SubmissionId | undefined;

                await runtime.commit(async (tx) => {
                    const { name, origin } = reporter.input;

                    if (
                        origin !== undefined &&
                        (await host.helperRoute?.(tx, runtime.conversationId, origin)) === "stopped"
                    ) {
                        const state = await tx.doc(SubagentsDoc, runtime.conversationId);

                        if (state.agents[name] !== undefined) {
                            Object.assign(state.agents[name], {
                                answeredAt: Date.now(),
                                failed: true,
                                error: STOPPED,
                            });
                        }

                        delete state.work?.[reporter.id];

                        return;
                    }

                    if (await cannotDeliver(tx, host, runtime.conversationId, conversationId)) {
                        return;
                    }

                    admittedId = await subagent.admit(tx, { ...request, requestId });
                    const work = (await tx.doc(SubagentsDoc, runtime.conversationId)).work;

                    if (work?.[reporter.id] !== undefined) {
                        work[reporter.id]!.submission = admittedId;
                    }
                }, context);

                if (admittedId === undefined) {
                    await runtime.commit(
                        () => ({ status: "terminal", outcome: { status: "aborted" } }),
                        context,
                    );

                    return;
                }

                // Re-attach idempotently by requestId to obtain the Submission handle for wait/abort.
                const submission = await subagent.submit({ ...request, requestId }, context);
                // Pi Durable leaves a failed run's inbox alone, so a queued follow-up waits for a boundary that never
                // comes: once the subagent is idle with it still queued, withdraw it, which ends the wait below.
                const watch = await runtime.watchDoc(LiveDoc, conversationId, context);
                let withdrawn = false;
                // The withdrawal under way, if any. It settles the wait below before it can say it withdrew.
                let withdrawing: Promise<unknown> = Promise.resolve();
                let settled: Awaited<ReturnType<typeof submission.wait>>;

                try {
                    if (watch !== undefined) {
                        // Once withdrawn it stays so: a later call finds the submission settled, which changes nothing.
                        const strand = async (live: NonNullable<typeof watch>["value"]) => {
                            if (live !== null && live.run === undefined) {
                                const abort = submission.abort(context);

                                withdrawing = abort;

                                if ((await abort) === "aborted") {
                                    withdrawn = true;
                                }
                            }
                        };

                        // A listener is never called inline, so the value it started on is this one's to check.
                        await strand(watch.value);
                        watch.start(async (call) => {
                            if (call.kind === "value") {
                                await strand(call.value);
                            }
                        });
                    }

                    settled = await submission.wait(context);
                } finally {
                    // On every way out, so no watch outlives the phase.
                    await watch?.stop();
                    // Stopping leaves a call under way running. Its reaction to the withdrawal was added first, so it
                    // sets `withdrawn` before this goes on. A failed withdrawal surfaces where it was made.
                    await withdrawing.catch(() => {});
                }

                await conclude(
                    reporter,
                    runtime,
                    context,
                    settled,
                    withdrawn,
                    { id: submission.id, request: requestId },
                    sentAt,
                );
            },
            // A message a person's Stop took from the subagent's queue, to go again later under the next request id
            // (`commands.ts`): followed to its answer, which is reported as any other. Dropped, it is reported so.
            follow: async (reporter, runtime, context) => {
                const checkpoint = reporter.state.checkpoint as Extract<
                    ReporterState,
                    { phase: "follow" }
                >;
                const child = reporter.input.conversationId;
                const signals = [runtime.signal, context.abortSignal].filter(
                    (signal): signal is AbortSignal => signal !== undefined,
                );

                const signal = AbortSignal.any(signals);
                // When the follow began, and once the message goes again, when it went: a stop before then is not the
                // one that ends it. A checkpoint from before it was kept follows from now.
                let since = checkpoint.since ?? Date.now();
                let resent = false;

                for (;;) {
                    // Watched before the look, so a send or a drop in between still wakes the wait below.
                    const watch = await runtime.watchDoc(HeldDoc, child, context);
                    const changed = new Promise<void>((resolve) =>
                        watch?.start(async (call) => {
                            if (call.kind === "value") {
                                resolve();
                            }
                        }),
                    );

                    try {
                        let found: SubmissionRecord | undefined;

                        await runtime.commit(async (tx) => {
                            found = await tx.submissionByRequest(child, checkpoint.request);

                            return undefined;
                        }, context);

                        const record = found as SubmissionRecord | undefined;

                        if (record?.status === "done" || record?.status === "unanswered") {
                            return await conclude(
                                reporter,
                                runtime,
                                context,
                                record as never,
                                false,
                                { id: record.id, request: checkpoint.request },
                                since,
                            );
                        }

                        if (record !== undefined) {
                            if (!resent) {
                                resent = true;
                                since = Date.now();
                            }

                            // Sent again and under way: answered soon, so looked at again shortly.
                            await pause(FOLLOW_MS, signal);
                        } else if (await heldAgain(runtime, child, checkpoint.key, context)) {
                            // Still held, perhaps for days: nothing to do until the held messages change.
                            await (watch === undefined
                                ? pause(FOLLOW_MS, signal)
                                : whenChanged(changed, signal));
                        } else {
                            // Gone: a person dropped what was held.
                            return await conclude(
                                reporter,
                                runtime,
                                context,
                                DROPPED,
                                false,
                                undefined,
                                since,
                            );
                        }
                    } finally {
                        await watch?.stop();
                    }
                }
            },
            // The report waits with the others for the courier, which this starts when none is at work. A batch still in the
            // parent's queue takes it too: it is taken back out, and goes again with this one, so the queue holds one
            // message of reports, with all of them.
            report: (reporter, runtime, context) =>
                runtime.commit(async (tx) => {
                    const report = reporter.state.checkpoint.report;

                    // Before 0.12 a reporter sent its report itself, under this request: one stopped by a restart (an
                    // upgrade) after sending it, and before it ended, has nothing left to send.
                    const sentBefore =
                        report !== undefined &&
                        (await tx.submissionByRequest(
                            runtime.conversationId,
                            `subagent-report:${reporter.id}`,
                        )) !== undefined;

                    if (report !== undefined && !sentBefore) {
                        await putReports(tx, runtime.conversationId, Courier, [
                            {
                                name: reporter.input.name,
                                text: report,
                                ...reportProvenance(reporter.input),
                            },
                        ]);
                    }

                    delete (await tx.doc(SubagentsDoc, runtime.conversationId)).work?.[reporter.id];

                    return { status: "terminal", outcome: { status: "completed", result: null } };
                }, context),
        },
        abort: (reporter, runtime, context) =>
            runtime.commit(async (tx) => {
                delete (await tx.doc(SubagentsDoc, runtime.conversationId)).work?.[reporter.id];

                return { status: "terminal", outcome: { status: "aborted" } };
            }, context),
    });
}

function reportProvenance(input: ReporterInput) {
    return {
        ...originOf(input),
        ...(input.origin?.cleanDelegationWake ? { cleanDelegationWake: true as const } : {}),
        ...(input.ownerDirect && input.requestedBy
            ? { ownerDirect: true as const, ownerId: input.requestedBy }
            : {}),
    };
}

const originOf = ({ origin }: { origin?: HelperOrigin }) =>
    origin === undefined ? {} : { origin };

/** Tasks of a conversation that run beside its work: its Esc and idle waits do not reach them. */
const BACKGROUND = { ownership: { kind: "conversation" }, background: true } as const;

/** What a report of a subagent its model failed tells Pi, after why. */
export const MODEL_FAILED =
    "Its model or provider failed. Do not start it again on another model, and do not work around it: stop, and tell the user what failed and why. Only the user chooses models, and signs in again.";

/** The submission of the batch `request`, while it waits in `conversationId`'s queue; undefined once it has left. */
async function queuedBatch(
    tx: Tx,
    conversationId: ConversationId,
    request: string | undefined,
): Promise<SubmissionId | undefined> {
    if (request === undefined) {
        return undefined;
    }

    const record = await tx.submissionByRequest(conversationId, request);

    return record?.status === "queued" ? record.id : undefined;
}

/** Take a waiting batch back out of the queue, as withdrawing it does, to send its reports again with more. */
async function unqueue(tx: Tx, conversationId: ConversationId, id: SubmissionId): Promise<void> {
    const items = (await tx.doc(InboxDoc, conversationId)).items;
    const index = items.findIndex((item) => item.id === id);

    if (index !== -1) {
        items.splice(index, 1);
    }

    tx.settleSubmission(id, { status: "unanswered", reason: "merged" });
}

/**
 * Add reports for the parent: they wait with the others for the courier, which this starts when none is at work. A
 * batch still in the parent's queue takes them too: it is taken back out, and goes again with these, so the queue holds
 * one message of reports, with all of them. Reads come first in it: call it before the commit writes a table.
 */
async function putReports(
    tx: Tx,
    id: ConversationId,
    Courier: CourierTask,
    reports: readonly PendingReport[],
): Promise<void> {
    const state = await tx.doc(SubagentsDoc, id);
    const queued = await queuedBatch(tx, id, state.sending?.request);
    const idle = !(await working(tx, state.courier));
    const taken = queued === undefined ? [] : (state.sending?.reports ?? []);

    if (queued !== undefined) {
        await unqueue(tx, id, queued);
        delete state.wakes?.[state.sending!.request];
        delete state.sending;
    }

    // Assigned whole: a document keeps its own copy of what is assigned to it.
    state.outbox = [...taken, ...(state.outbox ?? []), ...reports];

    if (idle) {
        state.courier = await tx.createTask(Courier, null, BACKGROUND);
    }
}

/** Whether a task is there and can still take reports. */
async function working(tx: Tx, task: number | undefined): Promise<boolean> {
    if (task === undefined) {
        return false;
    }

    const status = (await tx.task(task as never))?.state.status;

    // One completing has taken its last reports already.
    return status === "pending" || status === "running" || status === "waiting";
}

/** Wait while `waits` holds for a conversation's queue, or for its live state. */
async function whileDoc<T extends { [key: string]: JsonValue }>(
    runtime: TaskRuntime<null, CourierState, null, object>,
    token: ConversationDocToken<T>,
    conversationId: ConversationId,
    waits: (value: Readonly<T> | null) => boolean,
    context: Context,
): Promise<void> {
    const watch = await runtime.watchDoc(token, conversationId, context);

    if (watch === undefined || !waits(watch.value)) {
        await watch?.stop();

        return;
    }

    try {
        await new Promise<void>((resolve, reject) => {
            watch.start(async (call) => {
                if (call.kind === "value" && !waits(call.value)) {
                    resolve();
                }
            });
            // The watch ends with the invocation (a restart, say): the phase runs again then.
            void watch.closed.then(() => reject(new Error("The watch ended")), reject);
        });
    } finally {
        await watch.stop();
    }
}

/**
 * `batch` and `text`: where an earlier build kept the batch, for a courier it left in "send". "hold": a spend limit
 * holds the reports back.
 */
type CourierState =
    | { phase: "gather" }
    | { phase: "next" }
    | { phase: "hold" }
    | { phase: "send"; batch?: number; text?: string };

/** What the courier asks Nadi about spend limits. */
type Limits = ReporterHost & Pick<NadiHost, "heldBack" | "onLimitsChanged">;

type CourierTask = ReturnType<typeof courierFor>;

/**
 * How long reports a limit holds back wait before the courier looks again, at most: a changed limit wakes it at once,
 * and this catches the rest (someone else, with spend left, now pays there).
 */
const HOLD_MS = 30_000;

/** How long a courier that met something unexpected waits before it tries again. */
const RETRY_MS = 5_000;

/**
 * What became of the batch a courier took (`state.sending`), from its submission, settled in `state`: kept while it is
 * still to send or waits in the parent's queue; gone once Pi has it. Taken out of the queue before Pi had it, it is
 * gone if a person did that (the queue's ×, or Stop, which mark it `discarded`), and otherwise (a spend limit's stop, a
 * new context) its reports wait again, first.
 */
function settleBatch(
    state: { outbox?: PendingReport[]; sending?: { reports: PendingReport[]; discarded?: true } },
    record: SubmissionRecord | undefined,
): void {
    const sending = state.sending;

    if (sending === undefined || record === undefined || record.status === "queued") {
        return;
    }

    if (
        record.status === "unanswered" &&
        record.entry === undefined &&
        sending.discarded !== true
    ) {
        state.outbox = [...sending.reports, ...(state.outbox ?? [])];
    }

    delete state.sending;
}

/** Reports that may not reach their chat: the work was stopped, or (`held`) other bots read its Group now. */
function dropBatch(
    state: {
        agents: Record<string, SubagentRecord>;
        sending?: { request: string; reports: PendingReport[] };
        wakes?: Record<string, unknown>;
    },
    held: boolean,
): void {
    for (const { name } of state.sending?.reports ?? []) {
        if (held && state.agents[name] !== undefined) {
            state.agents[name].held = true;
        }
    }

    delete state.wakes?.[state.sending?.request ?? ""];
    delete state.sending;
}

type CourierDoc = typeof SubagentsDoc extends ConversationDocToken<infer T> ? T : never;

type ReportRoute = "send" | "send-final" | "wait" | "held" | "stopped";

async function clearSettledWakes(tx: Tx, parentId: ConversationId, state: CourierDoc) {
    for (const [request, { origin }] of Object.entries(state.wakes ?? {})) {
        const status =
            origin.delegation === undefined
                ? undefined
                : (await tx.submissionByRequest(parentId, request))?.status;

        if (status === "done" || status === "unanswered") {
            delete state.wakes![request];
        }
    }
}

function takeReportBatch(state: CourierDoc, courier: { id: string | number }) {
    const waiting = state.outbox ?? [];
    const origin = waiting[0]?.origin;
    const together = (report: PendingReport) => isDeepStrictEqual(report.origin, origin);
    const reports = waiting.filter(together);
    const batch = (state.batches ?? 0) + 1;

    state.batches = batch;
    state.outbox = waiting.filter((report) => !together(report));
    const allOwnerDirect =
        reports.length > 0 &&
        reports.every((report) => report.ownerDirect === true && report.ownerId !== undefined) &&
        new Set(reports.map((report) => report.ownerId)).size === 1;
    const request = allOwnerDirect
        ? requestFor(reports[0]!.ownerId!, `owner-subagent-reports:${courier.id}:${batch}`)
        : `subagent-reports:${courier.id}:${batch}`;

    state.sending = {
        request,
        reports,
    };

    if (origin !== undefined) {
        state.wakes ??= {};
        state.wakes[request] = {
            names: reports.map(({ name }) => name),
            origin,
        };
    }
}

function currentBatch(state: CourierDoc, request: string) {
    return state.sending?.request === request && !state.sending.discarded;
}

type ReportDelivery = {
    parentId: ConversationId;
    limits: Limits;
    sending: NonNullable<CourierDoc["sending"]>;
    admit: Awaited<ReturnType<typeof reportTarget>>["admit"];
};

async function dropStoppedBatch(
    tx: Tx,
    state: CourierDoc,
    { parentId, limits, sending }: Pick<ReportDelivery, "parentId" | "limits" | "sending">,
    existing: SubmissionRecord | undefined,
    body: string,
) {
    const delegation = sending.reports[0]?.origin?.delegation;

    if (delegation && existing === undefined && body) {
        await limits.admitDelegatedWake?.(
            tx,
            parentId,
            delegation,
            sending.request,
            undefined,
            body,
        );
    }

    dropBatch(state, false);
}

async function deliverReportBatch(
    tx: Tx,
    state: CourierDoc,
    { parentId, limits, sending, admit }: ReportDelivery,
    route: "send" | "send-final",
    body: string,
): Promise<{ admittedId: SubmissionId | undefined; route: ReportRoute }> {
    const send = () =>
        admit(tx, {
            type: "input",
            content: route === "send-final" ? `${body}${GROUP_SOFT_CAP_NOTE}` : body,
            whenBusy: "steer",
            requestId: sending.request,
        });
    const delegation = sending.reports[0]?.origin?.delegation;

    if (!delegation || !limits.admitDelegatedWake) {
        return { admittedId: await send(), route };
    }

    const admittedId = await limits.admitDelegatedWake(
        tx,
        parentId,
        delegation,
        sending.request,
        send,
        body,
    );

    if (admittedId === undefined) {
        dropBatch(state, false);

        return { admittedId: undefined, route: "stopped" };
    }

    return { admittedId, route };
}

async function admitReportInTx(
    tx: Tx,
    delivery: ReportDelivery,
): Promise<{ admittedId: SubmissionId | undefined; route: ReportRoute }> {
    const { parentId, limits, sending } = delivery;

    if (await isDeletedInTx(tx, parentId)) {
        return { admittedId: undefined, route: "send" };
    }

    const state = await tx.doc(SubagentsDoc, parentId);
    const existing = await tx.submissionByRequest(parentId, sending.request);

    if (!currentBatch(state, sending.request)) {
        if (existing === undefined && state.sending?.request === sending.request) {
            dropBatch(state, false);
        }

        return { admittedId: undefined, route: "stopped" };
    }

    const origin = sending.reports[0]?.origin;
    const route: ReportRoute =
        origin !== undefined && existing === undefined
            ? ((await limits.helperRoute?.(tx, parentId, origin)) ?? "send")
            : "send";
    const body = sending.reports.map((report) => report.text).join("\n\n");

    if (route === "held") {
        dropBatch(state, true);

        return { admittedId: undefined, route };
    }

    if (route === "stopped") {
        await dropStoppedBatch(tx, state, delivery, existing, body);

        return { admittedId: undefined, route };
    }

    if (route !== "send" && route !== "send-final") {
        return { admittedId: undefined, route };
    }

    return deliverReportBatch(tx, state, delivery, route, body);
}

async function admitReportBatch(
    runtime: TaskRuntime<null, CourierState, null, object>,
    context: Context,
    limits: Limits,
    sending: NonNullable<CourierDoc["sending"]>,
): Promise<{ admittedId: SubmissionId | undefined; route: ReportRoute }> {
    const parentId = runtime.conversationId;
    const { admit } = await reportTarget(runtime, parentId, limits, context);
    // Under its own id: a batch sent before is not sent again, and its submission is what it was.
    let result: { admittedId: SubmissionId | undefined; route: ReportRoute } = {
        admittedId: undefined,
        route: "send",
    };

    await runtime.commit(async (tx) => {
        result = await admitReportInTx(tx, { parentId, limits, sending, admit });
    }, context);

    return result;
}

async function finishReportBatch(
    runtime: TaskRuntime<null, CourierState, null, object>,
    context: Context,
    sending: CourierDoc["sending"],
) {
    const parentId = runtime.conversationId;

    await runtime.commit(async (tx) => {
        const state = await tx.doc(SubagentsDoc, parentId);
        // Reads first: a commit reads the tables only before it writes one.
        const record =
            sending === undefined
                ? undefined
                : await tx.submissionByRequest(parentId, sending.request);

        if (state.sending !== undefined && state.sending.request === sending?.request) {
            settleBatch(state, record);
        }

        delete state.delivering;

        return { status: "running", checkpoint: { phase: "next" } };
    }, context);
}

/** How long a courier waits, for a parent that is idle, for more reports to go with the first. */
const GATHER_MS = 2_000;

/** Wait for `changed`, or until `signal` ends the wait; the abort listener goes either way. */
async function whenChanged(changed: Promise<void>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();

    let stop = () => {};

    try {
        await Promise.race([
            changed,
            new Promise<never>((_, reject) => {
                stop = () => reject(signal.reason);
                signal.addEventListener("abort", stop, { once: true });
            }),
        ]);
    } finally {
        signal.removeEventListener("abort", stop);
    }
}

/** Wait `ms`, or until `signal` ends the wait, as Pi Durable's own waits do. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();

    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };

        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, ms);

        signal.addEventListener("abort", stop, { once: true });
    });
}

/**
 * Takes all the reports waiting and sends them to the parent as one message, to steer it at its next pause, or to wake
 * it when it is idle, after a moment for others. It sends the next ones only once that message has left the parent's
 * queue, so the queue holds one at a time; reports that arrive meanwhile join it there, or go in the next. It ends
 * when none are waiting. The batch it took stays in `sending` until it has left the queue, so a courier that stops
 * early loses none: the next sends it, once. While the parent's session, or whoever pays there, is past a spend limit,
 * the reports wait (saying why, in `held`) rather than start a turn nobody may pay for, and go once the limit is raised.
 */
function courierFor(limits: Limits) {
    // A server older than this module has neither: extension modules reload into the running server, while the
    // server's own part waits for a restart. Then nothing is held back, as before limits held reports.
    const { heldBack, onLimitsChanged } = limits as Partial<Limits>;
    const heldFor = (id: ConversationId) =>
        typeof heldBack === "function" ? heldBack(id) : undefined;

    const whenLimitsChange = (listener: () => void) =>
        typeof onLimitsChanged === "function" ? onLimitsChanged(listener) : () => {};

    // Couriers that said so already: a courier that keeps meeting a problem says it once.
    const told = new Set<string>();

    /**
     * Run a phase; if it meets something unexpected, say so once, wait, and start over from "gather" rather than end with the
     * reports left waiting (the next courier starts only with the next report). A fixed module reloads into the running
     * server, and the courier carries on with it.
     */
    const orRetry = async (
        courier: { id: string | number },
        runtime: TaskRuntime<null, CourierState, null, object>,
        context: Context,
        phase: () => Promise<void>,
    ) => {
        const signals = [runtime.signal, context.abortSignal].filter(
            (signal): signal is AbortSignal => signal !== undefined,
        );

        try {
            await phase();
        } catch (error) {
            if (signals.some((signal) => signal.aborted)) {
                throw error;
            }

            if (!told.has(String(courier.id)) && !trialParent(limits, runtime.conversationId)) {
                told.add(String(courier.id));
                limits.notice?.("warning", `Subagents' reports wait: ${describe(error)}`);
            }

            await pause(RETRY_MS, AbortSignal.any(signals));
            // From "gather", not the phase that failed: committing the same step again is no progress, which faults.
            await runtime.commit(
                () => ({ status: "running", checkpoint: { phase: "gather" } }),
                context,
            );
        }
    };

    return defineTask<null, CourierState, null>({
        name: "pocket.subagent-courier",
        version: 1,
        initial: () => ({ phase: "gather" }),
        phases: {
            // A parent that is idle would start a turn for the first report alone: subagents started together often finish
            // a moment apart, so it waits that moment for theirs. A busy parent takes the batch at its next pause, and
            // reports that come meanwhile join it in its queue.
            gather: async (_courier, runtime, context) => {
                const live = await runtime.snapshot(LiveDoc, runtime.conversationId, context);

                if (live?.run === undefined) {
                    // Ended by the invocation's signal, or the phase's own, as Pi Durable's waits are.
                    const signals = [runtime.signal, context.abortSignal].filter(
                        (signal): signal is AbortSignal => signal !== undefined,
                    );

                    await pause(GATHER_MS, AbortSignal.any(signals));
                }

                await runtime.commit(
                    () => ({ status: "running", checkpoint: { phase: "next" } }),
                    context,
                );
            },
            next: (courier, runtime, context) =>
                orRetry(courier, runtime, context, async () => {
                    await runtime.commit(async (tx) => {
                        const state = await tx.doc(SubagentsDoc, runtime.conversationId);
                        // Reads first: a commit reads the tables only before it writes one.
                        const record =
                            state.sending === undefined
                                ? undefined
                                : await tx.submissionByRequest(
                                      runtime.conversationId,
                                      state.sending.request,
                                  );

                        await clearSettledWakes(tx, runtime.conversationId, state);

                        delete state.delivering;

                        // A batch an earlier courier sent that still waits in Pi's queue: see it leave first. It is
                        // Pi's already, whatever the limits say now.
                        if (record?.status === "queued") {
                            return { status: "running", checkpoint: { phase: "send" } };
                        }

                        settleBatch(state, record);

                        if (state.sending === undefined && (state.outbox ?? []).length === 0) {
                            delete state.courier;
                            delete state.held;

                            return {
                                status: "terminal",
                                outcome: { status: "completed", result: null },
                            };
                        }

                        // Past a spend limit, the parent may start no turn for them: they wait, and say why.
                        const held = heldFor(runtime.conversationId);

                        if (held !== undefined) {
                            if (state.held !== held) {
                                state.held = held;
                            }

                            return { status: "running", checkpoint: { phase: "hold" } };
                        }

                        delete state.held;

                        // A batch taken and not sent yet goes first, under its own id.
                        if (state.sending === undefined) {
                            takeReportBatch(state, courier);
                        }

                        return { status: "running", checkpoint: { phase: "send" } };
                    }, context);
                }),
            // Until a limit changes (the owner raised it) or a while passes, then look again.
            hold: async (_courier, runtime, context) => {
                const signals = [runtime.signal, context.abortSignal].filter(
                    (signal): signal is AbortSignal => signal !== undefined,
                );
                const changed = new AbortController();
                const stop = whenLimitsChange(() => changed.abort());

                try {
                    await pause(HOLD_MS, AbortSignal.any([...signals, changed.signal]));
                } catch (error) {
                    // A changed limit ends the wait early; anything else (the task stopping) is the task's to handle.
                    if (!changed.signal.aborted) {
                        throw error;
                    }
                } finally {
                    stop();
                }

                await runtime.commit(
                    () => ({ status: "running", checkpoint: { phase: "next" } }),
                    context,
                );
            },
            send: (courier, runtime, context) =>
                orRetry(courier, runtime, context, async () => {
                    const checkpoint = courier.state.checkpoint as Extract<
                        CourierState,
                        { phase: "send" }
                    >;
                    const parentId = runtime.conversationId;
                    const sending =
                        checkpoint.text === undefined
                            ? (await runtime.snapshot(SubagentsDoc, parentId, context))?.sending
                            : {
                                  request: `subagent-reports:${courier.id}:${checkpoint.batch}`,
                                  reports: [{ name: "", text: checkpoint.text }],
                              };

                    if (sending !== undefined) {
                        const { admittedId, route } = await admitReportBatch(
                            runtime,
                            context,
                            limits,
                            sending,
                        );

                        if (route !== "send" && route !== "send-final") {
                            if (route === "wait") {
                                await whileDoc(
                                    runtime,
                                    LiveDoc,
                                    parentId,
                                    (live) => live?.run !== undefined,
                                    context,
                                );
                            }

                            await runtime.commit(
                                () => ({ status: "running", checkpoint: { phase: "next" } }),
                                context,
                            );

                            return;
                        }

                        if (admittedId === undefined) {
                            await runtime.commit(
                                () => ({ status: "terminal", outcome: { status: "aborted" } }),
                                context,
                            );

                            return;
                        }

                        await whileDoc(
                            runtime,
                            InboxDoc,
                            parentId,
                            (inbox) => (inbox?.items ?? []).some(({ id }) => id === admittedId),
                            context,
                        );
                    }

                    await finishReportBatch(runtime, context, sending);
                }),
        },
        // Stopped with its conversation: what waits, and the batch it took, stay for the next courier.
        abort: (_courier, runtime, context) =>
            runtime.commit(async (tx) => {
                delete (await tx.doc(SubagentsDoc, runtime.conversationId)).courier;

                return { status: "terminal", outcome: { status: "aborted" } };
            }, context),
    });
}

const GUIDE = `You can delegate to background subagents with the subagent tool. A subagent is a disposable local helper, in your environment and folder, with its own transcript: it works while you keep talking to the user; its answer comes back to you at your next pause (after a tool call, or when you are done) as a message starting with "${REPORT_PREFIX}<name> answered". Answers that arrive together come in one message. Use them for independent, self-contained work (research, long builds, test runs, a second opinion). Give each message everything the subagent needs: it does not see this conversation. Do not poll: wait for the report. The user can open a subagent and talk to it directly.
A subagent runs on your model. Name a thinking level when the work needs one: a cheap model can think hard, and a strong one can think little. Models are the user's to choose: never pick one on your own. If a subagent fails because of its model or provider (a sign-in, a missing model, a quota), stop and tell the user what failed; never start it again on another model.`;

/** What the tool says when Pi names a model, and none but its own may be used. */
const NO_CHOICE =
    "Subagents run on this session's model: you cannot choose another. Leave model out. If the work needs a different model, stop and ask the user: only they choose models.";

/** Models allowed for subagents (frozen lease list for eval trials, else owner config); none before support. */
function allowedModels(host: NadiHost, id?: ConversationId): readonly string[] {
    if (id !== undefined && host.cwdOf?.(id).startsWith("eval://") && !host.hasConversationEnv) {
        return [];
    }

    return typeof host.subagentModels === "function" ? host.subagentModels(id) : [];
}

/** `provider/modelId` as a model reference. */
function refOf(spec: string): ModelRef | undefined {
    const slash = spec.indexOf("/");

    return slash > 0
        ? { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) }
        : undefined;
}

const keyOf = (ref: ModelRef) => `${ref.provider}/${ref.modelId}`;

const same = (a: ModelRef | undefined, b: ModelRef | undefined) =>
    a !== undefined && b !== undefined && keyOf(a) === keyOf(b);

/** Why Pi may not use a model now (its sign-in, say), or undefined; nothing to say on a server older than the check. */
async function problemOf(host: NadiHost, ref: ModelRef, fresh: boolean) {
    return typeof host.modelProblem === "function" ? host.modelProblem(ref, fresh) : undefined;
}

/**
 * The guide, self-delegation note (for bots), and allowed models, each unavailable model saying why. Beside `team`,
 * whose guide covers quick workers, only the self note and models remain.
 */
async function guide(
    host: NadiHost,
    conversationId?: ConversationId,
    team = false,
): Promise<string | undefined> {
    const self = conversationId === undefined ? undefined : host.selfSubagent?.(conversationId);
    const selfNote =
        self === undefined
            ? ""
            : `\nYou can also self-delegate in your current folder and tool ceiling with agent: "self" (or "${self.name}").`;
    const allowed = allowedModels(host, conversationId);
    const base = team ? "" : GUIDE;

    if (allowed.length === 0) {
        return `${base}${selfNote}`.trim() || undefined;
    }

    const listed = await Promise.all(
        allowed.map(async (spec) => {
            const ref = refOf(spec);
            const problem = ref === undefined ? undefined : await problemOf(host, ref, false);

            return problem === undefined ? spec : `${spec} (not now: ${problem})`;
        }),
    );

    return `${base}${selfNote}\nThe user also allows subagents on these models, passed as model: ${listed.join(", ")}. Leave model out unless the work needs one of them; no others.`.trim();
}

/**
 * The model a subagent asked for may run on: undefined for this session's own (asked for, or left out), else one the
 * owner allows whose sign-in works now. Anything else is refused with a message that tells Pi to go to the user, never
 * to pick another model.
 */
async function chosenModel(
    host: NadiHost,
    asked: unknown,
    own: ModelRef | undefined,
    conversationId?: ConversationId,
): Promise<ModelRef | undefined> {
    if (asked === undefined || (typeof asked === "string" && asked.trim() === "")) {
        return undefined;
    }

    if (typeof asked !== "string") {
        throw new Error(NO_CHOICE);
    }

    if (sameModel(asked, own)) {
        return undefined;
    }

    const allowed = allowedModels(host, conversationId);

    if (allowed.length === 0) {
        throw new Error(NO_CHOICE);
    }

    let ref: ModelRef;
    const named = refOf(asked.trim());

    // Its sign-in asked afresh first, so a mark that is out of date neither refuses it nor lets it through.
    if (named !== undefined && allowed.includes(keyOf(named))) {
        await problemOf(host, named, true);
    }

    try {
        ref = host.resolveModel(asked);
    } catch (error) {
        throw new Error(
            `${describe(error)} Do not pick another model: leave model out to use this session's model, or stop and tell the user.`,
        );
    }

    if (!allowed.includes(keyOf(ref))) {
        throw new Error(
            `${keyOf(ref)} is not one of the models the user allows for subagents (${allowed.join(", ")}). Do not pick another model on your own: leave model out to use this session's model, or stop and ask the user.`,
        );
    }

    const problem = await problemOf(host, ref, named === undefined);

    if (problem !== undefined) {
        throw new Error(
            `${keyOf(ref)} cannot be used now: ${problem}. Stop and tell the user; do not use another model instead.`,
        );
    }

    return ref;
}

function spawnTools(
    parent: Awaited<ReturnType<import("@earendil-works/pi-durable").ToolExecutionApi["agent"]>>,
    names: string[] | undefined,
    allowed: (name: string) => boolean,
) {
    if (names === undefined) {
        return undefined;
    }

    const available = new Map<string, (typeof parent.tools)[number]>();

    for (const tool of [...parent.tools, ...parent.callable, ...parent.deferred]) {
        const { name } = tool;

        if (!available.has(name) && !name.startsWith("mcp__") && allowed(name)) {
            available.set(name, tool);
        }
    }

    return names.map((name) => {
        if (name.startsWith("mcp__")) {
            throw new Error(
                "MCP tools are only available in the bot's own sessions, not to subagents.",
            );
        }

        const tool = available.get(name);

        if (tool === undefined) {
            throw new Error(`Unknown tool ${name}. Available: ${[...available.keys()].join(", ")}`);
        }

        return tool;
    });
}

const SUBAGENTS_EXTENSION = "pocket-subagents";

const WORKER_MEMORY = ["read", "none", "write"] as const;

type WorkerMemoryChoice = (typeof WORKER_MEMORY)[number];

const MEMORY_ARG = opt(
    StringEnum(WORKER_MEMORY, {
        description:
            'spawn with agent only: its memory. "read" (default) reads, "none" has none, "write" may also save (only with agent "self").',
    }),
);

type ChildPlan = {
    name: string;
    profile?: ReturnType<NadiHost["agentFiles"]>[number];
    self?: { name: string; instructions?: string };
    includeAgentsMd?: boolean;
    memory?: WorkerMemoryChoice;
    requestedTools?: string[];
    model?: ModelRef;
    thinking?: ModelThinkingLevel;
    speed?: RequestSpeed;
    tools: ReturnType<typeof spawnTools>;
};

type DeliverHost = Pick<NadiHost, "onHost" | "cwdOf" | "hasConversationEnv">;
const hasLease = (host: DeliverHost, id: ConversationId) => host.hasConversationEnv?.(id) === true;
const isEvalCwd = (host: Pick<DeliverHost, "cwdOf">, id: ConversationId, cwd?: string) =>
    (cwd ?? host.cwdOf?.(id))?.startsWith("eval://") === true;

function trialParent(host: Pick<DeliverHost, "cwdOf" | "hasConversationEnv">, id: ConversationId) {
    return host.hasConversationEnv?.(id) || isEvalCwd(host, id);
}

const isEvalInTx = async (tx: Tx, host: DeliverHost, id: ConversationId) =>
    isEvalCwd(host, id, (await tx.doc(AgentDoc, id)).cwd) || hasLease(host, id);
const cannotDeliver = async (tx: Tx, host: DeliverHost, a: ConversationId, b: ConversationId) =>
    (await isDeletedInTx(tx, b)) ||
    (await isDeletedInTx(tx, a)) ||
    (typeof host.onHost === "function" && host.onHost(a) !== host.onHost(b)) ||
    (((await isEvalInTx(tx, host, a)) || (await isEvalInTx(tx, host, b))) &&
        (!hasLease(host, a) || !hasLease(host, b)));

async function inheritEvalEnv(tx: Tx, host: NadiHost, src: ConversationId, dst: ConversationId) {
    if ((await isEvalInTx(tx, host, src)) && host.inheritConversationEnv?.(src, dst) !== true) {
        throw new Error("Cannot inherit trial environment for subagent.");
    }
}

// Runs in renderSections before planSystemEntries, so live subagentModels toggles add no pi.system entry in trials.
function renderSubagentSection(
    host: NadiHost,
    agent: Pick<Agent, "cwd" | "tools" | "callable">,
    id: ConversationId,
) {
    if (!hasExposedTool(agent, "subagent")) {
        return undefined;
    }

    if (isEvalCwd(host, id, agent.cwd) || hasLease(host, id)) {
        const tools = agent.tools as ToolRegistration[];
        const i = tools.findIndex((tool) => tool.name === "subagent");

        if (i >= 0) {
            tools[i] = { ...tools[i]!, ...subagentDeclaration(allowedModels(host, id).length > 0) };
        }
    }

    return guide(host, id, hasExposedTool(agent, "team"));
}

async function checkSubagentRun(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    action: string,
    childId?: ConversationId,
) {
    const id = api.conversationId;
    const held = typeof host.heldBack === "function" ? host.heldBack(id) : undefined;

    if (held !== undefined) {
        throw new Error(`Cannot ${action} subagent: ${held}.`);
    }

    const evalTrial =
        hasLease(host, id) || isEvalCwd(host, id, (await api.snapshot(AgentDoc, id, context))?.cwd);

    if (evalTrial && (!hasLease(host, id) || (action === "send" && !hasLease(host, childId!)))) {
        throw new Error("Cannot use subagents without an active trial environment.");
    }

    // A trial has no live delegation origin or direct owner authority.
    return {
        isDirectOwner: () => !evalTrial && host.isDirectOwnerModelTurn?.(id, api.taskId),
        originFor: (tx: Tx) => (evalTrial ? undefined : host.helperOrigin?.(tx, id, api.taskId)),
        checkConflict: (
            tx: Tx,
            guard: { resourceKey?: string; role?: WorkRole; replace: boolean },
            origin: HelperOrigin | undefined,
        ) =>
            evalTrial ||
            guard.replace ||
            guard.resourceKey === undefined ||
            guard.role === undefined
                ? undefined
                : host.checkWorkConflict?.(tx, {
                      callerChat: id,
                      resourceKey: guard.resourceKey,
                      role: guard.role,
                      ...(origin?.group === undefined ? {} : { groupId: origin.group.groupId }),
                      ...(origin?.delegation === undefined
                          ? {}
                          : { callerDelegation: origin.delegation }),
                  }),
    };
}

function subagentWorkGuard(
    action: string,
    args: { resourceKey?: string; role?: string; replace?: boolean },
    parentCwd: string | undefined,
    profile: { name: string } | undefined,
    agentName: string | undefined,
) {
    if (action !== "spawn") {
        return { resourceKey: undefined, role: undefined, replace: false };
    }

    const resourceKey = resolveResourceKey(args.resourceKey, parentCwd);
    const role = resolveWorkRole(args.role, profile?.name ?? agentName, resourceKey !== undefined);

    return { resourceKey, role, replace: args.replace === true };
}

function recordSubagentWork(
    state: CourierDoc,
    reporter: string | number,
    entry: {
        name: string;
        child: ConversationId;
        origin: HelperOrigin | undefined;
        resourceKey: string | undefined;
        role: WorkRole | undefined;
        startedAt: number | undefined;
    },
) {
    const hasGuard = entry.resourceKey !== undefined && entry.role !== undefined;

    if (entry.origin === undefined && !hasGuard) {
        return;
    }

    state.work ??= {};
    state.work[reporter] = {
        name: entry.name,
        origin: entry.origin ?? {},
        child: entry.child,
        ...(hasGuard ? { resourceKey: entry.resourceKey, role: entry.role } : {}),
        ...(entry.startedAt === undefined ? {} : { startedAt: entry.startedAt }),
    };
}

type SubagentGuard = ReturnType<typeof subagentWorkGuard>;

type DispatchCommitArgs = {
    action: "spawn" | "send";
    name: string;
    message: string;
    followUp?: boolean;
    api: ToolExecutionApi;
    host: NadiHost;
    Reporter: ReturnType<typeof reporterFor>;
    auth: Awaited<ReturnType<typeof checkSubagentRun>>;
    plan: ChildPlan;
    guard: SubagentGuard;
    ownerDirect: boolean | undefined;
    parentModel: ModelRef | undefined;
    notes: string[];
    onCommit?: (tx: Tx, info: QuickDispatchCommitInfo) => Promise<void>;
};

async function commitSubagentDispatch(
    tx: Tx,
    opts: DispatchCommitArgs,
): Promise<{ text: string; conversationId?: ConversationId; reporter?: TaskId }> {
    const { action, name, message, followUp, api, host, Reporter, auth, plan, guard } = opts;
    const origin = await auth.originFor(tx);
    const state = await tx.doc(SubagentsDoc, api.conversationId);

    if (action === "spawn") {
        if (Object.hasOwn(state.agents, name)) {
            return { text: `${name} already exists; use send.` };
        }

        const conflict = await auth.checkConflict(tx, guard, origin);

        if (conflict !== undefined) {
            throw new Error(conflict);
        }

        const child = await spawnChild(tx, host, api.conversationId, plan);
        const hasGuard = guard.resourceKey !== undefined && guard.role !== undefined;

        state.agents[name] = hasGuard
            ? { ...child, resourceKey: guard.resourceKey, role: guard.role }
            : child;
    }

    const record = state.agents[name]!;
    const conversationId = record.conversationId;
    const requestedBy = host.requesterOf(api.conversationId);

    record.asked = message.trim().slice(0, 300);
    record.askedAt = Date.now();
    delete record.held;
    const input: ReporterInput = {
        name,
        conversationId,
        message,
        followUp: action === "send" && followUp === true,
        ...(requestedBy === undefined ? {} : { requestedBy }),
        ...(opts.ownerDirect && requestedBy !== undefined ? { ownerDirect: true as const } : {}),
        ...originOf({ origin }),
        ...(await dispatchOf(tx, api.conversationId)),
    };
    const reporter = await tx.createTask(Reporter, input, BACKGROUND);

    state.reporters[api.taskId] = reporter;
    recordSubagentWork(state, reporter, {
        name,
        child: conversationId,
        origin,
        resourceKey: record.resourceKey,
        role: record.role,
        startedAt: record.askedAt,
    });

    const text = formatDispatchResult(action, name, plan, opts.parentModel, opts.notes);

    await opts.onCommit?.(tx, {
        name,
        conversationId,
        reporter,
        origin,
        ownerDirect: opts.ownerDirect,
        requestedBy,
        result: text,
    });

    return { text, conversationId, reporter };
}

function formatDispatchResult(
    action: "spawn" | "send",
    name: string,
    plan: ChildPlan,
    parentModel: ModelRef | undefined,
    notes: string[],
): string {
    if (action === "send") {
        return `Sent to ${name}.`;
    }

    const runs = plan.model ?? parentModel;
    const on = runs === undefined ? "" : ` on ${keyOf(runs)}`;

    return notes.length === 0
        ? `Started ${name}${on}.`
        : `Started ${name}${on}, thinking at ${plan.thinking}: ${notes.join(", and ")}.`;
}

/** The inputs of the run sending work now, for the worker's memory to check (`ReporterInput.dispatch`). */
async function dispatchOf(
    tx: Tx,
    parent: ConversationId,
): Promise<Pick<ReporterInput, "dispatch" | "dispatchExternal">> {
    const inputs = (await tx.doc(LiveDoc, parent)).run?.inputs;
    const external = (await peerInfluence(tx, parent, inputs?.[0]))?.external === true;

    return inputs === undefined
        ? {}
        : { dispatch: [...inputs], ...(external && { dispatchExternal: true as const }) };
}

async function childInstructions(tx: Tx, source: ConversationId, plan: ChildPlan) {
    const extra =
        plan.self !== undefined
            ? (await tx.doc(AgentDoc, source)).instructions || plan.self.instructions
            : plan.profile?.instructions;

    return `${formatSubagentNameSentence(plan.name)} You work for another agent, not directly for a person, although a person may open your conversation and talk to you. Answer requests completely but concisely: your final answer is what gets reported back.${extra ? `\n\n${extra}` : ""}`;
}

async function spawnChild(tx: Tx, host: NadiHost, source: ConversationId, plan: ChildPlan) {
    const { profile, self, includeAgentsMd, requestedTools, model, thinking, tools } = plan;
    const parentSpeed = (await tx.doc(RequestSpeedDoc, source)).speed ?? "normal";
    const speed = workerSpeed(parentSpeed, plan.speed, host.requesterIsOwner?.(source) === true);
    const instructions = await childInstructions(tx, source, plan);
    const anchor = await tx.createTask(Anchor, null, BACKGROUND);
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });

    if (speed === "fast") {
        await saveSpeed(tx, child.id, speed);
    }

    const waiting = tools?.filter((tool) => tool.deferred === true) ?? [];

    await configure(tx, child.id, {
        instructions,
        ...(model === undefined ? {} : { model }),
        ...(thinking === undefined ? {} : { thinkingLevel: thinking }),
        ...(tools === undefined ? {} : { tools }),
        ...(waiting.length === 0 ? {} : { modelTools: { remove: [], add: waiting } }),
    });
    const named =
        profile === undefined
            ? undefined
            : { ...profile, requestedTools, includeAgentsMd, memory: plan.memory };

    // A worker keeps `ask` and `request_capability`: its card shows in its work's origin chat (`origin-escalation.ts`).
    await host.deriveTools(
        tx,
        source,
        child.id,
        self ? undefined : named,
        [SUBAGENTS_EXTENSION, AgentTeams.name],
        true,
    );

    if (self !== undefined) {
        await host.bindSelfWorker?.(tx, source, child.id, plan.memory);
    }

    await inheritEvalEnv(tx, host, source, child.id);

    return { conversationId: child.id, reported: [] };
}

type StatusRegistry = {
    agents: Readonly<Record<string, SubagentRecord>>;
    outbox?: readonly PendingReport[];
    sending?: { reports: readonly PendingReport[]; discarded?: true };
};

function deliveryState(
    name: string,
    record: SubagentRecord,
    registry: StatusRegistry,
    isWorking: boolean,
): string {
    if (isWorking) {
        return "working";
    }

    if (record.held === true) {
        return "idle · report held";
    }

    const pending =
        (registry.outbox ?? []).some((report) => report.name === name) ||
        (registry.sending !== undefined &&
            !registry.sending.discarded &&
            registry.sending.reports.some((report) => report.name === name));

    if (pending) {
        return "idle · report pending";
    }

    if (record.failed === true) {
        return record.error ? `idle · failed (${record.error})` : "idle · failed";
    }

    return record.reported.length > 0 ? "idle · answered" : "idle";
}

async function readReportedVerdict(
    record: SubagentRecord,
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
): Promise<string | undefined> {
    const entryId = record.reported.at(-1);

    if (record.held === true || record.failed === true || entryId === undefined) {
        return undefined;
    }

    const entry = await api.commit((tx) => tx.entry(AssistantEntry, entryId), context);
    const raw = textOf(entry?.model?.[0] as AssistantMessage | undefined).trim();

    if (raw === "") {
        return undefined;
    }

    const maxChars = host.limit?.("sessionAnswerChars") ?? 50_000;

    return raw.length > maxChars
        ? `${raw.slice(0, maxChars)}\n… (${String(raw.length - maxChars)} more characters)`
        : raw;
}

async function subagentStatus(
    registry: StatusRegistry,
    name: string | undefined,
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
) {
    const single = name !== undefined && name !== "all";
    const names = single ? [name] : Object.keys(registry.agents);
    const lines: string[] = [];

    for (const each of names) {
        if (!Object.hasOwn(registry.agents, each)) {
            continue;
        }

        const record = registry.agents[each]!;
        const live = await api.snapshot(LiveDoc, record.conversationId, context);
        const isWorking = live?.run !== undefined;
        const head = `${each}: ${deliveryState(each, record, registry, isWorking)}`;
        const verdict =
            single && !isWorking
                ? await readReportedVerdict(record, host, api, context)
                : undefined;

        lines.push(verdict === undefined ? head : `${head}\n${verdict}`);
    }

    return lines.length === 0 ? "No subagents." : lines.join("\n");
}

function fileStem(path: string): string {
    return basename(path).replace(/\.md$/i, "");
}

function resolveSpawnAgent(
    host: NadiHost,
    conversationId: ConversationId,
    agentName: string | undefined,
): {
    profile?: ReturnType<NadiHost["agentFiles"]>[number];
    self?: { name: string; instructions?: string };
} {
    if (agentName === undefined) {
        return {};
    }

    const wanted = agentName.toLowerCase();
    const self = host.selfSubagent?.(conversationId);

    if (self !== undefined && (wanted === "self" || wanted === self.name.toLowerCase())) {
        return { self };
    }

    const files = host.agentFiles(conversationId);
    const exact = files.find((each) => each.name.toLowerCase() === wanted);

    if (exact !== undefined) {
        return { profile: exact };
    }

    if (self?.fileStem !== undefined && wanted === self.fileStem.toLowerCase()) {
        return { self };
    }

    const stemMatches = files.filter((each) => fileStem(each.path).toLowerCase() === wanted);

    if (stemMatches.length === 1) {
        return { profile: stemMatches[0] };
    }

    if (stemMatches.length > 1) {
        throw new Error(
            `Agent stem "${agentName}" is ambiguous: ${stemMatches.map((each) => each.name).join(", ")}. Pass the exact agent name.`,
        );
    }

    if (wanted === "self") {
        throw new Error('agent: "self" is only available in a bot session.');
    }

    const names = [...files.map((each) => each.name), ...(self ? [`"self" (${self.name})`] : [])];

    throw new Error(
        `No agent file named ${agentName}. ${names.length === 0 ? "There are none here: agent files are the owner's bots, for sessions that work for the owner." : `There are: ${names.join(", ")}.`}`,
    );
}

const SPAWN_TOOLS = opt(
    preserveEmpty(
        arr(str(), {
            description: "spawn only: the tool names it may use. Default: your tools.",
        }),
    ),
);

function buildSubagentDeclaration() {
    const base = {
        action: StringEnum(["spawn", "send", "stop", "status"] as const),
        name: opt(str({ description: "Short kebab-case name, for example test-runner." })),
        message: opt(str()),
        followUp: opt(bool()),
        thinking: opt(
            StringEnum(THINKING_LEVELS, {
                description:
                    "spawn only: its thinking level; left out, yours. One its model lacks becomes the nearest lower one it has, else its lowest.",
            }),
        ),
        speed: opt(
            StringEnum(REQUEST_SPEEDS, {
                description: "spawn only: normal or fast; leave out to copy this session's speed.",
            }),
        ),
        tools: SPAWN_TOOLS,
        agent: opt(
            str({
                description:
                    'spawn only: an agent file name or unambiguous Markdown file stem (e.g. "Dev Coordinator" or "dev-coordinator") whose instructions it takes, or "self" / your own bot name to self-delegate with your own instructions in your current folder and tool ceiling.',
            }),
        ),
        memory: MEMORY_ARG,
        includeAgentsMd: opt(
            bool({
                description:
                    "spawn with agent only: include the named bot's workspace AGENTS.md when working outside its workspace (default: true).",
            }),
        ),
        resourceKey: opt(
            str({
                description:
                    "spawn only: optional logical resource key for the concurrent build/review soft-guard (auto-derived only when cwd is inside /.worktrees/<slug>).",
            }),
        ),
        role: opt(
            StringEnum(WORK_ROLES, {
                description:
                    "spawn only: optional work role (build or review) for the concurrent soft-guard; inferred from agent builder/reviewer when resourceKey is set.",
            }),
        ),
        replace: opt(
            bool({
                description:
                    "spawn only: explicitly override an active (resourceKey, role) conflict; does NOT stop or prove the prior worker stopped.",
            }),
        ),
    };
    const offered = obj(
        {
            ...base,
            model: opt(
                str({
                    description:
                        "spawn only: one of the models the user allows for subagents, listed in your instructions, as provider/modelId. Leave it out to use your own model.",
                }),
            ),
        },
        { open: true },
    );
    // Without a choice, no model parameter at all. A model passed anyway is still refused.
    const plain = obj(base, { open: true }) as unknown as typeof offered;

    const declaration = (allow: boolean) => ({
        description:
            "Run disposable local helpers right here: background subagents in your own environment and folder, with no identity or memory of their own. Actions: spawn (name, message; optional " +
            (allow ? "model, only one the user allows (it runs on your model otherwise), " : "") +
            'thinking level and speed (left out: yours), tools to allow, and agent: an agent file name/stem whose instructions it takes, or "self"/your own bot name to self-delegate in your current folder' +
            (allow ? "" : "; it runs on your model") +
            "), send (name, message; followUp: true queues it after the current answer instead of steering), stop " +
            "(name: aborts its current work), status (one name, or all). Answers come back to you as messages at your " +
            "next pause; those that arrive together come in one.",
        parameters: allow ? offered : plain,
    });
    const fixed = declaration(false);
    const selectable = declaration(true);

    return (allow: boolean) => (allow ? selectable : fixed);
}

async function formatSpawnReceipt(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    action: string,
    conversationId: ConversationId | undefined,
    result: string,
): Promise<string> {
    if (action !== "spawn" || conversationId === undefined || !result.startsWith("Started ")) {
        return result;
    }

    const env = host.onHost(conversationId) ? "Host" : "Computer";
    const folder =
        (await api.snapshot(AgentDoc, conversationId, context))?.cwd ??
        host.cwdOf?.(conversationId);

    return `${result} Environment: ${env}${folder ? ` (${folder})` : ""}.`;
}

function resolveSpawnOptions(
    api: ToolExecutionApi,
    args: { thinking?: string; speed?: string },
    model: ModelRef | undefined,
    parent: Awaited<ReturnType<ToolExecutionApi["agent"]>>,
) {
    const asked = args.thinking as ModelThinkingLevel | undefined;
    const wanted = asked ?? parent.thinkingLevel ?? "off";
    const notes: string[] = [];
    const ref = model ?? parent.model;
    const found = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
    let thinking: ModelThinkingLevel | undefined;

    if (asked !== undefined || model !== undefined) {
        thinking = found === undefined ? wanted : levelFor(found, wanted);

        if (thinking !== wanted) {
            notes.push(`its model has no ${wanted}`);
        }
    }

    if (args.speed === "fast" && !supportsFast(found)) {
        notes.push("its model does not support Fast, so it will run Normal");
    }

    return { thinking, notes };
}

async function planSubagentDispatch(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    args: {
        action: "spawn" | "send";
        name: string;
        agent?: string;
        tools?: string[];
        thinking?: string;
        speed?: string;
        includeAgentsMd?: boolean;
        memory?: string;
        resourceKey?: string;
        role?: string;
        replace?: boolean;
        model?: unknown;
    },
    parent: Awaited<ReturnType<ToolExecutionApi["agent"]>>,
) {
    if (args.action !== "spawn") {
        return {
            plan: { name: args.name, tools: undefined } as ChildPlan,
            guard: subagentWorkGuard(args.action, args, parent.cwd, undefined, undefined),
            notes: [] as string[],
        };
    }

    const model = await chosenModel(host, args.model, parent.model, api.conversationId);
    const allowed = await host.toolsAllowed(api.conversationId, context);
    const agentName = args.agent?.trim() || undefined;

    if (args.memory !== undefined && agentName === undefined) {
        throw new Error('memory is for a spawn with agent only (a named agent or "self").');
    }

    const { profile, self } = resolveSpawnAgent(host, api.conversationId, agentName);
    const tools = profile === undefined ? spawnTools(parent, args.tools, allowed) : undefined;
    const { thinking, notes } = resolveSpawnOptions(api, args, model, parent);
    const guard = subagentWorkGuard("spawn", args, parent.cwd, profile ?? self, agentName);
    const plan: ChildPlan = {
        name: args.name,
        profile,
        self,
        includeAgentsMd: args.includeAgentsMd !== false,
        memory: args.memory as WorkerMemoryChoice | undefined,
        model,
        thinking,
        speed: args.speed as RequestSpeed | undefined,
        tools,
        requestedTools: args.tools,
    };

    return { plan, guard, notes };
}

async function checkSendModel(
    host: NadiHost,
    api: ToolExecutionApi,
    context: Context,
    name: string,
    childId: ConversationId,
    parentModel: ModelRef | undefined,
): Promise<void> {
    const runs = (await api.snapshot(AgentDoc, childId, context))?.model;

    if (runs === undefined || same(runs, parentModel)) {
        return;
    }

    if (!allowedModels(host, api.conversationId).includes(keyOf(runs))) {
        throw new Error(
            `${name} runs on ${keyOf(runs)}, which is neither this session's model nor one the user allows for subagents. Do not send it work: start a new subagent, which runs on this session's model, or ask the user.`,
        );
    }

    const problem = await problemOf(host, runs, true);

    if (problem !== undefined) {
        throw new Error(
            `${name} runs on ${keyOf(runs)}, which cannot be used now: ${problem}. Stop and tell the user; do not use another model instead.`,
        );
    }
}

async function runQuickStart(
    host: NadiHost,
    Reporter: ReturnType<typeof reporterFor>,
    args: QuickStartArgs,
    api: ToolExecutionApi,
    context: Context,
) {
    const auth = await checkSubagentRun(host, api, context, "spawn");
    const parent = await api.agent(context);
    const { plan, guard, notes } = await planSubagentDispatch(
        host,
        api,
        context,
        { ...args, action: "spawn" },
        parent,
    );
    const ownerDirect = await auth.isDirectOwner();
    const committed = await api.commit(
        (tx) =>
            commitSubagentDispatch(tx, {
                action: "spawn",
                name: args.name,
                message: args.message,
                api,
                host,
                Reporter,
                auth,
                plan,
                guard,
                ownerDirect,
                parentModel: parent.model,
                notes,
                onCommit: args.onCommit,
            }),
        context,
    );

    if (committed.conversationId === undefined || committed.reporter === undefined) {
        throw new Error(committed.text);
    }

    const text = await formatSpawnReceipt(
        host,
        api,
        context,
        "spawn",
        committed.conversationId,
        committed.text,
    );

    return {
        name: args.name,
        conversationId: committed.conversationId,
        reporter: committed.reporter,
        text,
    };
}

async function runQuickSend(
    host: NadiHost,
    Reporter: ReturnType<typeof reporterFor>,
    args: QuickSendArgs,
    api: ToolExecutionApi,
    context: Context,
) {
    const registry = (await api.snapshot(SubagentsDoc, api.conversationId, context)) ?? {
        agents: {},
        reporters: {},
    };
    const agent = Object.hasOwn(registry.agents, args.name)
        ? registry.agents[args.name]
        : undefined;

    if (agent === undefined) {
        throw new Error(`No subagent named ${args.name}.`);
    }

    const auth = await checkSubagentRun(host, api, context, "send", agent.conversationId);
    const parent = await api.agent(context);

    await checkSendModel(host, api, context, args.name, agent.conversationId, parent.model);
    const { plan, guard, notes } = await planSubagentDispatch(
        host,
        api,
        context,
        { action: "send", name: args.name },
        parent,
    );
    const ownerDirect = await auth.isDirectOwner();
    const committed = await api.commit(
        (tx) =>
            commitSubagentDispatch(tx, {
                action: "send",
                name: args.name,
                message: args.message,
                followUp: args.followUp,
                api,
                host,
                Reporter,
                auth,
                plan,
                guard,
                ownerDirect,
                parentModel: parent.model,
                notes,
                onCommit: args.onCommit,
            }),
        context,
    );

    return {
        name: args.name,
        conversationId: agent.conversationId,
        reporter: committed.reporter!,
        text: committed.text,
    };
}

function createQuickEngineAdapter(
    host: NadiHost,
    Reporter: ReturnType<typeof reporterFor>,
): QuickWorkerEngine {
    return {
        start: (args, api, context) => runQuickStart(host, Reporter, args, api, context),
        send: (args, api, context) => runQuickSend(host, Reporter, args, api, context),
        status: async (name, api, context) => {
            const registry = (await api.snapshot(SubagentsDoc, api.conversationId, context)) ?? {
                agents: {},
                reporters: {},
            };

            return subagentStatus(registry, name, host, api, context);
        },
        read: async (name, api, context) => {
            const registry = (await api.snapshot(SubagentsDoc, api.conversationId, context)) ?? {
                agents: {},
                reporters: {},
            };
            const record = Object.hasOwn(registry.agents, name) ? registry.agents[name] : undefined;

            if (record === undefined) {
                throw new Error(`No subagent named ${name}.`);
            }

            const live = await api.snapshot(LiveDoc, record.conversationId, context);
            const isWorking = live?.run !== undefined;
            const head = `${name}: ${deliveryState(name, record, registry, isWorking)}`;
            const verdict = isWorking
                ? undefined
                : await readReportedVerdict(record, host, api, context);

            return verdict === undefined ? head : `${head}\n${verdict}`;
        },
    };
}

export const subagentDeclaration = buildSubagentDeclaration();

export default function createSubagents(host: NadiHost, web?: ExtensionWeb) {
    const Courier = courierFor(host);
    const Reporter = reporterFor(Courier, host);
    const unregisterQuick = host.registerQuickEngine?.(createQuickEngineAdapter(host, Reporter));

    web?.onDispose(() => unregisterQuick?.());
    // Read as the module is built: the app builds it again when the owner changes the models subagents may use, so the
    // tool offers Pi a model only while some are allowed. Its call checks the list as it is then, whatever it offered.
    const choosing = allowedModels(host).length > 0;
    const subagent = defineTool({
        name: "subagent",
        ...subagentDeclaration(choosing),
        // Not rerun after a crash: repeating stop could stop newer work. The model sees the interruption and can check
        // with status.
        replay: "unsafe",
        execute: async (args, api, context) => {
            const { action, message, followUp } = args;
            const name = blankAsUndefined(args.name);
            const reply = (text: string, conversationId?: ConversationId) => ({
                output: [{ type: "text" as const, text }],
                ...(conversationId === undefined || name === undefined
                    ? {}
                    : {
                          details: {
                              action,
                              name,
                              conversationId,
                              ...(message === undefined ? {} : { message }),
                          },
                      }),
            });
            const registry = (await api.snapshot(SubagentsDoc, api.conversationId, context)) ?? {
                agents: {},
                reporters: {},
            };

            if (action === "status") {
                return reply(await subagentStatus(registry, name, host, api, context));
            }

            if (name === undefined) {
                return reply(`${action} needs a name.`);
            }

            const agent = Object.hasOwn(registry.agents, name) ? registry.agents[name] : undefined;

            if (action !== "spawn" && agent === undefined) {
                return reply(`No subagent named ${name}.`);
            }

            if (action === "stop") {
                // Its report says the parent stopped it, not a person.
                await api.commit(async (tx) => {
                    const record = (await tx.doc(SubagentsDoc, api.conversationId)).agents[name];

                    if (record !== undefined) {
                        record.stoppedBy = { by: "parent", at: Date.now() };
                    }
                }, context);
                await (await api.conversation(agent!.conversationId, context))!.abort(context);

                return reply(`Stopped ${name}.`, agent!.conversationId);
            }

            if (message === undefined || message.trim() === "") {
                return reply(`${action} needs a message.`);
            }

            const auth = await checkSubagentRun(host, api, context, action, agent?.conversationId);
            const parent = await api.agent(context);

            // Work goes to a subagent only on this session's model, or one the owner allows: one started on a model the
            // owner no longer allows (or before there was a choice) gets none. A model a person set there is the
            // owner's to allow too.
            // A level set by hand stays: work sent to a subagent no longer lowers it (Pi Pocket 5a45afd).
            if (action === "send") {
                await checkSendModel(host, api, context, name, agent!.conversationId, parent.model);
            }

            // Resolve spawn options before the commit, so a refused model fails without side effects.
            const { plan, guard, notes } = await planSubagentDispatch(
                host,
                api,
                context,
                { ...args, action, name },
                parent,
            );
            const ownerDirect = await auth.isDirectOwner();
            const committed = await api.commit(
                (tx) =>
                    commitSubagentDispatch(tx, {
                        action,
                        name,
                        message,
                        followUp,
                        api,
                        host,
                        Reporter,
                        auth,
                        plan,
                        guard,
                        ownerDirect,
                        parentModel: parent.model,
                        notes,
                    }),
                context,
            );
            const current = (await api.snapshot(SubagentsDoc, api.conversationId, context))?.agents[
                name
            ];
            const receipt = await formatSpawnReceipt(
                host,
                api,
                context,
                action,
                current?.conversationId,
                committed.text,
            );

            return reply(receipt, current?.conversationId);
        },
    });

    const SubagentTools: Extension = defineExtension({
        name: SUBAGENTS_EXTENSION,
        tasks: [Anchor, Reporter, Courier],
        tools: [subagent],
        sections: [
            section("subagents", (i) => renderSubagentSection(host, i.agent, i.conversationId)),
        ],
    });

    return SubagentTools;
}
