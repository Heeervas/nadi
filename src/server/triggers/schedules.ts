/**
 * Messages to Pi that go out later, or on repeat. Each schedule is a durable task that sleeps until its time, sends
 * its message, and for a repeat goes back to sleep until the next time. A restart while it sleeps continues the
 * sleep, and one that comes after the time sends at once. Each sending has its own request id, so a restart in the
 * middle of one never sends twice. Losing permission to steer cancels the schedule. A chat or payer spend limit
 * cancels a one-time message, but a repeat skips that time, as it does when its last message is still queued.
 * Skips are counted and explained in the chat. One in the main bot's conversation
 * waits while the main bot's session tools are off, and goes out once they are back. A routine may run in another chat
 * (`routine-delivery.ts`), and a script-only one delivers its script's output with no model. The schedules extension
 * (`extensions/schedules.ts`) installs the task and gives Pi a tool to schedule its own follow-ups; while it is off,
 * nothing goes out.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    AgentDoc,
    AssistantEntry,
    type ConversationHandle,
    type ConversationId,
    defineTask,
    type InputSubmissionDraft,
    type SubmissionRecord,
    type Task,
    type TaskRuntime,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import {
    radarHost,
    refreshCards,
    refreshTarget,
    updateCards,
} from "../extensions/nadi-radar/refresh.ts";
import { addActivity } from "../sessions/collab.ts";
import { StoredModelUnavailable } from "../sessions/submissions/commands.ts";
import {
    ChatDoc,
    type ChatMessage,
    type RoutineChat,
    type Schedule,
    ScheduleDoc,
    type ScheduleRun,
    ProgramGrantDoc,
    HooksDoc,
    type Hook,
    SessionsDoc,
    type SessionMeta,
} from "../storage/docs.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import { CHAT_SEARCH_TOOL } from "../nadi/context/chat-search.ts";
import { admitWithColdResume } from "../nadi/context/cold-resume.ts";
import { formatBudgetStatus } from "../nadi/tools/resource-signals.ts";
import { FROM_PREFIX } from "../sessions/records/entry-format.ts";
import {
    appendGateLog,
    fenceGateContext,
    forbiddenGateRoots,
    gateLimits,
    type GateDecision,
    type GateLogEntry,
    type GateState,
    type GateRun,
    preservePendingOnGateChange,
    reconcileGatePending,
    runGate,
    type GateNonWake,
    validateGate,
} from "../access/gates.ts";
import { appendGateNotice } from "./gate-notices.ts";
import { assertNoPendingOmPlacementInTx } from "../nadi/computer/host-cutover.ts";
import { isDeletedInTx } from "../sessions/lifecycle/session-cleanup.ts";
import {
    boundChat,
    chosenChat,
    commitScriptRun,
    endsAfterRun,
    refusedChat,
    parseRunIn,
    runChatOf,
    type ScriptOutcome,
    sentChatOf,
    willDeliverScript,
} from "./routine-delivery.ts";
import { snippet } from "../sessions/records/projection.ts";
import { legacyOnly, programSource } from "./program-config.ts";
import {
    bindProgramWake,
    quietChat,
    ROUTINE_QUIET_TOOL,
    validateProgramChat,
} from "./program-access.ts";
import { exposeTool } from "../nadi/tools/tool-policy.ts";
import { resolveProgramClassifier } from "./program-classify.ts";
import {
    startProgram,
    programEvent,
    ProgramLimitError,
    type ProgramDecision,
} from "./routine-program.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import {
    admitPassiveRunChat,
    admitRunChat,
    archiveRoutineRuns,
    routineModelPin,
    startRunChat,
} from "./routine-run.ts";
import {
    routineSelector,
    sameRoutineModel,
    validateRoutineModel,
    type RoutineModel,
} from "./routine-model.ts";
import { FAILED_RUN, whyUnanswered } from "../sessions/runs/subagent-runs.ts";
import { quotaReset } from "../models/providers/provider-errors.ts";
import {
    hasExternalEventInput,
    ownRequest,
    requestFor,
    sendingTask,
} from "../sessions/submissions/requests.ts";
import { parseWhen, type Repeat } from "../runtime/when.ts";
import {
    addOwnerSkip,
    advanceDue,
    dueNow,
    forgetUndecidedTime,
    isUpcoming,
    countRun,
    passDueTime,
    passOwnerHeld,
    removeOwnerSkip,
    runsUsed,
    skippedAs,
    ScheduleTiming,
    timingKey,
} from "./schedule-timing.ts";
import { passHeld, skipTime, STILL_QUEUED } from "./schedule-skip.ts";
import { samePrompt, stillDue } from "./schedule-guards.ts";
import { fitTexts, windowChars } from "../runtime/window-fit.ts";

const context = BACKGROUND_CONTEXT;

/** How a scheduled message starts, so Pi (and people reading along) know it was set up earlier. */
export const SCHEDULED_PREFIX = "[scheduled] ";
/** The extension that runs schedules; while it is off, none go out and none can be set up. */
export const SCHEDULES_EXTENSION = "pocket-schedules";
const MAX_SCHEDULES = 50;
/** How many sendings a schedule remembers. */
const HISTORY = 10;

type RunNowOptions = { owner?: boolean; replaces?: number; attempt?: string; radar?: string };
type RefreshStatus = "paused" | "running" | "queued" | "failed";

type QuotaHold = { until: number; provider: string | undefined };

/**
 * What came of a sending: still going, answered, stopped by someone, or failed (and why). `cut` is an answer the model's
 * output limit ended mid-way.
 */
export type RunOutcome = ScheduleRun & {
    status: "running" | "done" | "stopped" | "failed";
    error?: string;
    cut?: true;
};

/** A send admitted with its receipt and not settled yet: the send phase settles it before anything else. */
export function admittedUnsettled(schedule: Schedule): boolean {
    const requestId = schedule.sent?.requestId;

    return (
        requestId !== undefined &&
        schedule.script !== true &&
        (requestId === sendingRequest(schedule, `g${String(schedule.gateTicks ?? 0)}`, true) ||
            requestId === sendingRequest(schedule, String(schedule.runs), false))
    );
}

/** Whether a script-only attempt read as `from` is still the one to run: not removed, ended, re-scripted or passed. */
function sameAttempt(item: Schedule | undefined, from: Schedule): item is Schedule {
    return (
        item !== undefined &&
        item.ended === undefined &&
        item.gate === from.gate &&
        item.gateRevision === from.gateRevision &&
        (item.gateTicks ?? 0) === (from.gateTicks ?? 0)
    );
}

/** Run it now and Skip take one of a repeat's next times, once, and never the one already going out. */
function requireReplaceable(item: Schedule, at: number, now: number): void {
    requireNotEnded(item);

    if (item.every === undefined) {
        throw new HttpError(400, "Only a repeating routine can skip a time.");
    }

    if (skippedAs(item, at) !== undefined) {
        throw new HttpError(409, "That time is skipped already.");
    }

    if (at === item.next && item.next <= now) {
        throw new HttpError(409, "That time is going out now.");
    }

    if (!isUpcoming(item, at)) {
        throw new HttpError(409, "That time is not one of its next times anymore.");
    }
}

/** A one-time routine that ran is only there to be read, or removed. */
function requireNotEnded(schedule: Schedule): void {
    if (schedule.ended !== undefined) {
        throw new HttpError(409, "This one-time routine already ran.");
    }

    if (runsUsed(schedule)) {
        throw new HttpError(409, "This routine has run all its times.");
    }
}

/** Archive a routine's own chat, as Archive does: a bot's own chat by its chat flag, any other chat outright. */
export function archiveRoutineHome(meta: SessionMeta): void {
    if (meta.bot === undefined) {
        meta.archived = true;
    } else {
        meta.chatArchived = true;
    }
}

async function removeRoutine(tx: Tx, home: ConversationId, id: string) {
    const { items } = await tx.doc(ScheduleDoc, home);
    const program = items[id]?.program;

    if (program?.trigger) {
        delete (await tx.doc(HooksDoc)).items[program.id];
    }

    if (program) {
        await tx.retireDoc(ProgramGrantDoc, program.anchor as ConversationId, program.id);
    }

    delete items[id];
}

/** Remove a routine that ran all its times, and archive its own chat; its run chats stay. */
async function dropRoutineInTx(tx: Tx, home: ConversationId, id: string): Promise<void> {
    await removeRoutine(tx, home, id);
    const meta = (await tx.doc(SessionsDoc)).items[String(home)];

    if (meta !== undefined) {
        archiveRoutineHome(meta);
    }
}

/**
 * A script routine's delivery in a commit: a run with `times` takes one; with none left it drops, or stays done (a
 * one-time one has `ended` already). Returns whether the schedule is gone.
 */
async function countScriptRun(
    tx: Tx,
    home: ConversationId,
    item: Schedule,
    delivered: boolean,
    now: number,
): Promise<boolean> {
    if (!delivered || item.times === undefined || item.times === 0) {
        return false;
    }

    item.times -= 1;

    if (item.times > 0) {
        return false;
    }

    if (item.drop === true) {
        await dropRoutineInTx(tx, home, item.id);

        return true;
    }

    if (item.every !== undefined) {
        item.finished = { at: now, outcome: "done" };
    }

    return false;
}

/**
 * A schedule's sendings go out as the person who set it up; Pi's as Pi's, but as the work of whom Pi worked for.
 * Gated schedules always use automated attribution (`requestFor`, `p:`) so gate context never gets direct-owner privilege.
 */
function sendingRequest(
    schedule: Schedule,
    key: string,
    gated = schedule.gate !== undefined,
): string {
    const sending = `schedule-${String(schedule.taskId)}-${key}`;

    if (schedule.externalRelay === true || schedule.program?.trigger) {
        const relay = `hook-relay-${sending}`;
        const actor = schedule.by ?? schedule.requestedBy;

        return actor === undefined ? relay : requestFor(actor, relay);
    }

    if (gated) {
        const actor = schedule.by ?? schedule.requestedBy;

        return actor !== undefined
            ? requestFor(actor, sending)
            : `schedule:${String(schedule.taskId)}-${key}`;
    }

    return schedule.by !== undefined
        ? ownRequest(schedule.by, sending)
        : schedule.requestedBy !== undefined
          ? requestFor(schedule.requestedBy, sending)
          : `schedule:${String(schedule.taskId)}-${key}`;
}

function priorScriptOutcome(item: Schedule, requestId: string): ScriptOutcome | undefined {
    const run = item.history?.find((entry) => entry.requestId === requestId);

    if (run?.scriptOutcome === "failed") {
        return { outcome: "failed", reason: run.error ?? "Script failed." };
    }

    return run?.scriptOutcome && { outcome: run.scriptOutcome };
}

/** Remember a sending, forgetting the oldest beyond the last few. */
function remember(item: Schedule, run: ScheduleRun): void {
    item.history = [...(item.history ?? []), run].slice(-HISTORY);
}

/** Project a non-model ScheduleRun (program passive or legacy script-only) without looking up a submission. */
function staticRunOutcome(run: ScheduleRun): RunOutcome | undefined {
    if (run.program && run.program.delivery !== "admitted") {
        return { ...run, status: run.program.delivery === "failed" ? "failed" : "done" };
    }

    if (run.scriptOutcome !== undefined) {
        return {
            ...run,
            status: run.scriptOutcome === "failed" ? "failed" : "done",
            ...(run.error === undefined ? {} : { error: run.error }),
        };
    }

    return undefined;
}

/** Restore a consumed Run-early skip when a program failed without running any actions. */
function restoreFailedEarlySkip(item: Schedule, run: ScheduleRun): void {
    if (run.replaced === undefined || run.actions?.length) {
        return;
    }

    item.ownerSkips = item.ownerSkips?.filter((at) => at !== run.replaced);

    if (item.ownerSkips?.length === 0) {
        delete item.ownerSkips;
    }
}

function recordProgramFinish(
    item: Schedule,
    run: ScheduleRun,
    result: ProgramDecision,
    note: { chat: ConversationId } | undefined,
    now: number,
): NonNullable<ScheduleRun["program"]>["delivery"] {
    const delivery: NonNullable<ScheduleRun["program"]>["delivery"] =
        note === undefined ? "failed" : result.kind === "report" ? "delivered" : "silent";

    if (delivery === "failed") {
        if (endsAfterRun(item)) {
            item.ended = { at: now, outcome: "failed" };
        }

        restoreFailedEarlySkip(item, run);
    }

    delete item.programAttempt;
    delete item.programPayload;
    delete item.programPlan;
    remember(item, {
        ...run,
        ...(delivery === "delivered" && note ? { chat: Number(note.chat) } : {}),
        program: {
            decision: result.kind,
            revision: item.program!.revision,
            reason: result.reason,
            delivery,
        },
    });

    return delivery;
}

/** Remember a script-only routine run so Routine Page `Runs` and `ranEarly` see delivered, silent and failed checks. */
function recordScriptHistory(
    item: Schedule,
    delivered: { ran: ScriptOutcome; chat: ConversationId; noted?: true },
    meta: { at: number; requestId: string; now?: true; replaced?: number },
): void {
    const { ran, chat, noted } = delivered;

    remember(item, {
        at: meta.at,
        requestId: meta.requestId,
        ...(meta.now ? { now: true as const } : {}),
        ...(meta.replaced === undefined ? {} : { replaced: meta.replaced }),
        ...(noted === true ? { chat: Number(chat) } : {}),
        scriptOutcome: ran.outcome,
        ...(ran.outcome === "failed" ? { error: ran.reason } : {}),
    });
}

function recordGateWake(item: Schedule, receipt: ScheduleRun) {
    const decision = item.gateDecision;

    if (decision?.requestId !== receipt.requestId || decision.phase !== "decided") {
        return;
    }

    item.gatePending ??= {
        ...receipt,
        ...(decision.proposedState === undefined ? {} : { proposedState: decision.proposedState }),
    };
    item.gateLog = appendGateLog(item.gateLog, { at: receipt.at, outcome: "woke" });
    item.gateDecision = { ...decision, phase: "admitted", at: receipt.at };
    delete item.gateDecision.proposedState;
}

/** Recover an older crash checkpoint where native admission preceded the pending wake. */
async function recoverGateWake(tx: Tx, home: ConversationId, item: Schedule, at: number) {
    const decision = item.gateDecision;

    if (
        decision?.phase !== "decided" ||
        decision.outcome !== "wake" ||
        decision.requestId === undefined
    ) {
        return;
    }

    const { requestId } = decision;
    const chat = sentChatOf(home, item, requestId) ?? home;
    const submission = await tx.submissionByRequest(chat, requestId);

    if (submission?.type === "input") {
        recordGateWake(item, { requestId, at, ...(chat === home ? {} : { chat: Number(chat) }) });
    }
}

async function gateTurnActive(tx: Tx, home: ConversationId, item: Schedule, at: number) {
    await recoverGateWake(tx, home, item, at);

    return (await reconcileGatePending(tx, home, item, at)) === "active";
}

function rememberManualRun(item: Schedule, receipt: ScheduleRun) {
    const { requestId, at, chat } = receipt;

    delete item.admissionError;
    remember(item, { ...receipt, now: true });

    if (item.gate !== undefined) {
        item.gatePending = { requestId, at, ...(chat === undefined ? {} : { chat }) };
        item.gateLog = appendGateLog(item.gateLog, { at, outcome: "woke", reason: "manual run" });
    }
}

function answerOutcome(run: ScheduleRun, answer: AssistantMessage | undefined): RunOutcome {
    if (answer?.stopReason === "error") {
        return {
            ...run,
            status: "failed",
            error: answer.errorMessage ?? "The model request failed.",
        };
    }

    if (answer?.stopReason === "aborted") {
        return { ...run, status: "stopped" };
    }

    return answer?.stopReason === "length"
        ? { ...run, status: "done", cut: true }
        : { ...run, status: "done" };
}

type ScheduleInput = { scheduleId: string };
type ScheduleStop = { who: { id: string; name: string }; why: string; skips?: boolean };

/** What a sending's run failed with (`Schedules.#runFailure`). */
type RunFailure = { message: string; at: number; provider?: string };
type ScriptTick = { requestId: string; result?: GateRun; freshChat?: ConversationId };
type ScriptReceipt = {
    delivered: Awaited<ReturnType<typeof commitScriptRun>>;
    dropped: boolean;
    at: number;
};
type TickChat = { conversation: ConversationHandle; fresh: boolean; observed: Schedule };
type PreparedTick = TickChat & {
    content: string;
    requestId: string;
    decision?: GateDecision;
    to?: RoutineChat;
};
type TickAdmission = { provider?: string } | { error: string } | { moved: true };
type ScheduleState = { phase: "wait" } | { phase: "send" };
type Runtime = TaskRuntime<ScheduleInput, ScheduleState, null, object>;

/** The schedule as stored now; undefined once it was cancelled. */
async function stored(
    runtime: Runtime,
    scheduleId: string,
    context: Context,
): Promise<Schedule | undefined> {
    return (await runtime.snapshot(ScheduleDoc, runtime.conversationId, context))?.items[
        scheduleId
    ];
}

const waiting = { status: "running", checkpoint: { phase: "wait" } } as const;
const finished = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** Who the chat names for a skipped time: no person did it. */
const SCHEDULER = { id: "pi", name: "Schedules" };

/** Cancel a permanent stop or count a skip. Consecutive identical skips share one chat line. */
function stopUnsent(
    items: Record<string, Schedule>,
    item: Schedule,
    stopped: ScheduleStop,
    chat: { messages: ChatMessage[] },
    now: number,
) {
    const text = snippet(item.text, 60);
    const why = `${stopped.why}.`;

    if (!stopped.skips) {
        delete items[item.id];
        addActivity(chat, stopped.who, `scheduled “${text}”, which was cancelled: ${why}`, now);

        return finished;
    }

    if (!skipTime(item, stopped.why, now)) {
        return waiting;
    }

    const what = `skipped “${text}”`;
    const last = chat.messages.at(-1);
    const times = /^skipped “.*” (\d+) times:/s.exec(last?.text ?? "");

    if (
        last?.kind === "event" &&
        last.userId === SCHEDULER.id &&
        last.name === SCHEDULER.name &&
        last.text.startsWith(what) &&
        last.text.endsWith(why)
    ) {
        const count = (times === null ? 1 : Number(times[1])) + 1;

        last.text = `${what} ${count} times: ${why}`;
        last.at = now;
    } else {
        addActivity(chat, SCHEDULER, `${what}: ${why}`, now);
    }

    return waiting;
}

export type ScheduleRequest = {
    /** When it goes out (`in 30m`, `every weekday 8:00`, …), followed by the message unless `text` is given. */
    when: string;
    text?: string;
    /** The time zone its clock times mean; the server's when absent. */
    zone?: string;
    /** Who sets it up; absent for Pi. */
    by?: { id: string; name: string };
    /** When Pi sets it up: whom Pi works for. */
    requestedBy?: string;
    /** The same key sets up the same schedule once: a tool call replayed after a restart finds the one it made. */
    key?: string;
    /** Optional owner-only Host gate script name (`<dataDir>/gates/<name>`). Never accepted from tools. */
    gate?: string;
};

function parseScheduleMessage(request: ScheduleRequest, now: number, maxChars: number) {
    const zone = request.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    let parsed: ReturnType<typeof parseWhen>;

    try {
        parsed = parseWhen(request.when, now, zone);
    } catch (error) {
        throw new HttpError(400, describe(error));
    }

    if (request.text !== undefined && parsed.rest !== "") {
        throw new HttpError(400, `“${parsed.rest}” is not part of a time. ${request.when.trim()}?`);
    }

    const text = (request.text ?? parsed.rest).trim();

    if (text === "") {
        throw new HttpError(400, "Say what Pi should get, after when.");
    }

    if (text.length > maxChars) {
        throw new HttpError(413, `Scheduled messages are limited to ${maxChars} characters.`);
    }

    return { text, next: parsed.next, every: parsed.every, zone };
}

/** Append a routine's live spend status to a wake message when that routine has a budget cap. */
function withRoutineBudget(app: NadiApp, home: ConversationId, text: string): string {
    const status = app.spend.routineBudgetStatus(home);

    if (status === undefined) {
        return text;
    }

    return `${text}\n\n${formatBudgetStatus(status)}`;
}

/** A routine wake's message: its text, and the gate's context within the window of the chat's model. */
async function wakeContent(app: NadiApp, chat: ConversationId, content: string, extra = "") {
    if (extra === "") {
        return content;
    }

    // An unavailable model is refused at admission, which says why: here it only means nothing to fit to.
    const model = await app.commands.storedModelForAdmission(chat).catch(() => undefined);
    const [fitted] = fitTexts([extra], windowChars(model));

    return `${content}\n\n${fenceGateContext(fitted!)}`;
}

function passiveDecision(decision: ProgramDecision): GateRun | undefined {
    if (decision.kind !== "report" && decision.kind !== "skip") {
        return;
    }

    return {
        ...(decision.kind === "report"
            ? { outcome: "woke", context: decision.text }
            : { outcome: "skipped" }),
        reason: "ok",
        stdout: "",
        stderr: "",
        ...(decision.state ? { state: decision.state } : {}),
    };
}

async function turnAnswer(tx: Tx, submission: SubmissionRecord) {
    if (submission.type === "input" && submission.status === "done") {
        return (await tx.entry(AssistantEntry, submission.answer))?.model?.[0] as
            AssistantMessage | undefined;
    }
}

/** A gate or program only succeeds on a clean stop; ordinary schedules count any answer. */
async function finalStatus(tx: Tx, item: Schedule) {
    const final = item.finalRun;

    if (!final) {
        return "done";
    }

    const record = await tx.submissionByRequest(final.chat as ConversationId, final.requestId);

    if (!record) {
        return "unanswered";
    }

    if (
        (item.gate || item.program) &&
        record.type === "input" &&
        record.status === "done" &&
        (await turnAnswer(tx, record))?.stopReason !== "stop"
    ) {
        return "unanswered";
    }

    return record.status;
}

export class Schedules {
    readonly radar: ReturnType<typeof radarHost>;
    readonly #app: NadiApp;
    /** By conversation: the task of the schedule whose sending's run failed last, until the failure is pushed. */
    readonly #failedSendings = new Map<ConversationId, { task: string; error: string }>();
    /**
     * By schedule: what its last sending's run, once over, failed with (undefined: it did not). An ended run does not
     * change, so a repeat held for hours reads it once.
     */
    readonly #lastFailure = new Map<
        string,
        { requestId: string; failure: RunFailure | undefined }
    >();
    /** How long a schedule of the main bot's waits before it looks again whether the session tools are back. */
    holdMs = 60_000;
    /** Maximum run time of a schedule's Host gate script (tests shorten this). */
    /** Overrides the owner's gate time (tests shorten it). */
    gateTimeoutMs?: number;
    /** Script-only routines running their script now, so a tick and Run now never deliver the same run twice. */
    /** In-flight script-only executions keyed by `<home>/<scheduleId>` → target chat id. */
    readonly #scripting = new Map<string, ConversationId>();

    /** Whether a script-only routine is currently running against `id`. */
    isScripting(id: ConversationId): boolean {
        for (const chat of this.#scripting.values()) {
            if (chat === id) {
                return true;
            }
        }

        return false;
    }
    #archiveTimer?: NodeJS.Timeout;
    #archiveWork?: Promise<void>;
    /** The durable task behind each schedule; the schedules extension installs it. */
    readonly task: Task<ScheduleInput, ScheduleState, null, object>;

    constructor(app: NadiApp) {
        this.#app = app;
        this.radar = radarHost(app);
        this.task = defineTask<ScheduleInput, ScheduleState, null>({
            name: "pocket.schedule",
            version: 1,
            initial: () => ({ phase: "wait" }),
            phases: {
                // Read and park in one commit, keyed by the time it sleeps for: an owner moving that time wakes it. A
                // time already due, or a send still to settle, goes on at once: a key that expired at an earlier wake
                // is never slept on again.
                wait: (task, runtime, context) =>
                    runtime.commit(async (tx) => {
                        const id = task.input.scheduleId;
                        const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

                        if (item === undefined) {
                            return finished;
                        }

                        // Signal only: an incoming post, or a new time/manual retry for a failed one-shot.
                        if (
                            item.programPlan?.hold ||
                            (item.program?.trigger && !item.programAttempt) ||
                            (item.every === undefined &&
                                item.times !== undefined &&
                                item.admissionError !== undefined &&
                                item.finalRun === undefined)
                        ) {
                            return {
                                status: "sleeping",
                                signals: [timingKey(item)],
                                checkpoint: { phase: "send" },
                            } as const;
                        }

                        if (
                            item.programAttempt ||
                            item.next <= runtime.now() ||
                            admittedUnsettled(item)
                        ) {
                            return { status: "running", checkpoint: { phase: "send" } } as const;
                        }

                        return {
                            status: "sleeping",
                            until: item.next,
                            signals: [timingKey(item)],
                            checkpoint: { phase: "send" },
                        } as const;
                    }, context),
                send: (task, runtime, context) =>
                    this.#send(task.input.scheduleId, runtime, context),
            },
            abort: (task, runtime, context) =>
                runtime.commit(async (tx) => {
                    delete (await tx.doc(ScheduleDoc, runtime.conversationId)).items[
                        task.input.scheduleId
                    ];

                    return { status: "terminal", outcome: { status: "aborted" } };
                }, context),
        });
    }

    #needsHold(home: ConversationId, item: Schedule): boolean {
        return !this.running || this.#waits(home, item) || this.#pausedByMove(home, item.id);
    }

    /** Look again in holdMs only if the observed occurrence is still due and blocked. */
    #hold(observed: Schedule, runtime: Runtime, context: Context): Promise<void> {
        const home = runtime.conversationId;

        return runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[observed.id];

            if (item === undefined) {
                return finished;
            }

            const now = runtime.now();

            if (stillDue(item, observed, now)) {
                passHeld(item, this.#app.pausedAll, this.#needsHold(home, item), now, this.holdMs);
            }

            return waiting;
        }, context);
    }

    /** Why a dedicated routine is at its own spend cap: then it holds, never cancelled. Scripts have no cap. */
    #capped(home: ConversationId, schedule: Schedule): string | undefined {
        return schedule.script === true || this.#app.sessionMeta(home)?.routine !== schedule.id
            ? undefined
            : this.#app.spend.routineCapReached(home);
    }

    /**
     * Let a due time pass at the routine's spend cap, unless it changed meanwhile: no gate, model or counters. Its chat
     * is told once per stretch at the cap. A one-time routine looks again in `holdMs`.
     */
    #passCap(id: string, why: string, runtime: Runtime, context: Context): Promise<void> {
        const home = runtime.conversationId;

        return runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[id];

            if (item === undefined) {
                return finished;
            }

            const now = runtime.now();

            // Raised meanwhile, or the time changed: look again, and send if it is due.
            if (dueNow(item, now) && this.#capped(home, item) !== undefined) {
                delete item.runAllocation;

                if (item.capPass === undefined) {
                    item.capPass = { at: now };
                    addActivity(
                        await tx.doc(ChatDoc, home),
                        this.#sender(item).who,
                        `scheduled “${snippet(item.text, 60)}”, which waits: ${why}. Raise the cap to run it again.`,
                        now,
                    );
                }

                if (item.every === undefined) {
                    forgetUndecidedTime(item);
                    item.next = now + this.holdMs;
                } else {
                    passDueTime(item, now);
                }
            }

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    /** Let a due time the owner paused or skipped pass, unless it changed meanwhile; then look again. */
    #passOwnerHeld(id: string, runtime: Runtime, context: Context): Promise<void> {
        return runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined) {
                return finished;
            }

            passOwnerHeld(item, runtime.now());

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    async #send(id: string, runtime: Runtime, context: Context): Promise<void> {
        const conversationId = runtime.conversationId;
        const schedule = await stored(runtime, id, context);
        const conversation = await runtime.conversation(conversationId, context);

        if (schedule === undefined || schedule.ended !== undefined || conversation === undefined) {
            return runtime.commit(() => finished, context);
        }

        // A sending admitted with its receipt is settled before anything about where or whether it may go now.
        const replay = this.#finishAdmitted(schedule, runtime, context);

        if (replay !== undefined) {
            return replay;
        }

        // All its times ran: its last run decides whether it drops or stays.
        if (runsUsed(schedule)) {
            return this.#settleFinal(id, runtime, context);
        }

        if (schedule.programAttempt) {
            return this.#runProgram(schedule, runtime, context);
        }

        return this.#sendDue(schedule, runtime, context);
    }

    #sendDue(schedule: Schedule, runtime: Runtime, context: Context): Promise<void> {
        const { id } = schedule;
        const { conversationId } = runtime;

        if (runtime.now() < schedule.next) {
            return this.#resolveAgain(runtime, context);
        }

        if (!dueNow(schedule, runtime.now())) {
            return this.#passOwnerHeld(id, runtime, context);
        }

        // Keep the occurrence and its request id until session tools or the moved bot are back; Stop all skips repeats.
        if (this.#app.pausedAll || this.#needsHold(conversationId, schedule)) {
            return this.#hold(schedule, runtime, context);
        }

        if (schedule.program) {
            return this.#runProgram(schedule, runtime, context);
        }

        // A routine at its own spend cap holds: this time passes unsent, and raising the cap lets the next one go.
        const capped = this.#capped(conversationId, schedule);

        if (capped !== undefined) {
            return this.#passCap(id, capped, runtime, context);
        }

        if (schedule.script === true) {
            return this.#sendScript(schedule, runtime, context);
        }

        if (schedule.gate !== undefined) {
            return this.#sendGated(id, runtime, context);
        }

        return this.#sendUngated(id, schedule, runtime, context);
    }

    /** Archive at startup and hourly, independently of any routine's schedule or delivery mode. */
    startArchiving(): void {
        const sweep = () => {
            this.#archiveWork ??= archiveRoutineRuns(this.#app)
                .catch((error: unknown) => this.#app.log(`routine run archive: ${describe(error)}`))
                .finally(() => {
                    this.#archiveWork = undefined;
                });
        };

        sweep();
        this.#archiveTimer = setInterval(sweep, 3_600_000).unref();
        void this.#watchFinals().catch((error: unknown) =>
            this.#app.log(`routine last runs: ${describe(error)}`),
        );
    }

    async stopArchiving(): Promise<void> {
        clearInterval(this.#archiveTimer);
        await this.#archiveWork;
    }

    #finishAdmitted(schedule: Schedule, runtime: Runtime, context: Context) {
        const sent = schedule.sent;

        if (sent === undefined || schedule.script === true) {
            return undefined;
        }

        // The receipt and native admission commit together. Even a gate/delivery change must not change its
        // destination, turn it into a new send, or hide it behind new-send spend or provider checks.
        const { requestId, provider } = sent;

        if (requestId === sendingRequest(schedule, `g${String(schedule.gateTicks ?? 0)}`, true)) {
            return this.#finalizeGatedWake(schedule.id, requestId, provider, runtime, context);
        }

        if (requestId === sendingRequest(schedule, String(schedule.runs), false)) {
            return this.#finishSending(schedule.id, requestId, runtime, context, {
                chat: (sent.chat ?? runtime.conversationId) as ConversationId,
                stopped: undefined,
                sends: true,
                provider,
            });
        }

        return undefined;
    }

    /** Whether the main bot's session tools being off holds this schedule: in its own chat or the one it runs in. */
    #waits(home: ConversationId, schedule: Schedule): boolean {
        return (
            this.#waitsForMainBot(home) ||
            this.#waitsForMainBot(this.#targetForPolicy(home, schedule))
        );
    }

    #targetForPolicy(home: ConversationId, schedule: Schedule): ConversationId {
        // A missing reservation is an occurrence failure, not loss of the sender's access to the routine.
        if (schedule.perRun !== undefined || schedule.runAllocation !== undefined) {
            return home;
        }

        return runChatOf(this.#app, home, schedule);
    }

    /** Reuse the chat allocated for this occurrence, even if delivery settings changed meanwhile. */
    async #chatFor(
        runtime: Runtime,
        schedule: Schedule,
        requestId: string,
        context: Context,
    ): Promise<TickChat | { error: string }> {
        const home = runtime.conversationId;
        const allocation =
            schedule.runAllocation?.requestId === requestId ? schedule.runAllocation : undefined;
        const fresh = allocation !== undefined || schedule.perRun !== undefined;

        try {
            let chosen = runChatOf(this.#app, home, schedule);

            if (allocation !== undefined) {
                chosen = allocation.chat as unknown as ConversationId;
            } else if (fresh) {
                chosen = await startRunChat(this.#app, home, schedule, requestId, true);
            }

            let conversation = await runtime.conversation(chosen, context);

            if (!conversation && !fresh && chosen !== home) {
                conversation = await runtime.conversation(home, context);
            }

            return conversation
                ? { conversation, fresh, observed: schedule }
                : { error: "The chat for this run is gone." };
        } catch (error) {
            if (error instanceof HttpError) {
                return { error: error.message };
            }

            throw error;
        }
    }

    #runScript(home: ConversationId, schedule: Schedule, at: number, signal?: AbortSignal) {
        return runGate({
            ...this.gateCheckOptions(),
            name: schedule.gate!,
            state: (schedule.gateState ?? null) as GateState | null,
            event: { kind: "schedule", name: schedule.text, at },
            timeoutMs: this.gateTimeoutMs,
            limits: this.gateRunLimits(),
            ...(signal === undefined ? {} : { signal }),
            log: (line) => this.#app.log?.(`schedule ${String(home)}/${schedule.id}: ${line}`),
        });
    }

    #pushScript(
        delivered: Awaited<ReturnType<typeof commitScriptRun>>,
        gate: string,
        provenance: { home: ConversationId; scheduleId: string },
    ): void {
        const { ran, chat, name, push } = delivered;

        if (push === undefined) {
            return;
        }

        const sent =
            ran.outcome === "failed"
                ? this.#app.alerts.pushGateNotice(chat, gate, push)
                : this.#app.alerts.pushScriptOutput(chat, name, push, provenance);

        void sent.catch((error: unknown) => this.#app.log(`push failed: ${describe(error)}`));
    }

    async #allocateFreshScriptChat(
        home: ConversationId,
        schedule: Schedule,
        result: GateRun | undefined,
        requestId: string,
    ): Promise<ConversationId | undefined> {
        if (
            result === undefined ||
            schedule.perRun === undefined ||
            !willDeliverScript(schedule, result)
        ) {
            return undefined;
        }

        return startRunChat(this.#app, home, schedule, requestId, false, { passive: true });
    }

    async #deliverScriptInTx(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        result: GateRun,
        freshChat: ConversationId | undefined,
        meta: {
            now: number;
            requestId: string;
            runIn?: RoutineChat;
            manual?: true;
            replaces?: number;
        },
    ) {
        const directChat = await this.#admitPassiveDestination(
            tx,
            home,
            item,
            result,
            freshChat,
            meta.now,
        );
        const delivered = await commitScriptRun(
            tx,
            this.#app,
            home,
            item,
            result,
            meta.now,
            meta.runIn,
            directChat,
        );
        const replaced =
            meta.replaces !== undefined &&
            delivered.ran.outcome !== "failed" &&
            isUpcoming(item, meta.replaces) &&
            skippedAs(item, meta.replaces) === undefined
                ? meta.replaces
                : undefined;

        recordScriptHistory(item, delivered, {
            at: meta.now,
            requestId: meta.requestId,
            ...(meta.manual ? { now: true as const } : {}),
            replaced,
        });
        const dropped = await countScriptRun(
            tx,
            home,
            item,
            delivered.ran.outcome === "delivered",
            meta.now,
        );

        if (!dropped && replaced !== undefined) {
            addOwnerSkip(item, replaced);
        }

        return { delivered, dropped };
    }

    /**
     * A tick of a script-only routine. No model runs, so spend limits and quotas do not apply. The script runs again
     * after a crash before the commit; the note, state and tick are committed once, for the gate and tick it ran for.
     */
    async #sendScript(schedule: Schedule, runtime: Runtime, context: Context) {
        const home = runtime.conversationId;
        const { id } = schedule;
        const stopped = this.#barred(runChatOf(this.#app, home, schedule), schedule);

        if (stopped !== undefined) {
            const ticks = sendingRequest(schedule, `g${String(schedule.gateTicks ?? 0)}`);

            return this.#stopGated(id, stopped, ticks, runtime, context);
        }

        const lock = `${String(home)}/${id}`;

        if (this.#scripting.has(lock)) {
            return this.#deferGatedTick(id, "previous run still going", runtime, context);
        }

        const targetChat = runChatOf(this.#app, home, schedule);

        this.#scripting.set(lock, targetChat);
        this.#app.noteScriptBusyChanged(targetChat, true);

        try {
            await this.#runScriptTick(schedule, runtime, context);
        } finally {
            this.#scripting.delete(lock);
            this.#app.noteScriptBusyChanged(targetChat, false);
        }
    }

    async #runScriptTick(schedule: Schedule, runtime: Runtime, context: Context) {
        const home = runtime.conversationId;
        const { id } = schedule;
        const result = sameAttempt(await stored(runtime, id, context), schedule)
            ? await this.#runScript(home, schedule, runtime.now(), runtime.signal)
            : undefined;

        if (runtime.signal.aborted) {
            return;
        }

        const requestId = sendingRequest(schedule, `s${String(schedule.gateTicks ?? 0)}`);
        const freshChat = await this.#allocateFreshScriptChat(home, schedule, result, requestId);
        const tick = { result, requestId, freshChat };
        const receipt = await this.#commitScript(schedule, runtime, context, tick);

        if (receipt) {
            const { delivered, dropped, at } = receipt;

            if (delivered.noted === true && (!dropped || delivered.chat !== home)) {
                this.#app.noteScriptRunFinished(delivered.chat, delivered.ran, at);
            }

            this.#pushScript(delivered, schedule.gate!, { home, scheduleId: schedule.id });
        }
    }

    async #commitScript(schedule: Schedule, runtime: Runtime, ctx: Context, tick: ScriptTick) {
        const home = runtime.conversationId;
        const { result, requestId, freshChat } = tick;
        let receipt: ScriptReceipt | undefined;

        await runtime.commit(async (tx) => {
            receipt = undefined;
            const item = (await tx.doc(ScheduleDoc, home)).items[schedule.id];

            if (!item || item.ended !== undefined) {
                return finished;
            }

            const now = runtime.now();

            // Leave a paused time to the ordinary owner-hold path; never advance a moved time.
            if (!stillDue(item, schedule, now)) {
                return waiting;
            }

            if (result && sameAttempt(item, schedule)) {
                const meta = { now, requestId, runIn: schedule.runIn };
                const out = await this.#deliverScriptInTx(tx, home, item, result, freshChat, meta);

                receipt = { ...out, at: now };
            }

            if (receipt?.dropped || item.finished !== undefined || item.ended !== undefined) {
                return finished;
            }

            if (item.every !== undefined) {
                advanceDue(item, now);
            }

            return waiting;
        }, ctx);

        return receipt;
    }

    /** Run now on a script-only routine: runs the script and delivers, as a tick does, without moving its next time. */
    async #runScriptNow(
        home: ConversationId,
        schedule: Schedule,
        attempt: string,
        replaces?: number,
    ): Promise<ScriptOutcome> {
        const stopped = this.#barred(runChatOf(this.#app, home, schedule), schedule);

        if (stopped !== undefined) {
            throw new HttpError(409, `It cannot go out: ${stopped.why}.`);
        }

        const lock = `${String(home)}/${schedule.id}`;

        if (this.#scripting.has(lock)) {
            throw new HttpError(409, "This routine is running already.");
        }

        const targetChat = runChatOf(this.#app, home, schedule);

        this.#scripting.set(lock, targetChat);
        this.#app.noteScriptBusyChanged(targetChat, true);

        try {
            const row = (await this.list(home)).find((item) => item.id === schedule.id);
            const why =
                row?.ended === undefined
                    ? "The routine changed before its script ran."
                    : "This one-time routine already ran.";

            if (!sameAttempt(row, schedule)) {
                throw new HttpError(409, why);
            }

            const requestId = sendingRequest(schedule, `snow-${attempt}`);
            const prior = priorScriptOutcome(row, requestId);

            if (prior) {
                return prior;
            }

            const result = await this.#runScript(home, schedule, this.#app.now());

            const freshChat = await this.#allocateFreshScriptChat(
                home,
                schedule,
                result,
                requestId,
            );
            let deliveredAt = 0;
            let dropped = false;
            const delivered = await this.#app.harness.commit(async (tx) => {
                deliveredAt = 0;
                dropped = false;
                const item = (await tx.doc(ScheduleDoc, home)).items[schedule.id];

                if (!sameAttempt(item, schedule)) {
                    throw new HttpError(409, "The routine changed while its script ran.");
                }

                const now = this.#app.now();
                const out = await this.#deliverScriptInTx(tx, home, item, result, freshChat, {
                    now,
                    requestId,
                    runIn: schedule.runIn,
                    manual: true,
                    replaces,
                });

                deliveredAt = now;
                dropped = out.dropped;

                return out.delivered;
            }, context);

            if (delivered.noted === true && (!dropped || delivered.chat !== home)) {
                this.#app.noteScriptRunFinished(delivered.chat, delivered.ran, deliveredAt);
            }

            this.#pushScript(delivered, schedule.gate!, { home, scheduleId: schedule.id });

            return delivered.ran;
        } finally {
            this.#scripting.delete(lock);
            this.#app.noteScriptBusyChanged(targetChat, false);
        }
    }

    async #sendUngated(
        id: string,
        schedule: Schedule,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        const conversationId = runtime.conversationId;
        // Sent as the person who set it up, so it shows as theirs. Pi's own are sent as Pi's, but as the work of whom Pi
        // worked for when it set them up.
        const requestId = sendingRequest(schedule, String(schedule.runs));
        const scheduledChat = this.#targetForPolicy(conversationId, schedule);

        // Ordinary schedules written before the routine receipts still replay their native home submission.
        if (
            schedule.perRun === undefined &&
            schedule.runAllocation === undefined &&
            scheduledChat === conversationId &&
            (await this.#queued(runtime, conversationId, requestId, context, true))
        ) {
            return this.#finishSending(id, requestId, runtime, context, {
                chat: conversationId,
                stopped: undefined,
                sends: true,
            });
        }

        const stopped = this.#stopped(scheduledChat, schedule, conversationId);
        // Its cap reached while it got here: it holds, never cancelled.
        const capped = stopped === undefined ? undefined : this.#capped(conversationId, schedule);

        if (capped !== undefined) {
            return this.#passCap(id, capped, runtime, context);
        }

        if (stopped !== undefined) {
            return this.#finishSending(id, requestId, runtime, context, {
                chat: scheduledChat,
                stopped,
                sends: false,
            });
        }

        const previous = sendingRequest(schedule, String(schedule.runs - 1));
        const previousChat = sentChatOf(conversationId, schedule, previous) ?? conversationId;

        if (schedule.runs > 0 && (await this.#queued(runtime, previousChat, previous, context))) {
            return this.#skip(id, runtime, context);
        }

        const held = await this.#quotaHoldAt(conversationId, schedule, runtime.now(), context);

        if (held !== undefined) {
            return this.#finishSending(id, requestId, runtime, context, {
                chat: scheduledChat,
                stopped: undefined,
                sends: false,
            });
        }

        const chat = await this.#chatFor(runtime, schedule, requestId, context);

        if ("error" in chat) {
            return this.#refuseSending(id, chat.error, runtime, context);
        }

        const sending = await this.#admitDue(
            id,
            chat,
            withRoutineBudget(this.#app, conversationId, schedule.content),
            requestId,
            runtime,
            context,
            schedule.runIn,
        );

        if ("moved" in sending) {
            return this.#resolveAgain(runtime, context);
        }

        if ("error" in sending) {
            return this.#refuseSending(id, sending.error, runtime, context);
        }

        await this.#finishSending(id, requestId, runtime, context, {
            chat: chat.conversation.id,
            stopped: undefined,
            sends: true,
            provider: sending.provider,
        });
    }

    async #sendGated(id: string, runtime: Runtime, context: Context): Promise<void> {
        const prepared = await this.#prepareGatedTick(id, runtime, context);

        if (prepared.kind === "missing") {
            await runtime.commit(() => finished, context);

            return;
        }

        if (prepared.kind === "busy") {
            await this.#deferGatedTick(id, "previous turn running", runtime, context);

            return;
        }

        if (prepared.kind === "already-admitted") {
            await this.#finalizeGatedWake(id, prepared.requestId, undefined, runtime, context);

            return;
        }

        if (prepared.kind === "resume-wake") {
            await this.#admitGatedDecision(
                id,
                prepared.gate,
                prepared.requestId,
                prepared.decision,
                runtime,
                context,
            );

            return;
        }

        await this.#evaluateGatedTick(id, prepared, runtime, context);
    }

    async #prepareGatedTick(id: string, runtime: Runtime, context: Context) {
        const conversationId = runtime.conversationId;
        const now = runtime.now();

        return this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[id];

            if (item === undefined || item.gate === undefined || item.every === undefined) {
                return { kind: "missing" as const };
            }

            const key = String(item.gateTicks ?? 0);
            const requestId = sendingRequest(item, `g${key}`);
            const sentTo = sentChatOf(conversationId, item, requestId) ?? conversationId;
            const existingSub = await tx.submissionByRequest(sentTo, requestId);
            const decision =
                item.gateDecision?.key === key
                    ? (JSON.parse(JSON.stringify(item.gateDecision)) as GateDecision)
                    : undefined;

            if (existingSub !== undefined) {
                return { kind: "already-admitted" as const, requestId };
            }

            if (await gateTurnActive(tx, conversationId, item, now)) {
                return { kind: "busy" as const };
            }

            if (decision?.outcome === "wake") {
                return { kind: "resume-wake" as const, gate: item.gate, requestId, decision };
            }

            return {
                kind: "evaluate" as const,
                gate: item.gate,
                key,
                requestId,
                state:
                    item.gateState === undefined
                        ? null
                        : (JSON.parse(JSON.stringify(item.gateState)) as GateState),
                schedule: JSON.parse(JSON.stringify(item)) as Schedule,
            };
        }, context);
    }

    async #deferGatedTick(
        id: string,
        reason: string,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined || item.ended !== undefined) {
                return finished;
            }

            const now = runtime.now();

            item.gateLog = appendGateLog(item.gateLog, {
                at: now,
                outcome: "busy",
                reason,
            });

            // A one-time script routine has no next time: it tries again shortly.
            if (item.every === undefined) {
                item.next = now + this.holdMs;
            } else {
                advanceDue(item, now);
            }

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    async #evaluateGatedTick(
        id: string,
        step: {
            gate: string;
            key: string;
            requestId: string;
            state: GateState | null;
            schedule: Schedule;
        },
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        const stopped = this.#stopped(
            runChatOf(this.#app, runtime.conversationId, step.schedule),
            step.schedule,
            runtime.conversationId,
        );
        const capped =
            stopped === undefined ? undefined : this.#capped(runtime.conversationId, step.schedule);

        if (capped !== undefined) {
            return this.#passCap(id, capped, runtime, context);
        }

        if (stopped !== undefined) {
            return this.#stopGated(id, stopped, step.requestId, runtime, context);
        }

        const held = await this.#quotaHeld(
            runtime.conversationId,
            runtime.now(),
            step.schedule,
            context,
        );

        if (held !== undefined) {
            this.#app.log?.(
                `schedule ${id} held: its model's quota resets at ${new Date(held.until).toISOString()}`,
            );
            await this.#advanceGatedWithoutWake(id, runtime, context);

            return;
        }

        const result = await runGate({
            ...this.gateCheckOptions(),
            name: step.gate,
            state: step.state,
            event: { kind: "schedule", name: step.schedule.text, at: runtime.now() },
            timeoutMs: this.gateTimeoutMs,
            limits: this.gateRunLimits(),
            signal: runtime.signal,
            log: (line) => this.#app.log?.(line),
        });

        if (runtime.signal.aborted) {
            return;
        }

        if (result.outcome !== "woke") {
            await this.#finishGatedNonWake(id, step, result, runtime, context);

            return;
        }

        const decision = await this.#persistGatedWakeDecision(
            id,
            step.gate,
            step.key,
            step.requestId,
            step.schedule,
            result,
            runtime,
            context,
        );

        if (decision === undefined) {
            await this.#advanceGatedWithoutWake(id, runtime, context);

            return;
        }

        await this.#admitGatedDecision(id, step.gate, step.requestId, decision, runtime, context);
    }

    async #finishGatedNonWake(
        id: string,
        { gate, key, schedule }: { gate: string; key: string; schedule: Schedule },
        result: GateNonWake,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        let noted: ConversationId | undefined;

        await runtime.commit(async (tx) => {
            noted = undefined;
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined || item.every === undefined) {
                return finished;
            }

            const now = runtime.now();

            if (sameAttempt(item, schedule) && key === String(item.gateTicks ?? 0)) {
                if (result.outcome === "skipped") {
                    if (result.state !== undefined) {
                        item.gateState = result.state;
                    }

                    delete item.gateNoticeOpen;
                    item.gateLog = appendGateLog(item.gateLog, { at: now, outcome: "skipped" });
                    item.gateDecision = { key, outcome: "skip", phase: "admitted", at: now };
                } else {
                    item.gateLog = appendGateLog(item.gateLog, {
                        at: now,
                        outcome: "error",
                        reason: result.reason,
                    });
                    item.gateDecision = {
                        key,
                        outcome: "error",
                        reason: result.reason,
                        phase: "admitted",
                        at: now,
                    };

                    const home = runtime.conversationId;
                    let chat =
                        item.perRun === undefined
                            ? boundChat(this.#app, home, schedule.runIn)
                            : home;

                    if (await isDeletedInTx(tx, chat)) {
                        chat = runtime.conversationId;
                    }

                    if (!item.gateNoticeOpen && (await appendGateNotice(tx, chat, gate, result))) {
                        item.gateNoticeOpen = true;
                        noted = chat;
                    }
                }

                item.gateTicks = (item.gateTicks ?? 0) + 1;
            }

            advanceDue(item, now);

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);

        if (noted !== undefined && result.outcome === "error") {
            void this.#app.alerts
                .pushGateNotice(noted, gate, result.reason)
                .catch((error: unknown) => this.#app.log(`push failed: ${describe(error)}`));
        }
    }

    async #persistGatedWakeDecision(
        id: string,
        gate: string,
        key: string,
        requestId: string,
        schedule: Schedule,
        result: { context?: string; state?: GateState },
        runtime: Runtime,
        context: Context,
    ): Promise<GateDecision | undefined> {
        const now = runtime.now();

        return this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item?.gate !== gate || !sameAttempt(item, schedule)) {
                return undefined;
            }

            const decision: GateDecision = {
                key,
                outcome: "wake",
                ...(result.context === undefined ? {} : { context: result.context }),
                ...(result.state === undefined ? {} : { proposedState: result.state }),
                requestId,
                to: schedule.runIn ?? { kind: "chat", chat: Number(runtime.conversationId) },
                phase: "decided",
                at: now,
            };

            item.gateDecision = decision;

            delete item.gateNoticeOpen;

            return JSON.parse(JSON.stringify(decision)) as GateDecision;
        }, context);
    }

    async #admitGatedDecision(
        id: string,
        expectedGate: string,
        requestId: string,
        decision: GateDecision,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        const home = runtime.conversationId;
        const latest = await stored(runtime, id, context);

        if (latest === undefined || latest.every === undefined) {
            return runtime.commit(() => finished, context);
        }

        if (latest.gate !== expectedGate || latest.gateDecision?.requestId !== requestId) {
            return this.#resolveAgain(runtime, context);
        }

        if (this.#app.pausedAll || this.#needsHold(home, latest)) {
            return this.#hold(latest, runtime, context);
        }

        const bound =
            latest.perRun === undefined
                ? { ...latest, runIn: decision.to ?? latest.runIn }
                : latest;
        const stopped = this.#stopped(this.#targetForPolicy(home, bound), latest, home);
        const capped = stopped === undefined ? undefined : this.#capped(home, latest);

        if (capped !== undefined) {
            return this.#passCap(id, capped, runtime, context);
        }

        if (stopped !== undefined) {
            return this.#stopGated(id, stopped, requestId, runtime, context);
        }

        return this.#sendDecided(bound, decision, requestId, runtime, context);
    }

    async #sendDecided(
        bound: Schedule,
        decision: GateDecision,
        requestId: string,
        runtime: Runtime,
        context: Context,
    ) {
        const { id } = bound;
        const chat = await this.#chatFor(runtime, bound, requestId, context);

        if ("error" in chat) {
            return this.#refuseGatedSending(id, decision, chat.error, runtime, context);
        }

        const content = withRoutineBudget(
            this.#app,
            runtime.conversationId,
            await wakeContent(this.#app, chat.conversation.id, bound.content, decision.context),
        );
        const sending = await this.#admitDue(
            id,
            chat,
            content,
            requestId,
            runtime,
            context,
            bound.runIn,
            decision,
        );

        if ("moved" in sending) {
            return this.#resolveAgain(runtime, context);
        }

        if ("error" in sending) {
            return this.#refuseGatedSending(id, decision, sending.error, runtime, context);
        }

        await this.#finalizeGatedWake(id, requestId, sending.provider, runtime, context);
    }

    async #finalizeGatedWake(
        id: string,
        requestId: string,
        provider: string | undefined,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        const conversationId = runtime.conversationId;

        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[id];

            if (item === undefined || item.every === undefined) {
                return finished;
            }

            const now = runtime.now();

            delete item.admissionError;

            const sentTo = sentChatOf(conversationId, item, requestId) ?? conversationId;
            const elsewhere = sentTo === conversationId ? {} : { chat: Number(sentTo) };

            if (!item.history?.some((run) => run.requestId === requestId)) {
                remember(item, {
                    at: now,
                    requestId,
                    ...elsewhere,
                    ...(provider === undefined ? {} : { provider }),
                });
            }

            recordGateWake(item, { requestId, ...elsewhere, at: now });

            if (item.gatePending?.requestId === requestId) {
                await reconcileGatePending(tx, conversationId, item, now);
            }

            delete item.runAllocation;
            item.gateTicks = (item.gateTicks ?? 0) + 1;
            item.runs += 1;
            advanceDue(item, now);

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    async #stopGated(
        id: string,
        stopped: ScheduleStop,
        requestId: string,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        const conversationId = runtime.conversationId;

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = doc.items[id];

            if (item === undefined) {
                return finished;
            }

            const sentTo = sentChatOf(conversationId, item, requestId) ?? conversationId;

            if ((await tx.submissionByRequest(sentTo, requestId)) !== undefined) {
                return { status: "running", checkpoint: { phase: "wait" } } as const;
            }

            const activity = await tx.doc(ChatDoc, conversationId);

            return stopUnsent(doc.items, item, stopped, activity, runtime.now());
        }, context);
    }

    async #advanceGatedWithoutWake(id: string, runtime: Runtime, context: Context): Promise<void> {
        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined || item.every === undefined) {
                return finished;
            }

            delete item.gateDecision;
            delete item.runAllocation;
            delete item.capPass;
            advanceDue(item, runtime.now());

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    async #refuseGatedSending(
        id: string,
        decision: GateDecision,
        message: string,
        runtime: Runtime,
        context: Context,
    ): Promise<void> {
        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined || item.every === undefined) {
                return finished;
            }

            const current = item.gateDecision;

            if (
                current === undefined ||
                current.requestId !== decision.requestId ||
                current.at !== decision.at ||
                current.phase !== "decided"
            ) {
                return { status: "running", checkpoint: { phase: "wait" } } as const;
            }

            const now = runtime.now();

            item.admissionError = message;
            delete item.runAllocation;
            item.gateLog = appendGateLog(item.gateLog, {
                at: now,
                outcome: "error",
                reason: "admission failed",
            });
            delete item.gateDecision;
            item.gateTicks = (item.gateTicks ?? 0) + 1;
            advanceDue(item, now);

            return { status: "running", checkpoint: { phase: "wait" } } as const;
        }, context);
    }

    async #finishSending(
        id: string,
        requestId: string,
        runtime: Runtime,
        context: Context,
        {
            chat,
            stopped,
            sends,
            provider,
        }: {
            chat: ConversationId;
            stopped: ScheduleStop | undefined;
            sends: boolean;
            provider?: string;
        },
    ) {
        const conversationId = runtime.conversationId;

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = doc.items[id];

            if (item === undefined) {
                return finished;
            }

            // Run again after a crash, this phase may find a limit that the message it sent already crossed: the message
            // went out all the same, and the schedule goes on to its next time, where it is checked again.
            if (
                stopped !== undefined &&
                (await tx.submissionByRequest(chat, requestId)) === undefined
            ) {
                const activity = await tx.doc(ChatDoc, conversationId);

                return stopUnsent(doc.items, item, stopped, activity, runtime.now());
            }

            delete item.runAllocation;

            if (sends) {
                delete item.admissionError;
                remember(item, {
                    at: runtime.now(),
                    requestId,
                    ...(chat === conversationId ? {} : { chat: Number(chat) }),
                    ...(provider === undefined ? {} : { provider }),
                });
            }

            if (item.every === undefined) {
                // A one-time routine stays until its run is seen to end; one not sent tries again shortly.
                if (item.times === undefined) {
                    delete doc.items[id];

                    return finished;
                }

                if (sends) {
                    item.runs += 1;
                } else {
                    item.next = runtime.now() + this.holdMs;
                }

                return { status: "running", checkpoint: { phase: "wait" } };
            }

            item.runs += 1;
            advanceDue(item, runtime.now());

            return { status: "running", checkpoint: { phase: "wait" } };
        }, context);
    }

    #admitDueInput(tx: Tx, conversation: ConversationHandle, draft: InputSubmissionDraft) {
        const app = this.#app;

        return admitWithColdResume(tx, conversation, draft, {
            now: app.now(),
            idleMinutes: app.config.limit("coldResumeIdleMinutes"),
            minTokens: app.config.limit("coldResumeMinTokens"),
            excluded: app.isEvalConversation(conversation.id),
            deferred: app.config.deferredTools.includes(CHAT_SEARCH_TOOL),
        });
    }

    async #admitDue(
        id: string,
        target: TickChat,
        content: string,
        requestId: string,
        runtime: Runtime,
        context: Context,
        to: RoutineChat | undefined,
        decision?: GateDecision,
    ): Promise<TickAdmission> {
        const home = runtime.conversationId;
        const { fresh, observed } = target;
        const chat = target.conversation.id;
        const tick = { ...target, content, requestId, decision, to };
        let result: TickAdmission;

        try {
            await runtime.commit(async (tx) => {
                const item = (await tx.doc(ScheduleDoc, home)).items[id];

                // Rebuild edited prompts through the normal gate context and budget formatting path.
                result =
                    this.#canAdmitTick(item, requestId, decision, fresh, home, chat, to) &&
                    samePrompt(item, observed) &&
                    dueNow(item, runtime.now())
                        ? await this.#submitTick(tx, runtime, item, tick)
                        : { moved: true };
            }, context);
        } catch (error) {
            if (error instanceof HttpError || error instanceof StoredModelUnavailable) {
                return { error: error.message };
            }

            throw error;
        }

        return result!;
    }

    async #submitTick(
        tx: Tx,
        runtime: Runtime,
        item: Schedule,
        tick: PreparedTick,
    ): Promise<TickAdmission> {
        const home = runtime.conversationId;
        const { conversation, fresh, content, requestId, decision, to } = tick;
        const chat = conversation.id;

        if (decision && (await reconcileGatePending(tx, home, item, runtime.now())) === "active") {
            return { moved: true };
        }

        const provider = await this.#checkDestination(tx, home, item, chat, fresh);

        await this.#recordSent(tx, home, item, chat, requestId, to, provider);

        if (decision !== undefined) {
            recordGateWake(item, {
                requestId,
                at: runtime.now(),
                ...(chat === home ? {} : { chat: Number(chat) }),
            });
        }

        await this.#admitDueInput(tx, conversation, {
            type: "input",
            content,
            whenBusy: fresh ? "reject" : "followUp",
            requestId,
        });
        // Under its cap again: the next stretch at the cap is told anew.
        delete item.capPass;
        countRun(item, Number(chat), requestId, runtime.now(), this.holdMs);

        return { provider };
    }

    #canAdmitTick(
        item: Schedule | undefined,
        requestId: string,
        decision: GateDecision | undefined,
        fresh: boolean,
        home: ConversationId,
        chat: ConversationId,
        to: RoutineChat | undefined,
    ): item is Schedule {
        // Run now took its last time meanwhile: this one does not go out.
        if (item === undefined || item.ended !== undefined || runsUsed(item)) {
            return false;
        }

        if (decision !== undefined) {
            if (
                item.gateDecision?.requestId !== requestId ||
                item.gateDecision.phase !== "decided" ||
                item.gateDecision.at !== decision.at
            ) {
                return false;
            }
        } else if (
            item.gate !== undefined ||
            sendingRequest(item, String(item.runs)) !== requestId
        ) {
            return false;
        }

        if (fresh) {
            return (
                item.runAllocation?.requestId === requestId &&
                item.runAllocation.chat === Number(chat)
            );
        }

        return item.perRun === undefined && boundChat(this.#app, home, to) === chat;
    }

    async #checkDestination(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        chat: ConversationId,
        fresh: boolean,
    ) {
        const app = this.#app;

        await app.assertNotDeletedInTx(tx, chat);

        if (fresh) {
            await admitRunChat(app, tx, home, item, chat);
        }

        const stopped = this.#stopped(chat, item, home, fresh);

        if (stopped !== undefined) {
            throw new HttpError(409, `It cannot go out: ${stopped.why}.`);
        }

        // A routine's woken bot may settle its run quietly; a reminder to a person always answers.
        if (quietChat(app, chat, home, item.id)) {
            exposeTool(await tx.doc(AgentDoc, chat), SCHEDULES_EXTENSION, ROUTINE_QUIET_TOOL);
        }

        return (await app.commands.storedModelForAdmission(chat, tx))?.provider;
    }

    /**
     * Run the send phase again: where this goes, and whether it may, are worked out afresh. Through `wait`, which goes
     * straight back to `send` while the time is due: a phase that commits its own checkpoint again faults the task.
     */
    #resolveAgain(runtime: Runtime, context: Context) {
        return runtime.commit(
            () => ({ status: "running", checkpoint: { phase: "wait" } }) as const,
            context,
        );
    }

    /**
     * In the admission commit of a routine: where this sending goes, its own chat included, so a replay looks there even
     * when the routine was re-pointed since. Says once in its own chat when the chosen one stopped getting its runs.
     */
    async #recordSent(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        chat: ConversationId,
        requestId: string,
        to: RoutineChat | undefined,
        provider?: string,
    ): Promise<void> {
        const dedicated = this.#app.sessionMeta(home)?.routine === item.id;

        if (!dedicated && item.sent === undefined) {
            return;
        }

        const lost = to !== undefined && chat === home && to.chat !== Number(home);
        const told = item.sent?.fallback === true;

        item.sent = {
            requestId,
            ...(provider === undefined ? {} : { provider }),
            ...(chat === home ? {} : { chat: Number(chat) }),
            ...(lost ? { fallback: true as const } : {}),
        };

        if (lost && !told) {
            addActivity(
                await tx.doc(ChatDoc, home),
                SCHEDULER,
                `ran “${snippet(item.text, 60)}” here: the chosen chat is ${refusedChat(this.#app, to) ?? "unavailable"}.`,
                this.#app.now(),
            );
        }
    }

    async #refuseSending(id: string, message: string, runtime: Runtime, context: Context) {
        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id];

            if (item === undefined) {
                return finished;
            }

            item.admissionError = message;
            delete item.runAllocation;

            if (item.every === undefined) {
                // A one-time routine with a count waits, with its error shown, for Run now or a new time: its task
                // stays to count and settle that run (no retry loop, which would start a chat each time).
                if (item.times !== undefined) {
                    return { status: "running", checkpoint: { phase: "wait" } };
                }

                // Keep the routine for Run now, but don't retry a one-shot in a loop.
                return finished;
            }

            advanceDue(item, runtime.now());

            return { status: "running", checkpoint: { phase: "wait" } };
        }, context);
    }

    /**
     * What a sending's run failed with: the provider's words, when they were written, and by which provider (a wait it
     * names counts from then). Kept once the run is over.
     */
    async #runFailure(
        conversationId: ConversationId,
        scheduleId: string,
        run: ScheduleRun,
        context: Context,
    ): Promise<RunFailure | undefined> {
        const { over, failure } = await this.#app.harness.commit(async (tx) => {
            const submission = await tx.submissionByRequest(conversationId, run.requestId);

            // A run whose model failed ends unanswered, with the provider's words; or answered with them.
            if (submission?.status === "unanswered") {
                return {
                    over: true,
                    failure:
                        FAILED_RUN.has(submission.reason) && typeof submission.detail === "string"
                            ? { message: submission.detail, at: run.at }
                            : undefined,
                };
            }

            if (submission?.type !== "input" || submission.status !== "done") {
                return { over: submission?.status === "done", failure: undefined };
            }

            const answer = (await tx.entry(AssistantEntry, submission.answer))?.model?.[0] as
                AssistantMessage | undefined;

            return {
                over: true,
                failure:
                    answer?.stopReason === "error" && answer.errorMessage !== undefined
                        ? {
                              message: answer.errorMessage,
                              at: answer.timestamp ?? run.at,
                              provider: answer.provider,
                          }
                        : undefined,
            };
        }, context);

        if (over) {
            this.#lastFailure.set(scheduleId, { requestId: run.requestId, failure });
        }

        return failure;
    }

    /** When the quota the schedule's last run failed on resets, while that is still to come. */
    async #quotaHeld(
        conversationId: ConversationId,
        now: number,
        schedule: Schedule,
        context: Context,
    ): Promise<QuotaHold | undefined> {
        const last = schedule.history?.findLast(
            (run) => !run.program || run.program.delivery === "admitted",
        );

        if (last === undefined) {
            return undefined;
        }

        const known = this.#lastFailure.get(schedule.id);
        const failure =
            known?.requestId === last.requestId
                ? known.failure
                : await this.#runFailure(
                      (last.chat as ConversationId | undefined) ?? conversationId,
                      schedule.id,
                      last,
                      context,
                  );

        if (failure === undefined) {
            return undefined;
        }

        // A quota is its provider's: a session moved to another since runs. A failure that left no answer names none,
        // so the provider the session had when it was sent.
        const provider = failure.provider ?? last.provider;

        if (provider !== undefined) {
            const current = await this.#sendingProvider(conversationId, schedule);

            if (current !== undefined && current !== provider) {
                return undefined;
            }
        }

        const reset = quotaReset(failure.message, failure.at);

        return reset !== undefined && reset > now ? { until: reset, provider } : undefined;
    }

    async #sendingProvider(home: ConversationId, schedule: Schedule): Promise<string | undefined> {
        const pin = routineSelector(schedule)?.model;

        if (pin !== undefined) {
            return pin.slice(0, pin.indexOf("/"));
        }

        const allocated = schedule.runAllocation?.chat as ConversationId | undefined;
        const chat = allocated ?? runChatOf(this.#app, home, schedule);

        return (await this.#app.agentState(chat))?.model?.provider;
    }

    async #quotaHoldAt(home: ConversationId, schedule: Schedule, now: number, context: Context) {
        if (schedule.every === undefined) {
            return undefined;
        }

        const held = await this.#quotaHeld(home, now, schedule, context);

        if (held !== undefined) {
            this.#app.log(
                `schedule ${schedule.id} held: its model's quota resets at ${new Date(held.until).toISOString()}`,
            );
        }

        return held;
    }

    /** What provider and reset time a repeating schedule's next tick would wait for. */
    quotaHold(conversationId: ConversationId, schedule: Schedule): Promise<QuotaHold | undefined> {
        return schedule.every === undefined
            ? Promise.resolve(undefined)
            : this.#quotaHeld(conversationId, this.#app.now(), schedule, context);
    }

    /**
     * Whether the message sent with `requestId` waits in the conversation's queue, not yet taken into a run. `any`: whether
     * it was sent at all, in any state.
     */
    async #queued(
        runtime: Runtime,
        conversationId: ConversationId,
        requestId: string,
        context: Context,
        any = false,
    ): Promise<boolean> {
        const record = await this.#app.harness.commit(
            (tx) => tx.submissionByRequest(conversationId, requestId),
            context,
        );

        return record !== undefined && (any || record.status === "queued");
    }

    /** Keep the queued message's request id so the next check finds it. */
    async #skip(id: string, runtime: Runtime, context: Context): Promise<void> {
        const conversationId = runtime.conversationId;
        const queued = { who: SCHEDULER, why: STILL_QUEUED, skips: true };

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = doc.items[id];

            if (item === undefined) {
                return finished;
            }

            const chat = await tx.doc(ChatDoc, conversationId);

            return stopUnsent(doc.items, item, queued, chat, runtime.now());
        }, context);
        this.#app.log?.(
            `Schedule ${id} in session ${String(conversationId)} skipped a time: ${STILL_QUEUED}.`,
        );
    }

    /** Whether a conversation is the main bot's while its person cannot have it (the session tools are off). */
    /** Whether the owner paused this routine when moving its bot to Host (`nadi/bots/bot-move.ts`). */
    #pausedByMove(conversationId: ConversationId, id: string): boolean {
        return this.#app.bots.pausedRoute({ routine: `${String(conversationId)}/${id}` });
    }

    #waitsForMainBot(conversationId: ConversationId): boolean {
        const app = this.#app;
        const original = app.ownerOpenedOmAnchor(conversationId) ?? conversationId;
        const userId = app.sessionTools.ownerOf(original);

        if (userId === undefined) {
            return false;
        }

        const person = app.config.userById(userId);

        return person === undefined || !app.sessionTools.available(person);
    }

    /**
     * Why a schedule may not go out anymore, and who set it up: the person it is for can no longer steer where it runs,
     * or a spend limit is reached there or in its own chat. Undefined when it may go out.
     */
    #stopped(
        conversationId: ConversationId,
        schedule: Schedule,
        home: ConversationId,
        fresh = false,
    ): ScheduleStop | undefined {
        const barred = this.#barred(fresh ? home : conversationId, schedule);

        if (barred !== undefined) {
            return barred;
        }

        const { who, userId } = this.#sender(schedule);
        const why =
            this.#app.spend.heldBack(conversationId, userId) ??
            (home === conversationId ? undefined : this.#app.spend.heldBack(home, userId)) ??
            this.#app.spend.routineHeldBack(home);

        return why === undefined ? undefined : { who, why, skips: schedule.every !== undefined };
    }

    /** Who the chat names for a schedule: the person who set it, or Pi, which set it for one. */
    #sender(schedule: Schedule) {
        const userId = schedule.by ?? schedule.requestedBy;
        const pi = { id: "pi", name: "Pi" };

        if (userId === undefined) {
            return { who: pi, userId, person: undefined, named: pi };
        }

        const person = this.#app.config.userById(userId);
        // Someone removed since is named as the message names them.
        const named = person ?? {
            id: userId,
            name: FROM_PREFIX.exec(schedule.content)?.[1] ?? "Someone",
        };

        return { who: schedule.by === undefined ? pi : named, userId, person, named };
    }

    /** The permission half of `#stopped`, which also holds for a script-only routine: it spends nothing. */
    #barred(conversationId: ConversationId, schedule: Schedule): ScheduleStop | undefined {
        const app = this.#app;
        const { who, userId, person, named } = this.#sender(schedule);

        if (userId === undefined) {
            return undefined;
        }

        if (
            person === undefined ||
            person.role === "viewer" ||
            !app.canSee(person, conversationId)
        ) {
            return {
                who,
                why: `${schedule.by === undefined ? named.name : "they"} can no longer steer here`,
            };
        }

        return undefined;
    }

    /** Why a schedule would not go out now, were it its time: a spend limit, or nobody left to steer. */
    held(conversationId: ConversationId, schedule: Schedule): string | undefined {
        return this.holdStatus(conversationId, schedule).held;
    }

    holdStatus(
        conversationId: ConversationId,
        schedule: Schedule,
    ): { held?: string; skips?: true } {
        if (schedule.ended !== undefined) {
            return {};
        }

        const chat = runChatOf(this.#app, conversationId, schedule);
        const stopped =
            schedule.script === true || schedule.program
                ? this.#barred(chat, schedule)
                : this.#stopped(chat, schedule, conversationId);

        const held = stopped?.why ?? schedule.admissionError;

        if (held === undefined) {
            return {};
        }

        return stopped?.skips ? { held, skips: true } : { held };
    }

    /** whether a schedule of the main bot's waits for the session tools to be back, rather than going out at its time. */
    waits(conversationId: ConversationId, schedule?: Schedule): boolean {
        if (schedule === undefined) {
            return this.#waitsForMainBot(conversationId);
        }

        return schedule.ended === undefined && this.#waits(conversationId, schedule);
    }

    /** Whether schedules run now: their extension is on. */
    get running(): boolean {
        return this.#app.loader.extensionNames().includes(SCHEDULES_EXTENSION);
    }

    /** Set up a message to Pi. Throws an HttpError a person can act on when the time or the message will not do. */
    async add(
        conversationId: ConversationId,
        request: ScheduleRequest,
        toolSource?: ConversationId,
    ): Promise<Schedule> {
        const app = this.#app;

        if (!this.running) {
            throw new HttpError(409, "Schedules are turned off in Extensions.");
        }

        // A subagent's would show in no session's list.
        if (app.sessionMeta(conversationId) === undefined) {
            throw new HttpError(400, "Only sessions can have scheduled messages.");
        }

        const { text, next, every, zone } = parseScheduleMessage(
            request,
            app.now(),
            app.config.limit("scheduledTextChars"),
        );

        this.#validateScheduleGate(request, every !== undefined);

        const by = request.by;
        const content =
            by === undefined
                ? `${SCHEDULED_PREFIX}${text}`
                : app.commands.messageText(by, `${SCHEDULED_PREFIX}${text}`);

        return app.harness.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const same =
                request.key === undefined
                    ? undefined
                    : Object.values(doc.items).find((item) => item.key === request.key);

            if (same !== undefined) {
                return JSON.parse(JSON.stringify(same)) as Schedule;
            }

            if (Object.keys(doc.items).length >= MAX_SCHEDULES) {
                throw new HttpError(
                    409,
                    `A session can have ${MAX_SCHEDULES} scheduled messages at most.`,
                );
            }

            let id = randomUUID().slice(0, 6);

            while (Object.hasOwn(doc.items, id)) {
                id = randomUUID().slice(0, 6);
            }

            await this.#assertScheduleTarget(tx, conversationId);
            const externalRelay =
                toolSource !== undefined && (await hasExternalEventInput(tx, toolSource));
            const taskId = await tx.createTask(
                this.task,
                { scheduleId: id },
                { ownership: { kind: "conversation" }, background: true, conversationId },
            );
            const schedule: Schedule = {
                id,
                text,
                content,
                next,
                ...(every === undefined ? {} : { every }),
                zone,
                ...(by === undefined ? {} : { by: by.id }),
                ...(by !== undefined || request.requestedBy === undefined
                    ? {}
                    : { requestedBy: request.requestedBy }),
                ...(externalRelay ? { externalRelay: true } : {}),
                createdAt: app.now(),
                runs: 0,
                taskId,
                ...(request.key === undefined ? {} : { key: request.key }),
                ...(request.gate === undefined ? {} : { gate: request.gate }),
            };

            doc.items[id] = schedule;

            return schedule;
        }, context);
    }

    async #assertScheduleTarget(tx: Tx, conversationId: ConversationId): Promise<void> {
        await this.#app.assertNotDeletedInTx(tx, conversationId);
        await assertNoPendingOmPlacementInTx(this.#app, tx, conversationId);
    }

    #validateScheduleGate(request: ScheduleRequest, repeats: boolean): void {
        if (request.gate === undefined) {
            return;
        }

        if (request.by === undefined) {
            throw new HttpError(403, "Only the owner can attach a gate.");
        }

        if (!repeats) {
            throw new HttpError(400, "Only repeating schedules can use a gate in the pilot.");
        }

        validateGate(request.gate, this.gateCheckOptions());
    }

    /** Gate check paths/workspace boundaries for this app instance. */
    gateRunLimits() {
        return gateLimits((key) => this.#app.config.limit(key));
    }

    gateCheckOptions() {
        return {
            dataDir: this.#app.dataDir,
            vault: this.#app.secretVault,
            forbiddenRoots: forbiddenGateRoots(this.#app),
            claims: (path: string) => this.#app.claims(path),
        };
    }

    /** Owner-only: attach, replace or detach a gate script on a repeating schedule. */
    async setGate(
        conversationId: ConversationId,
        scheduleId: string,
        gate: string | null,
    ): Promise<Schedule> {
        const validated = gate === null ? null : validateGate(gate, this.gateCheckOptions());

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = Object.hasOwn(doc.items, scheduleId) ? doc.items[scheduleId] : undefined;

            if (item === undefined) {
                throw new HttpError(404, "No such scheduled message");
            }

            const now = this.#app.now();

            // Ended, or its last run is going: a gate change would touch that run's wake.
            requireNotEnded(item);

            legacyOnly(item);

            if (validated === null) {
                if (item.script === true) {
                    throw new HttpError(
                        400,
                        "A script-only routine needs its script: choose another, or stop the routine.",
                    );
                }

                if (item.gate !== undefined) {
                    await recoverGateWake(tx, conversationId, item, now);
                    await preservePendingOnGateChange(tx, conversationId, item, now);
                    item.gateRevision = (item.gateRevision ?? 0) + 1;
                    delete item.runAllocation;
                }

                delete item.gate;
                delete item.gateState;
                delete item.gateDecision;
                delete item.gateNoticeOpen;

                return JSON.parse(JSON.stringify(item)) as Schedule;
            }

            if (item.every === undefined && item.script !== true) {
                throw new HttpError(400, "Only repeating schedules can use a gate in the pilot.");
            }

            if (item.gate !== validated) {
                await recoverGateWake(tx, conversationId, item, now);
                await preservePendingOnGateChange(tx, conversationId, item, now);
                item.gateRevision = (item.gateRevision ?? 0) + 1;
                delete item.runAllocation;
                item.gate = validated;
                delete item.gateState;
                delete item.gateDecision;
                delete item.gateNoticeOpen;
            }

            return JSON.parse(JSON.stringify(item)) as Schedule;
        }, context);
    }

    /**
     * Change where a routine runs, from its next run: another chat, or null for its own. Only routines can: they are
     * the schedules whose sendings are looked up in other chats (`#homesOf`).
     */
    async setRunIn(
        conversationId: ConversationId,
        scheduleId: string,
        raw: unknown,
        { ownerChose = false }: { ownerChose?: boolean } = {},
    ): Promise<Schedule> {
        const chosen = parseRunIn(this.#app, raw);
        const chat = chosen === Number(conversationId) ? undefined : chosen;

        return this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = Object.hasOwn(doc.items, scheduleId) ? doc.items[scheduleId] : undefined;

            if (item === undefined) {
                throw new HttpError(404, "No such scheduled message");
            }

            if (this.#app.sessionMeta(conversationId)?.routine !== scheduleId) {
                throw new HttpError(400, "Only a routine can run in another chat.");
            }

            requireNotEnded(item);

            if (chat !== undefined) {
                await this.#app.assertNotDeletedInTx(tx, chat as unknown as ConversationId);

                if (
                    item.program !== undefined &&
                    !(await validateProgramChat(
                        this.#app,
                        tx,
                        item.program,
                        chat as unknown as ConversationId,
                    ))
                ) {
                    throw new HttpError(
                        400,
                        "A program routine can only run in a private chat of the same bot.",
                    );
                }
            }

            if (item.modelChoice !== undefined) {
                throw new HttpError(409, "Reset its model choice before changing its chat.");
            }

            const next = chat === undefined ? undefined : chosenChat(this.#app, chat, ownerChose);

            if (item.perRun !== undefined || JSON.stringify(item.runIn) !== JSON.stringify(next)) {
                delete item.perRun;
                // A failure still going on is told again, in the new chat.
                delete item.gateNoticeOpen;

                if (next === undefined) {
                    delete item.runIn;
                } else {
                    item.runIn = next;
                    item.deliver = [{ kind: "here" }];
                }
            }

            return JSON.parse(JSON.stringify(item)) as Schedule;
        }, context);
    }

    /**
     * Switch a model routine to a fresh chat per run, from its next run. The exact model and thinking of the chat it ran
     * in until now (its chosen destination, else its own) are stored on the routine and pinned on every new run chat.
     * Schedule, text, next time and gate state stay as they are; a run in flight finishes in its original chat.
     */
    async configureRun(
        home: ConversationId,
        scheduleId: string,
        { fresh, modelChoice }: { fresh: boolean; modelChoice?: RoutineModel | null } = {
            fresh: true,
        },
    ): Promise<Schedule> {
        const app = this.#app;

        return this.#ownerChange(home, scheduleId, async (item, tx) => {
            await app.assertNotDeletedInTx(tx, home);

            if (app.sessionMeta(home)?.routine !== scheduleId) {
                throw new HttpError(400, "Only a routine can configure its delivery.");
            }

            if (item.script) {
                if (modelChoice !== undefined) {
                    throw new HttpError(400, "A script-only routine does not use a model.");
                }

                if (fresh) {
                    item.perRun = { passive: true };
                    delete item.runIn;
                }

                return;
            }

            if (modelChoice !== undefined && item.runAllocation) {
                throw new HttpError(409, "Wait until the allocated run ends to change its model.");
            }

            validateRoutineModel(app, modelChoice ?? undefined, fresh || item.perRun !== undefined);

            if (fresh) {
                item.perRun ??= await routineModelPin(app, tx, runChatOf(app, home, item));
                delete item.runIn;
            }

            if (modelChoice === null) {
                delete item.modelChoice;
            } else if (modelChoice) {
                item.modelChoice = modelChoice;
            }
        });
    }

    /** Owner: pause a repeat (its due times pass without sending) or resume it from its next time. */
    async setPaused(conversationId: ConversationId, scheduleId: string, paused: boolean) {
        return this.#ownerChange(conversationId, scheduleId, (item) => {
            if (!item.program?.trigger && item.every === undefined) {
                throw new HttpError(400, "Only a repeating routine can be paused.");
            }

            if (!paused) {
                delete item.paused;
            } else if (item.paused === undefined) {
                item.paused = { at: this.#app.now() };
            }
        });
    }

    /** Owner: skip one of a repeat's next times, or undo that skip. */
    async setSkip(conversationId: ConversationId, scheduleId: string, at: number, skip: boolean) {
        return this.#ownerChange(conversationId, scheduleId, (item) => {
            if (!skip) {
                removeOwnerSkip(item, at);
            } else if (skippedAs(item, at) === undefined) {
                requireReplaceable(item, at, this.#app.now());
                addOwnerSkip(item, at);
            }
        });
    }

    async #ownerChange(
        conversationId: ConversationId,
        scheduleId: string,
        change: (item: Schedule, tx: Tx) => void | Promise<void>,
    ): Promise<Schedule> {
        if (!this.running) {
            throw new HttpError(409, "Schedules are turned off in Extensions.");
        }

        return this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];

            if (item === undefined) {
                throw new HttpError(404, "No such scheduled message");
            }

            requireNotEnded(item);

            if (item.programAttempt) {
                throw new HttpError(409, "Program running");
            }

            await change(item, tx);

            return JSON.parse(JSON.stringify(item)) as Schedule;
        }, context);
    }

    /**
     * Owner, inside a commit that has written nothing yet: move when a schedule goes out. Its sleeping task is woken first
     * (a signal must come before the commit's writes), so it sleeps again for the new time instead of the old.
     */
    async moveTimeInTx(tx: Tx, item: Schedule, when: { next: number; every?: Repeat }) {
        await this.#wakeSleepInTx(tx, item);
        forgetUndecidedTime(item);
        item.next = when.next;
        // A one-time routine that could not go tries at its new time.
        delete item.admissionError;

        if (when.every === undefined) {
            delete item.every;
            delete item.paused;
            delete item.ownerSkips;
        } else {
            item.every = when.every;
            // Skips of times the new repeat still has stay; the others go.
            const kept = item.ownerSkips?.filter((at) => isUpcoming(item, at)) ?? [];

            if (kept.length === 0) {
                delete item.ownerSkips;
            } else {
                item.ownerSkips = kept;
            }
        }
    }

    /** Stop a schedule: it sends nothing more. Returns it; undefined when there is no such schedule. */
    async cancel(
        conversationId: ConversationId,
        scheduleId: string,
        options?: { fromTool?: boolean },
    ): Promise<Schedule | undefined> {
        const schedule = (await this.list(conversationId)).find((item) => item.id === scheduleId);

        if (schedule === undefined) {
            return undefined;
        }

        if (options?.fromTool === true && (schedule.gate !== undefined || schedule.program)) {
            throw new HttpError(403, "Only the owner can cancel a gated schedule.");
        }

        if (schedule.program) {
            await this.#app.harness.commit(async (tx) => {
                const { items } = await tx.doc(ScheduleDoc, conversationId);
                const item = items[scheduleId];

                if (
                    !item?.program ||
                    item.programAttempt ||
                    (await gateTurnActive(tx, conversationId, item, this.#app.now()))
                ) {
                    throw new HttpError(409, "Program changed or running");
                }

                await removeRoutine(tx, conversationId, scheduleId);
            }, context);
        }

        this.#lastFailure.delete(scheduleId);
        // The task's abort removes the schedule; one already gone (or never run) is removed here.
        await this.#app.harness.abortTask(schedule.taskId, context).catch(() => undefined);
        await this.#app.harness.commit(async (tx) => {
            delete (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];
        }, context);

        return schedule;
    }

    /**
     * Send a schedule's message now, without moving its next time: as it would go out at its time, from whoever set it
     * up, and only when it may go out at all. Undefined when there is no such schedule; throws an HttpError a person can
     * act on when it may not go out. The caller checks that whoever asks may steer the session.
     */
    async runNow(
        conversationId: ConversationId,
        scheduleId: string,
        options?: RunNowOptions,
    ): Promise<(Schedule & { ran?: ScriptOutcome; refreshStatus?: RefreshStatus }) | undefined> {
        const schedule = (await this.list(conversationId)).find((item) => item.id === scheduleId);

        if (schedule === undefined) {
            return undefined;
        }

        if (schedule.program) {
            return this.#queueProgram(conversationId, schedule, options);
        }

        if (options?.radar) {
            return undefined;
        }

        const { owner, replaces, attempt = randomUUID() } = options ?? {};

        if (replaces !== undefined) {
            if (owner !== true) {
                throw new HttpError(
                    403,
                    "Only the owner can run a routine instead of its next time.",
                );
            }

            // Successful early runs already consumed their time, so replay before checking it.
            const key = schedule.script ? `snow-${attempt}` : `now-${attempt}`;
            const requestId = sendingRequest(schedule, key);
            const prior = schedule.history?.find((run) => run.requestId === requestId);

            if (prior?.replaced === replaces) {
                return schedule.script
                    ? { ...schedule, ran: priorScriptOutcome(schedule, requestId) }
                    : schedule;
            }

            requireReplaceable(schedule, replaces, this.#app.now());
        }

        return this.#runManual(conversationId, schedule, attempt, owner, replaces);
    }

    async #runManual(
        conversationId: ConversationId,
        schedule: Schedule,
        attempt: string,
        owner?: boolean,
        replaces?: number,
    ) {
        if (schedule.gate !== undefined && owner !== true) {
            throw new HttpError(403, "Only the owner can run a gated schedule.");
        }

        if (schedule.gate !== undefined || schedule.gatePending !== undefined) {
            await this.#ensureManualGateIdle(conversationId, schedule.id);
        }

        this.#requireRunnable(conversationId, schedule);

        if (schedule.script === true) {
            const ran = await this.#runScriptNow(conversationId, schedule, attempt, replaces);

            return { ...schedule, ran };
        }

        const app = this.#app;
        const target = runChatOf(app, conversationId, schedule);
        const stopped = this.#stopped(target, schedule, conversationId);

        if (stopped !== undefined) {
            throw new HttpError(409, `It cannot go out: ${stopped.why}.`);
        }

        const fresh = schedule.perRun !== undefined;
        const requestId = sendingRequest(schedule, `now-${attempt}`);
        const chat = fresh ? await startRunChat(app, conversationId, schedule, requestId) : target;
        const conversation = await app.conversation(chat);

        await this.#admitManual(conversationId, schedule, conversation, requestId, fresh, replaces);

        return schedule;
    }

    // Posts, manual and early runs signal one durable scheduler. Only its send phase evaluates.
    async queuePost(tx: Tx, hook: Hook, key: string, payload: string, at: number) {
        const home = hook.target as ConversationId;
        const item = (await tx.doc(ScheduleDoc, home)).items[hook.program!.schedule];
        const spec = item?.program;

        if (
            !item ||
            !spec?.trigger ||
            spec.id !== hook.id ||
            spec.version !== hook.program!.version ||
            (spec.trigger === "github") !== hook.signed ||
            hook.by !== item.by ||
            this.#app.sessionMeta(home)?.routine !== item.id
        ) {
            throw new HttpError(409, "Webhook program changed.");
        }

        if (
            !this.#privateProgram(home, item) ||
            item.programAttempt ||
            (await isDeletedInTx(tx, home)) ||
            (await gateTurnActive(tx, home, item, at))
        ) {
            throw new HttpError(503, "Program busy or unavailable.");
        }

        this.#requireRunnable(home, item);
        await this.#wakeSleepInTx(tx, item);
        item.programPayload = payload;
        item.programAttempt = { at, requestId: sendingRequest(item, key, true) };
    }

    async #queueProgram(home: ConversationId, schedule: Schedule, options?: RunNowOptions) {
        if (schedule.program?.trigger) {
            throw new HttpError(409, "Only webhook posts trigger this program.");
        }

        if (!options?.owner) {
            throw new HttpError(403, "Only the owner can run a program");
        }

        const app = this.#app;
        const requestId = sendingRequest(
            schedule,
            "program-" + (options.attempt ?? randomUUID()),
            true,
        );

        const refreshStatus = await app.harness.commit(async (tx): Promise<RefreshStatus> => {
            const item = (await tx.doc(ScheduleDoc, home)).items[schedule.id];

            if (!item?.program || item.program.version !== schedule.program?.version) {
                throw new HttpError(409, "Program changed");
            }

            const status = await this.#programStatus(tx, home, item, requestId, options.radar);

            if (status) {
                return status;
            }

            if (options.radar) {
                const cards = await refreshCards(tx, app, home, item, options.radar);

                if (!cards.length || refreshTarget(requestId) !== options.radar) {
                    return "failed";
                }
            }

            const at = app.now();
            const replaced = options.replaces;

            if (replaced !== undefined) {
                requireReplaceable(item, replaced, at);
                addOwnerSkip(item, replaced);
            }

            await this.#wakeSleepInTx(tx, item);
            item.programAttempt = {
                requestId,
                at,
                now: true,
                ...(replaced === undefined ? {} : { replaced }),
            };

            return "queued";
        }, context);

        return options.radar ? { ...schedule, refreshStatus } : schedule;
    }

    async #programStatus(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        requestId: string,
        radar?: string,
    ): Promise<RefreshStatus | undefined> {
        if (radar && item.paused) {
            return "paused";
        }

        const prior = item.history?.find((r) => r.requestId === requestId);

        if (prior) {
            return prior.program?.delivery === "failed" ? "failed" : "queued";
        }

        if (item.programAttempt?.requestId === requestId) {
            return "running";
        }

        this.#requireRunnable(home, item);
        const now = this.#app.now();

        if (
            item.paused ||
            item.programAttempt ||
            item.next <= now ||
            (await gateTurnActive(tx, home, item, now))
        ) {
            if (radar) {
                return "running";
            }

            throw new HttpError(409, "Program paused, already due or running");
        }
    }

    async #runProgram(schedule: Schedule, runtime: Runtime, ctx: Context) {
        const home = runtime.conversationId;
        let current: Schedule | undefined;

        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[schedule.id];

            if (!item?.program) {
                return finished;
            }

            const now = runtime.now();

            if (!item.programAttempt && !dueNow(item, now)) {
                return waiting;
            }

            if (await gateTurnActive(tx, home, item, now)) {
                passDueTime(item, now);

                return waiting;
            }

            item.programAttempt ??= {
                at: item.next,
                requestId: sendingRequest(item, "program-" + randomUUID(), true),
            };
            current = JSON.parse(JSON.stringify(item)) as Schedule;

            return undefined;
        }, ctx);

        if (!current) {
            return;
        }

        const observed = await this.#observe(current, current.programAttempt!, runtime, ctx);
        const latest = await stored(runtime, schedule.id, ctx);

        if (!latest?.programAttempt || runtime.signal.aborted) {
            return;
        }

        const run = latest.programAttempt;
        const result = latest.programPlan?.decision ?? observed;

        if (run.actions?.some((a) => a.status !== "confirmed" && a.status !== "previous")) {
            return this.#holdActions(runtime, schedule.id, "action", ctx);
        }

        try {
            if (result.kind === "wake") {
                return await this.#wakeProgram(latest, run, result, runtime, ctx);
            }

            return await this.#finishProgram(latest, run, result, runtime, ctx);
        } catch (error) {
            if (runtime.signal.aborted) {
                return;
            }

            if (latest.programPlan) {
                return this.#holdActions(runtime, schedule.id, "delivery", ctx);
            }

            if (result.kind !== "wake") {
                throw error;
            }

            return this.#finishProgram(latest, run, result, runtime, ctx);
        }
    }

    #holdActions(runtime: Runtime, id: string, hold: "delivery" | "action", ctx: Context) {
        return runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, runtime.conversationId)).items[id]!;
            const plan = item.programPlan!;

            plan.hold = hold;
            item.programAttempt!.program = {
                revision: item.program!.revision,
                decision: plan.decision.kind,
                reason: plan.decision.reason,
                delivery: "failed",
            };

            return waiting;
        }, ctx);
    }

    async resolveActions(home: ConversationId, id: string, request: unknown, mode: unknown) {
        await this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[id];
            const plan = item?.programPlan;
            const run = item?.programAttempt;

            if (!item || !plan?.hold || !run || run.requestId !== request) {
                throw new HttpError(409, "Run changed");
            }

            await this.#wakeSleepInTx(tx, item);

            if (mode === "retry" && plan.hold === "delivery") {
                delete plan.hold;

                return;
            }

            if (mode !== "close") {
                throw new HttpError(409, "Check the action outside Nadi first.");
            }

            remember(item, JSON.parse(JSON.stringify(run)));
            delete item.programAttempt;
            delete item.programPlan;
            delete item.programPayload;
            const now = this.#app.now();

            if (endsAfterRun(item)) {
                item.ended = { at: now, outcome: "failed" };
            }

            advanceDue(item, now);
        }, context);
    }

    #privateProgram(home: ConversationId, item: Schedule) {
        const owner = ownerOf(this.#app);
        const spec = item.program!;
        const meta = this.#app.sessionMeta(home);

        return (
            !!owner &&
            owner.id === item.by &&
            !item.paused &&
            this.running &&
            (!spec.trigger ||
                (this.#app.hooks.running && !this.#app.bots.pausedRoute({ hook: spec.id }))) &&
            meta?.profileSession?.anchor === spec.anchor &&
            !meta.archived &&
            this.#app.isOwnerPrivateSession(owner, item.program!.anchor as ConversationId) &&
            this.#app.isOwnerPrivateSession(owner, home) &&
            !this.#pausedByMove(home, item.id)
        );
    }

    async #observe(
        item: Schedule,
        run: ScheduleRun,
        runtime: Runtime,
        ctx: Context,
    ): Promise<ProgramDecision> {
        const home = runtime.conversationId;
        const spec = item.program!;
        const app = this.#app;
        const error = {
            kind: "error",
            reason: "Program source, authorization or execution unavailable",
        } as const;

        if (item.programPlan) {
            await app.harness.waitForTask(item.programPlan.root, ctx);

            return item.programPlan.decision;
        }

        if (!this.#privateProgram(home, item)) {
            return error;
        }

        try {
            const { id: observer, taskId } = await startProgram(
                app,
                spec.anchor as ConversationId,
                {
                    target: { home: Number(home), schedule: item.id },
                    program: spec.id,
                    revision: spec.revision,
                    occurrence: run.requestId,
                    source: programSource(app, spec),
                    state: item.gateState ?? {},
                    event: programEvent(item, run.at, !!run.now, item.programPayload),
                },
                ctx,
            );
            const { outcome } = (await app.harness.waitForTask(taskId, ctx)).state;

            if (outcome.status !== "completed") {
                return error;
            }

            const result = outcome.result;

            return result.kind === "classify"
                ? await resolveProgramClassifier(
                      app,
                      result,
                      { item, run, observer },
                      runtime,
                      ctx,
                      (live) => {
                          if (!this.#privateProgram(home, live)) {
                              return "unavailable";
                          }

                          return this.#stopped(home, live, home) ? "over-cap" : undefined;
                      },
                  )
                : result;
        } catch (thrown) {
            if (thrown instanceof ProgramLimitError) {
                return { kind: "error", reason: thrown.message };
            }

            return run.classifier?.status === "uncertain"
                ? { kind: "error", reason: "Classification uncertain; no branch selected" }
                : error;
        }
    }

    async #admitPassiveDestination(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        result: GateRun,
        freshChat: ConversationId | undefined,
        now: number,
    ): Promise<ConversationId | undefined> {
        if (item.perRun === undefined || !willDeliverScript(item, result)) {
            return undefined;
        }

        if (freshChat === undefined) {
            throw new HttpError(409, "The routine changed while its script ran.");
        }

        const title = this.#app.sessionMeta(home)?.title ?? item.text;

        await admitPassiveRunChat(this.#app, tx, home, item, freshChat, { title, now });

        return freshChat;
    }

    async #programRetainedChat(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
    ): Promise<ConversationId> {
        if (item.runIn === undefined) {
            return home;
        }

        const candidate = boundChat(this.#app, home, item.runIn);

        if (
            candidate !== home &&
            item.program !== undefined &&
            (await validateProgramChat(this.#app, tx, item.program, candidate))
        ) {
            return candidate;
        }

        return home;
    }

    async #wakeProgram(
        schedule: Schedule,
        run: ScheduleRun,
        result: ProgramDecision,
        runtime: Runtime,
        ctx: Context,
    ) {
        const home = runtime.conversationId;
        const app = this.#app;
        const { requestId } = run;
        const fresh = schedule.perRun !== undefined;

        if (
            result.kind !== "wake" ||
            this.#stopped(fresh ? home : runChatOf(app, home, schedule), schedule, home) ||
            (await this.#quotaHeld(home, app.now(), schedule, ctx))
        ) {
            throw new HttpError(409, "Wake unavailable");
        }

        const chat = fresh
            ? ((schedule.programPlan?.chat as ConversationId | undefined) ??
              (await startRunChat(app, home, schedule, requestId)))
            : runChatOf(app, home, schedule);
        const conversation = await app.conversation(chat);
        const content = await wakeContent(app, chat, schedule.content, result.text);

        await runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[schedule.id];

            if (
                item?.programAttempt?.requestId !== requestId ||
                !this.#privateProgram(home, item)
            ) {
                throw new HttpError(409, "Program changed");
            }

            const expectedChat = fresh ? chat : await this.#programRetainedChat(tx, home, item);

            if (expectedChat !== chat) {
                throw new HttpError(409, "Program destination changed");
            }

            const provider = await this.#checkDestination(tx, home, item, chat, fresh);
            const meta = (await tx.doc(SessionsDoc)).items[String(chat)]!;

            await bindProgramWake(tx, app, chat, item.program!, meta);
            meta.programInput = await conversation.admit(tx, {
                type: "input",
                requestId,
                content: withRoutineBudget(app, home, content),
                whenBusy: "reject",
            });
            item.gatePending = {
                at: run.at,
                requestId,
                chat: Number(chat),
                ...(result.state ? { proposedState: result.state } : {}),
                ...(result.quietState ? { quietState: result.quietState } : {}),
            };
            item.runs++;
            remember(item, {
                ...run,
                chat: Number(chat),
                ...(provider ? { provider } : {}),
                program: {
                    revision: item.program!.revision,
                    decision: "wake",
                    reason: result.reason,
                    delivery: "admitted",
                },
            });
            delete item.programAttempt;
            delete item.programPayload;
            delete item.programPlan;
            countRun(item, Number(chat), requestId, runtime.now(), this.holdMs);

            if (!run.now) {
                advanceDue(item, runtime.now());
            }

            return waiting;
        }, ctx);
    }

    async #resolveProgramReportChat(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        passive: GateRun,
        freshChat: ConversationId | undefined,
        now: number,
    ): Promise<ConversationId | undefined> {
        if (item.perRun !== undefined) {
            return this.#admitPassiveDestination(tx, home, item, passive, freshChat, now);
        }

        return this.#programRetainedChat(tx, home, item);
    }

    async #deliverProgramPassive(
        tx: Tx,
        home: ConversationId,
        item: Schedule,
        result: ProgramDecision,
        opts: { now: number; freshChat?: ConversationId },
    ) {
        const passive = passiveDecision(result);

        if (!passive) {
            return undefined;
        }

        const directChat =
            result.kind === "report"
                ? await this.#resolveProgramReportChat(
                      tx,
                      home,
                      item,
                      passive,
                      opts.freshChat,
                      opts.now,
                  )
                : item.perRun === undefined
                  ? await this.#programRetainedChat(tx, home, item)
                  : undefined;

        const content = result.kind === "skip" && result.card;
        const target = refreshTarget(item.programAttempt!.requestId);
        const cards = content ? await refreshCards(tx, this.#app, home, item, target) : [];

        if (target && !cards.length) {
            return undefined;
        }

        const note = await commitScriptRun(
            tx,
            this.#app,
            home,
            item,
            passive,
            opts.now,
            undefined,
            directChat,
        );

        return { ...note, cards: content ? updateCards(cards, content, opts.now) : undefined };
    }

    async #commitProgramFinishInTx(
        tx: Tx,
        home: ConversationId,
        scheduleId: string,
        run: ScheduleRun,
        result: ProgramDecision,
        opts: { now: number; freshChat?: ConversationId },
    ) {
        const item = (await tx.doc(ScheduleDoc, home)).items[scheduleId];

        if (item?.programAttempt?.requestId !== run.requestId) {
            return { next: finished, dropped: false };
        }

        const ok = this.#privateProgram(home, item) && !(await isDeletedInTx(tx, home));

        if (item.programPlan && !ok) {
            throw new HttpError(409, "Delivery blocked");
        }

        const note = ok
            ? await this.#deliverProgramPassive(tx, home, item, result, opts)
            : undefined;
        const delivery = recordProgramFinish(item, run, result, note, opts.now);
        const dropped = await countScriptRun(tx, home, item, delivery === "delivered", opts.now);

        if (dropped || item.ended || item.finished) {
            return { next: finished, note, dropped };
        }

        if (!run.now) {
            advanceDue(item, opts.now);
        }

        return { next: waiting, note, dropped };
    }

    async #finishProgram(
        schedule: Schedule,
        run: ScheduleRun,
        result: ProgramDecision,
        runtime: Runtime,
        ctx: Context,
    ) {
        const app = this.#app;
        const home = runtime.conversationId;
        const freshReport = schedule.perRun !== undefined && result.kind === "report";
        const freshChat = freshReport
            ? await startRunChat(app, home, schedule, run.requestId, false, { passive: true })
            : undefined;
        let note:
            | (Awaited<ReturnType<typeof commitScriptRun>> & {
                  cards?: ReturnType<typeof updateCards>;
              })
            | undefined;
        let deliveredAt = 0;
        let dropped = false;

        await runtime.commit(async (tx) => {
            deliveredAt = runtime.now();
            const committed = await this.#commitProgramFinishInTx(
                tx,
                home,
                schedule.id,
                run,
                result,
                {
                    now: deliveredAt,
                    freshChat,
                },
            );

            note = committed.note;
            dropped = committed.dropped;

            return committed.next;
        }, ctx);

        this.radar.publish(run.requestId, note?.cards);

        if (note) {
            if (note.noted === true && (!dropped || note.chat !== home)) {
                app.noteScriptRunFinished(note.chat, note.ran, deliveredAt);
            }

            this.#pushScript(note, note.name, { home, scheduleId: schedule.id });
        }
    }

    async #admitManual(
        home: ConversationId,
        schedule: Schedule,
        conversation: ConversationHandle,
        requestId: string,
        fresh: boolean,
        replaces: number | undefined,
    ) {
        const app = this.#app;
        const chat = conversation.id;
        let last = false;

        await app.harness.commit(async (tx) => {
            const { items } = await tx.doc(ScheduleDoc, home);
            const item = items[schedule.id];

            if (
                !sameAttempt(item, schedule) ||
                !sameRoutineModel(item, schedule) ||
                (!fresh && runChatOf(app, home, item) !== chat)
            ) {
                throw new HttpError(409, "The routine changed. Press Run now again.");
            }

            this.#requireRunnable(home, item);

            // Admission and its counters commit together. Check the durable receipt before either repeats.
            if (await tx.submissionByRequest(chat, requestId)) {
                return;
            }

            const now = app.now();

            if (await gateTurnActive(tx, home, item, now)) {
                throw new HttpError(409, "A gated turn is already running for this schedule.");
            }

            const provider = await this.#checkDestination(tx, home, item, chat, fresh);
            const elsewhere = chat === home ? {} : { chat: Number(chat) };

            // Run it now: the time it replaces passes without sending, in the same commit as this run's admission.
            if (replaces !== undefined) {
                requireReplaceable(item, replaces, now);
                addOwnerSkip(item, replaces);
            }

            last = item.times === 1;

            if (
                item.every === undefined &&
                item.admissionError !== undefined &&
                item.times === undefined
            ) {
                delete items[item.id];
            } else {
                delete item.capPass;
                rememberManualRun(item, {
                    at: now,
                    requestId,
                    ...(provider === undefined ? {} : { provider }),
                    ...elsewhere,
                    ...(replaces === undefined ? {} : { replaced: replaces }),
                });
                countRun(item, Number(chat), requestId, now, this.holdMs);
            }

            await conversation.admit(tx, {
                type: "input",
                content: withRoutineBudget(app, home, item.content),
                whenBusy: fresh ? "reject" : "followUp",
                requestId,
            });
        }, context);

        // Its last time: the task wakes to watch this run instead of sleeping to its old time; after a restart in
        // between, startup wakes it (`#watchFinals`).
        if (last) {
            await this.#watchFinal(home, schedule.id).catch((error: unknown) =>
                app.log(`routine last run: ${describe(error)}`),
            );
        }
    }

    /** Wake a routine's task to watch its last run, when Run now took it. */
    async #watchFinal(home: ConversationId, id: string): Promise<void> {
        await this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[id];

            if (item?.finalRun !== undefined) {
                await this.#wakeSleepInTx(tx, item);
            }
        }, context);
    }

    /** At startup: every routine whose last run is out looks at it now, not at a time it slept to before. */
    async #watchFinals(): Promise<void> {
        for (const [idStr, meta] of Object.entries(this.#app.sessionCatalogue())) {
            if (meta.routine === undefined) {
                continue;
            }

            const home = Number(idStr) as unknown as ConversationId;

            for (const item of await this.list(home)) {
                if (item.finalRun !== undefined) {
                    await this.#watchFinal(home, item.id).catch((error: unknown) =>
                        this.#app.log(`routine last run: ${describe(error)}`),
                    );
                }
            }
        }
    }

    /**
     * Wake the schedule's task from the sleep keyed by its timing, before any table write of the commit, and bump
     * `timing`, so its next sleep has a new key. Refused when the task is ending.
     */
    async #wakeSleepInTx(tx: Tx, item: Schedule): Promise<void> {
        const task = await tx.task(item.taskId);

        if (
            task === undefined ||
            task.abortRequested ||
            task.state.status === "completing" ||
            task.state.status === "terminal"
        ) {
            throw new HttpError(409, "This schedule is ending: it cannot be changed.");
        }

        const revision = (item.timing ?? 0) + 1;
        const key =
            task.state.status === "sleeping"
                ? task.state.signals?.find((each) => each.signal === ScheduleTiming.name)?.key
                : undefined;

        // `closed` is a key that expired as its time came: the task is up already and looks again.
        if (
            key !== undefined &&
            (await tx.signal(item.taskId, ScheduleTiming, key, { revision })) === "invalid"
        ) {
            throw new Error("The schedule's timing signal was refused as invalid.");
        }

        item.timing = revision;
    }

    /**
     * A routine that ran all its times: its last run, once ended, drops it (when asked) or leaves it listed as done
     * or failed. Until then, and while its gated turn still settles, it looks again in `holdMs`.
     */
    #settleFinal(id: string, runtime: Runtime, context: Context): Promise<void> {
        const home = runtime.conversationId;

        return runtime.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, home)).items[id];

            if (item === undefined || item.finished !== undefined) {
                return finished;
            }

            const now = runtime.now();
            const status = await finalStatus(tx, item);

            if (
                status === "queued" ||
                status === "placed" ||
                (await reconcileGatePending(tx, home, item, now)) === "active"
            ) {
                item.next = now + this.holdMs;

                return { status: "running", checkpoint: { phase: "wait" } } as const;
            }

            const succeeded = status === "done";

            if (succeeded && item.drop === true) {
                await dropRoutineInTx(tx, home, id);

                return finished;
            }

            delete item.finalRun;
            item.finished = { at: now, outcome: succeeded ? "done" : "failed" };

            return finished;
        }, context);
    }

    /** What holds back Run now before who may send, and where, is looked at. */
    #requireRunnable(conversationId: ConversationId, schedule: Schedule): void {
        const scheduleId = schedule.id;

        requireNotEnded(schedule);

        if (!this.running) {
            throw new HttpError(409, "Schedules are turned off in Extensions.");
        }

        if (this.#waits(conversationId, schedule)) {
            throw new HttpError(
                409,
                "The main bot's session tools are off: its schedules wait until they are back.",
            );
        }

        if (this.#pausedByMove(conversationId, scheduleId)) {
            throw new HttpError(
                409,
                "This routine is paused while its bot works on Host: Resume it first in Edit bot → Manage → Move.",
            );
        }
    }

    async #ensureManualGateIdle(conversationId: ConversationId, scheduleId: string): Promise<void> {
        const active = await this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];

            if (item === undefined) {
                return false;
            }

            return gateTurnActive(tx, conversationId, item, this.#app.now());
        }, context);

        if (active) {
            throw new HttpError(409, "A gated turn is already running for this schedule.");
        }
    }

    /** What came of the latest sendings of each of a conversation's schedules, newest first, by schedule id. */
    async outcomes(conversationId: ConversationId): Promise<Record<string, RunOutcome[]>> {
        const schedules = await this.list(conversationId);

        return this.#app.harness.commit(async (tx) => {
            const all: Record<string, RunOutcome[]> = {};

            for (const schedule of schedules) {
                all[schedule.id] = await this.#scheduleOutcomesInTx(tx, conversationId, schedule);
            }

            return all;
        }, context);
    }

    async #scheduleOutcomesInTx(
        tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
        conversationId: ConversationId,
        schedule: Schedule,
    ): Promise<RunOutcome[]> {
        const outcomes: RunOutcome[] = [];

        if (schedule.programPlan?.hold && schedule.programAttempt) {
            outcomes.push({
                ...schedule.programAttempt,
                status: "failed",
                recovery: schedule.programPlan.hold,
            });
        }

        for (const run of [...(schedule.history ?? [])].reverse()) {
            const outcome = await this.#runOutcomeInTx(tx, conversationId, run);

            if (outcome !== undefined) {
                outcomes.push(outcome);
            }
        }

        return outcomes;
    }

    async #runOutcomeInTx(
        tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
        conversationId: ConversationId,
        run: ScheduleRun,
    ): Promise<RunOutcome | undefined> {
        const staticOutcome = staticRunOutcome(run);

        if (staticOutcome !== undefined) {
            return staticOutcome;
        }

        const submission = await tx.submissionByRequest(
            (run.chat as ConversationId | undefined) ?? conversationId,
            run.requestId,
        );

        // Recorded only once it was taken, so one not found is gone: nothing to say about it.
        if (submission === undefined) {
            return undefined;
        }

        // Quiet only once it stopped cleanly: `routine_quiet`, then a cut or failed answer, is a run to look at (SP-06).
        const { quiet, chat, ...loud } = run;
        const kept = { ...loud, ...(chat === undefined ? {} : { chat }) };

        if (submission.status === "queued" || submission.status === "placed") {
            return { ...kept, status: "running" };
        }

        if (submission.status === "unanswered") {
            return FAILED_RUN.has(submission.reason)
                ? {
                      ...kept,
                      status: "failed",
                      error: whyUnanswered(submission.reason, submission.detail),
                  }
                : { ...kept, status: "stopped" };
        }

        const answer = await turnAnswer(tx, submission);

        if (run.program && answer?.stopReason !== "stop") {
            return { ...kept, status: "failed" };
        }

        return quiet !== undefined && answer?.stopReason === "stop"
            ? { ...answerOutcome(loud, answer), quiet }
            : answerOutcome(kept, answer);
    }

    /**
     * A message to Pi settled. One a schedule sent whose run failed is remembered until its conversation's "Pi
     * finished" push asks (`failedSending`); any other that settles there forgets it.
     */
    settled(record: SubmissionRecord): void {
        const task = sendingTask(record.requestId);

        if (task !== undefined && record.status === "unanswered" && FAILED_RUN.has(record.reason)) {
            this.#failedSendings.set(record.conversationId, {
                task,
                error: whyUnanswered(record.reason, record.detail),
            });
        } else if (
            record.type === "input" &&
            (record.status === "done" || record.status === "unanswered")
        ) {
            this.#failedSendings.delete(record.conversationId);
        }

        if (
            task !== undefined &&
            record.requestId !== undefined &&
            (record.status === "done" || record.status === "unanswered")
        ) {
            this.#reconcileSettledGate(record.conversationId, record.requestId);
        }
    }

    /**
     * The bot a routine woke settles its run quietly (`routine_quiet`), in the run's own turn: Runs shows a successful
     * quiet run, and its end sends no push, unread mark or chat link (SP-06). False when no routine run is going here.
     */
    async settleQuietly(chat: ConversationId, reason: string, ctx: Context): Promise<boolean> {
        return this.#app.harness.commit(async (tx) => {
            for (const home of this.#homesOf(chat)) {
                for (const item of Object.values((await tx.doc(ScheduleDoc, home)).items)) {
                    const run = await this.#placedRun(tx, home, item, chat);

                    if (run === undefined) {
                        continue;
                    }

                    run.quiet = { reason };

                    if (item.gatePending?.requestId === run.requestId) {
                        item.gatePending.quietSettled = true;
                    }

                    const meta = (await tx.doc(SessionsDoc)).items[String(chat)];

                    if (meta !== undefined) {
                        meta.routineQuiet = { requestId: run.requestId };
                    }

                    return true;
                }
            }

            return false;
        }, ctx);
    }

    /** This routine's run whose turn is going in `chat` now, if any: read in the settling commit (SP-14). */
    async #placedRun(tx: Tx, home: ConversationId, item: Schedule, chat: ConversationId) {
        if (!quietChat(this.#app, chat, home, item.id)) {
            return undefined;
        }

        for (const run of item.history ?? []) {
            if (
                Number(run.chat ?? home) === Number(chat) &&
                (await tx.submissionByRequest(chat, run.requestId))?.status === "placed"
            ) {
                return run;
            }
        }

        return undefined;
    }

    /**
     * The one rule for a quiet end (SP-06): `chat`'s last turn is a routine run its bot settled with `routine_quiet`, it
     * stopped cleanly and nothing came after it. An owner's follow-up queued behind it, or a cut or failed answer, is loud.
     */
    async quietlySettled(chat: ConversationId, failure?: string): Promise<boolean> {
        return (
            failure === undefined &&
            this.#app.sessionMeta(chat)?.routineQuiet !== undefined &&
            this.#app.harness.commit((tx) => this.#quietIn(tx, chat), context)
        );
    }

    async #quietIn(tx: Tx, chat: ConversationId) {
        const { requestId } = (await tx.doc(SessionsDoc)).items[String(chat)]?.routineQuiet ?? {};
        const quiet = requestId && (await tx.submissionByRequest(chat, requestId));

        return (
            !!quiet &&
            quiet.type === "input" &&
            quiet.status === "done" &&
            (await turnAnswer(tx, quiet))?.stopReason === "stop" &&
            (await tx.latestEntryId(chat)) === quiet.answer
        );
    }

    /**
     * A turn ended where a run settled quietly (`app.ts`): a quiet end archives its fresh run chat, so no list shows an
     * empty run; any other end is `loud` (its unread mark) and the stale mark goes.
     */
    quietEnded(chat: ConversationId, failure: string | undefined, loud: () => void): void {
        setImmediate(() => {
            void this.#app.harness
                .commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(chat)];
                    const quiet =
                        meta === undefined ||
                        (failure === undefined && (await this.#quietIn(tx, chat)));

                    if (!quiet) {
                        delete meta.routineQuiet;
                    } else if (meta?.routineRun?.admitted === true) {
                        archiveRoutineHome(meta);
                    }

                    return !quiet;
                }, context)
                .then((isLoud) => isLoud && loud())
                .catch((error: unknown) =>
                    this.#app.log?.(`quiet run not settled: ${describe(error)}`),
                );
        });
    }

    #reconcileSettledGate(conversationId: ConversationId, requestId: string): void {
        setImmediate(() => {
            void this.#app.harness
                .commit(async (tx) => {
                    const now = this.#app.now();

                    for (const home of this.#homesOf(conversationId)) {
                        const doc = await tx.doc(ScheduleDoc, home);

                        for (const item of Object.values(doc.items)) {
                            if (item.gatePending?.requestId === requestId) {
                                await reconcileGatePending(tx, home, item, now);
                            }
                        }
                    }
                }, context)
                .catch((error: unknown) =>
                    this.#app.log?.(`gate pending not reconciled: ${describe(error)}`),
                );
        });
    }

    /** The chats whose schedules may have sent to one: itself, and every routine's own chat. */
    #homesOf(chat: ConversationId): ConversationId[] {
        const routines = Object.entries(this.#app.sessionCatalogue())
            .filter(
                ([id, meta]) =>
                    meta.routine !== undefined &&
                    meta.routineRun === undefined &&
                    Number(id) !== Number(chat),
            )
            .map(([id]) => Number(id) as unknown as ConversationId);

        return [chat, ...routines];
    }

    /** Owner-only recent gate outcomes per schedule id (newest first). */
    async gateLogs(conversationId: ConversationId): Promise<Record<string, GateLogEntry[]>> {
        const schedules = await this.list(conversationId);
        const logs: Record<string, GateLogEntry[]> = {};

        for (const schedule of schedules) {
            if (schedule.gateLog !== undefined && schedule.gateLog.length > 0) {
                logs[schedule.id] = [...schedule.gateLog].reverse();
            }
        }

        return logs;
    }

    /**
     * Whether the run that just failed in a conversation was a schedule's, and which one (undefined once it is gone, as
     * a one-time message is once it went out). Asking forgets it.
     */
    async failedSending(
        conversationId: ConversationId,
    ): Promise<{ schedule: Schedule | undefined; error: string } | undefined> {
        const failed = this.#failedSendings.get(conversationId);

        this.#failedSendings.delete(conversationId);

        if (failed === undefined) {
            return undefined;
        }

        let schedule: Schedule | undefined;

        for (const home of this.#homesOf(conversationId)) {
            schedule ??= (await this.list(home)).find(
                (item) => String(item.taskId) === failed.task,
            );
        }

        return { schedule, error: failed.error };
    }

    /** A conversation's schedules, soonest first. */
    async list(conversationId: ConversationId): Promise<Schedule[]> {
        const items = Object.values(
            (await this.#app.harness.snapshot(ScheduleDoc, conversationId, context))?.items ?? {},
        );

        return items.sort((a, b) => a.next - b.next);
    }
}
