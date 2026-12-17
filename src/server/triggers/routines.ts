/**
 * Owner-only routines API: creates a repeating routine in its own dedicated bot session with an idempotent
 * `attemptId` receipt, optional cost/token spend cap, optional Host gate script, and projects the owner-only
 * Cron/Hooks summary for the sidebar Routines section.
 */
import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { User } from "../runtime/config.ts";
import {
    chatIsArchived,
    type RoutineChat,
    type RoutineEnd,
    type Schedule,
    ScheduleDoc,
    type SessionMeta,
    SessionsDoc,
} from "../storage/docs.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import {
    type GateLogEntry,
    type RoutineBudget,
    reconcileGatePending,
    type RoutineCreateReceipt,
    validateGate,
} from "../access/gates.ts";
import type { HookView } from "./hooks.ts";
import { bindProgram, legacyOnly, programPath, type PreparedProgram } from "./program-config.ts";
import { validateProgramChat } from "./program-access.ts";
import { requireOwner } from "../nadi/bots/owner.ts";
import { startProfileSession } from "../nadi/bots/coordination/profile-sessions.ts";
import { snippet } from "../sessions/records/projection.ts";
import { admittedUnsettled, archiveRoutineHome, SCHEDULED_PREFIX } from "./schedules.ts";
import { parseRoutineModel, validateRoutineModel, type RoutineModel } from "./routine-model.ts";
import { chosenChat, ownerDeliveryView, parseRunIn, refusedChat } from "./routine-delivery.ts";
import { routineModelPin } from "./routine-run.ts";
import { describeRepeat, parseWhen, type Repeat } from "../runtime/when.ts";
import { skippedAs, upcomingTimes } from "./schedule-timing.ts";

const ATTEMPT_RE = /^[\w-]{1,128}$/;
const MAX_TITLE = 80;
const MAX_TIMES = 1000;
const MAX_RECEIPTS = 200;

export type RoutineScheduleView = {
    modelChoice?: RoutineModel;
    id: string;
    text: string;
    next: number;
    zone: string;
    runs: number;
    repeat?: string;
    by?: string;
    skipped?: number;
    skippedAt?: number;
    admissionError?: string;
    gate?: string;
    gateLog?: GateLogEntry[];
    script?: true;
    runIn?: number;
    perRun?: true;
    /** Runs left; with `drop`, it leaves Routines after its last succeeds. */
    times?: number;
    drop?: true;
    /** It ran all its times and stays listed: done, or its last run failed. */
    finished?: { at: number; outcome: "done" | "failed" };
};

export type RoutineCreateResponse = {
    sessionId: number;
    sessionLink: string;
    bot: { id: string; name: string; anchor: number };
    title: string;
    schedule: RoutineScheduleView;
    budget?: RoutineBudget;
    outcomes: GateLogEntry[];
};

export type CronRoutineRow = {
    lastRunAt?: number;
    retainedModel?: string;
    modelChoice?: RoutineModel;
    program?: {
        revision: number;
        path: string;
        pending: boolean;
        held?: boolean;
        fields?: string[];
        hook?: string;
    };
    sessionId: number;
    sessionLink: string;
    title: string;
    botId?: string;
    botName?: string;
    scheduleId: string;
    /** The schedule its own session was made for: it has a page. */
    routine?: true;
    text: string;
    repeat?: string;
    next: number;
    zone: string;
    runs: number;
    gate?: string;
    script?: true;
    /** The chat it was pointed at; `gone` while it runs in its own instead. */
    runIn?: { sessionId: number; title: string; gone?: true };
    /** Fresh chat per run: the newest run chats (five), newest first. */
    perRun?: true;
    runChats?: { sessionId: number; title: string; createdAt: number; archived?: true }[];
    ended?: RoutineEnd;
    /** Moved here from another bot's routine chat, which keeps its earlier runs. */
    movedFrom?: { sessionId: number; botName?: string };
    /** Runs left, whether it drops after the last, and how it finished once all ran. */
    times?: number;
    drop?: true;
    finished?: { at: number; outcome: "done" | "failed" };
    budget?: RoutineBudget;
    /** What the routine spent against its cap, in the cap's unit: its own chat and its runs in another. */
    spent?: number;
    held?: string;
    lastOutcome?: GateLogEntry;
    admissionError?: string;
    gateLog: GateLogEntry[];
    /** Its repeat as stored, for the page's time editor. */
    every?: Repeat;
    paused?: true;
    /** Next times the owner skipped (or ran early instead). */
    ownerSkips?: number[];
    /** Of those, the times a Run it now replaced. */
    ranEarly?: number[];
    /** Its own spend cap is reached: its times pass unsent until the cap is raised. */
    capReached?: true;
    /** Its next times, from the next one (in its zone's wall clock, as the server counts them). */
    upcoming: number[];
};

export type RoutinesListResponse = {
    cron: CronRoutineRow[];
    schedules: CronRoutineRow[];
    hooks: (HookView & { targetTitle: string; lastOutcome?: GateLogEntry })[];
};

/** Owner-only projection of a schedule (never exposes gateState, gatePending or gateDecision). */
export function ownerScheduleView(schedule: Schedule): RoutineScheduleView {
    return {
        id: schedule.id,
        text: schedule.text,
        next: schedule.next,
        zone: schedule.zone,
        runs: schedule.runs,
        ...(schedule.every === undefined ? {} : { repeat: describeRepeat(schedule.every) }),
        ...(schedule.by === undefined ? {} : { by: schedule.by }),
        ...(schedule.skipped === undefined
            ? {}
            : { skipped: schedule.skipped, skippedAt: schedule.skippedAt }),
        ...(schedule.admissionError === undefined
            ? {}
            : { admissionError: schedule.admissionError }),
        ...(schedule.gate === undefined ? {} : { gate: schedule.gate }),
        ...(schedule.script === undefined ? {} : { script: schedule.script }),
        ...(schedule.times === undefined ? {} : { times: schedule.times }),
        ...(schedule.drop === undefined ? {} : { drop: schedule.drop }),
        ...(schedule.finished === undefined ? {} : { finished: schedule.finished }),
        ...ownerDeliveryView(schedule),
        modelChoice: schedule.modelChoice,
        ...(schedule.gateLog !== undefined && schedule.gateLog.length > 0
            ? { gateLog: [...schedule.gateLog].reverse() }
            : {}),
    };
}

function unscopedOwner(app: NadiApp, user: User): User {
    requireOwner(user, "Only the owner can manage routines.");
    const current = app.config.userById(user.id);

    if (
        current?.role !== "owner" ||
        user.sessions !== undefined ||
        current.sessions !== undefined
    ) {
        throw new HttpError(403, "Only the owner can manage routines.");
    }

    return current;
}

function knownZone(zone: string): boolean {
    try {
        Intl.DateTimeFormat(undefined, { timeZone: zone });

        return true;
    } catch {
        return false;
    }
}

function parseRoutineBudget(raw: unknown): RoutineBudget | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }

    if (typeof raw !== "object" || Array.isArray(raw)) {
        throw new HttpError(400, "budget must be { unit: 'cost' | 'tokens', limit } or null.");
    }

    const { unit, limit } = raw as { unit?: unknown; limit?: unknown };

    if (unit === "cost") {
        if (
            typeof limit !== "number" ||
            !Number.isFinite(limit) ||
            limit <= 0 ||
            limit > 1_000_000
        ) {
            throw new HttpError(400, "Cost budget limit must be a positive dollar amount.");
        }

        return { unit: "cost", limit: Math.round(limit * 100) / 100 };
    }

    if (unit === "tokens") {
        if (
            typeof limit !== "number" ||
            !Number.isInteger(limit) ||
            limit < 1 ||
            limit > 1_000_000_000
        ) {
            throw new HttpError(400, "Token budget limit must be a positive whole number.");
        }

        return { unit: "tokens", limit };
    }

    throw new HttpError(400, "budget.unit must be 'cost' or 'tokens'.");
}

export function resolveBotAnchor(
    app: NadiApp,
    botRef: unknown,
): { anchorId: ConversationId; anchorNum: number; botId: string; botName: string } {
    const catalogue = app.sessionCatalogue();
    const entries = Object.entries(catalogue).filter(([, meta]) => meta.bot !== undefined);
    let match = entries.find(([id, meta]) => {
        if (typeof botRef === "number") {
            return Number(id) === botRef;
        }

        if (typeof botRef === "string") {
            return id === botRef || meta.bot!.id === botRef;
        }

        return false;
    });

    if (match === undefined && typeof botRef === "string" && botRef.trim() !== "") {
        const needle = botRef.trim().toLowerCase();
        const byName = entries.filter(
            ([, meta]) =>
                meta.bot!.main !== true &&
                meta.archived !== true &&
                meta.bot!.name.toLowerCase() === needle,
        );

        if (byName.length > 1) {
            throw new HttpError(
                409,
                `Multiple active bots match “${botRef.trim()}”; pass the bot id instead.`,
            );
        }

        match = byName[0];
    }

    if (match === undefined) {
        throw new HttpError(404, "No such bot.");
    }

    const [id, meta] = match;
    const bot = meta.bot!;

    if (bot.main === true || meta.archived === true) {
        throw new HttpError(400, "Routines require an active bot other than the main bot.");
    }

    return {
        anchorId: Number(id) as unknown as ConversationId,
        anchorNum: Number(id),
        botId: bot.id,
        botName: bot.name,
    };
}

function sessionBudgetOf(meta: SessionMeta | undefined): RoutineBudget | undefined {
    if (meta?.budget !== undefined) {
        return { unit: "cost", limit: meta.budget };
    }

    if (meta?.tokenBudget !== undefined) {
        return { unit: "tokens", limit: meta.tokenBudget };
    }

    return undefined;
}

function pruneReceipts(
    receipts: Record<string, RoutineCreateReceipt>,
): Record<string, RoutineCreateReceipt> {
    const entries = Object.entries(receipts);

    if (entries.length <= MAX_RECEIPTS) {
        return receipts;
    }

    entries.sort(([, a], [, b]) => a.at - b.at);

    return Object.fromEntries(entries.slice(-MAX_RECEIPTS));
}

/** How many times a routine runs before it stops: a whole number from 1 to 1000; absent, it goes on. */
function parseTimes(raw: unknown): number | undefined {
    if (raw === undefined || raw === null) {
        return undefined;
    }

    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_TIMES) {
        throw new HttpError(400, `How many times: a whole number from 1 to ${MAX_TIMES}.`);
    }

    return raw;
}

/** A routine with a prompt that runs once runs one time: `times` 1. Only an ungated one can. */
function onceTimes(times: number | undefined): number {
    if (times !== undefined && times !== 1) {
        throw new HttpError(400, "A routine at one time runs once: leave out how many times.");
    }

    return 1;
}

/** `once`: a time that does not repeat will do: a script-only routine, or an ungated one with a prompt. */
function parseRoutineWhen(app: NadiApp, rawWhen: unknown, rawZone: unknown, once: boolean) {
    const zone =
        typeof rawZone === "string" && rawZone.trim() !== ""
            ? rawZone.trim()
            : Intl.DateTimeFormat().resolvedOptions().timeZone;

    if (!knownZone(zone)) {
        throw new HttpError(400, `Unknown time zone ${zone}`);
    }

    const when = typeof rawWhen === "string" ? rawWhen.trim() : "";
    let parsed: ReturnType<typeof parseWhen>;

    try {
        parsed = parseWhen(when, app.now(), zone);
    } catch (error) {
        throw new HttpError(400, describe(error));
    }

    if (parsed.rest !== "") {
        throw new HttpError(400, `“${parsed.rest}” is not part of a time.`);
    }

    if (parsed.every === undefined && !once) {
        throw new HttpError(
            400,
            "A gated routine must repeat: only a script-only or ungated routine can run once.",
        );
    }

    return { zone, when, parsed };
}

function parseRoutineText(
    maxChars: number,
    rawText: unknown,
    rawTitle: unknown,
    scriptName?: string,
) {
    const written = typeof rawText === "string" ? rawText.trim() : "";
    const titled = typeof rawTitle === "string" ? rawTitle.trim() : "";
    // A script-only routine sends no prompt: its text only names it.
    const text =
        written === "" && scriptName !== undefined
            ? titled.slice(0, MAX_TITLE) || scriptName
            : written;

    if (text === "") {
        throw new HttpError(400, "Say what the routine should send.");
    }

    if (text.length > maxChars) {
        throw new HttpError(413, `Scheduled messages are limited to ${maxChars} characters.`);
    }

    const cleanedTitle = typeof rawTitle === "string" ? rawTitle.replace(/\s+/g, " ").trim() : "";

    return { text, title: (cleanedTitle || snippet(text, 60)).slice(0, MAX_TITLE) };
}

function parseCreateInput(app: NadiApp, body: Record<string, unknown>, trigger?: string) {
    if (!app.schedules.running) {
        throw new HttpError(409, "Schedules are turned off in Extensions.");
    }

    const attemptId = body.attemptId;

    if (typeof attemptId !== "string" || !ATTEMPT_RE.test(attemptId)) {
        throw new HttpError(400, "Give this routine creation an attemptId.");
    }

    const bot = resolveBotAnchor(app, body.bot);
    const gate =
        body.gate === undefined || body.gate === null
            ? undefined
            : validateGate(body.gate, app.schedules.gateCheckOptions());
    const script: true | undefined = body.script === true ? true : undefined;
    const { zone, when, parsed } = trigger
        ? { zone: "UTC", when: trigger, parsed: { next: 0, every: undefined } }
        : parseRoutineWhen(app, body.when, body.zone, script === true || gate === undefined);
    let times = parseTimes(body.times);

    if (!trigger && parsed.every === undefined && (!script || times !== undefined)) {
        times = onceTimes(times);
    }

    const drop: true | undefined = body.drop === true && times !== undefined ? true : undefined;

    if (script && gate === undefined) {
        throw new HttpError(400, "A script-only routine needs a script (`gate`).");
    }

    const { text, title } = parseRoutineText(
        app.config.limit("scheduledTextChars"),
        body.text,
        body.title,
        script ? gate : undefined,
    );
    const budget = parseRoutineBudget(body.budget);

    if (script && budget !== undefined) {
        throw new HttpError(400, "A script-only routine runs no model: it has no spend cap.");
    }

    const runIn = parseRunIn(app, body.runIn);
    const keepHome = body.keepHome === true ? true : undefined;
    const modelChoice = parseRoutineModel(body.modelChoice);
    // Absent fields are left out of the JSON, so receipts from before them still match.
    const fingerprint = createHash("sha256")
        .update(
            JSON.stringify({
                anchor: bot.anchorNum,
                title,
                text,
                when,
                zone,
                gate,
                budget,
                script,
                runIn,
                keepHome,
                times,
                drop,
                modelChoice,
            }),
        )
        .digest("hex");

    return {
        attemptId,
        bot,
        zone,
        when,
        parsed,
        text,
        title,
        gate,
        budget,
        script,
        runIn,
        times,
        drop,
        modelChoice,
        // An explicit legacy null already meant the home chat; do not change its saved receipt fingerprint.
        keepHome: keepHome === true || body.runIn === null,
        fingerprint,
    };
}

type ParsedCreateInput = ReturnType<typeof parseCreateInput> & {
    ownerChose: boolean;
    madeBy?: string;
    program?: PreparedProgram;
};

/** Routines still in Routines: the ones not removed, ended or finished. */
async function liveRoutines(app: NadiApp) {
    const live: { meta: SessionMeta; schedule: Schedule }[] = [];

    for (const [idStr, meta] of Object.entries(app.sessionCatalogue())) {
        if (meta.routine === undefined) {
            continue;
        }

        const schedules = await app.schedules.list(Number(idStr) as unknown as ConversationId);
        const schedule = schedules.find((item) => item.id === meta.routine);

        if (
            schedule !== undefined &&
            schedule.ended === undefined &&
            schedule.finished === undefined
        ) {
            live.push({ meta, schedule });
        }
    }

    return live;
}

/**
 * A bot may not make a second live routine with the same name for the same bot, nor more than its limit: what it
 * means is likely there already, and its list should change instead.
 */
async function refuseBotClutter(app: NadiApp, maker: string, anchor: number, title: string) {
    const live = await liveRoutines(app);
    const name = title.trim().toLowerCase();
    const same = live.find(
        ({ meta }) =>
            meta.profileSession?.anchor === anchor && meta.title?.trim().toLowerCase() === name,
    );

    if (same !== undefined) {
        throw new HttpError(
            409,
            `A routine “${same.meta.title}” already exists for this bot (schedule ${same.schedule.id}): change or cancel it instead of adding another.`,
        );
    }

    const max = app.config.limit("botRoutines");

    if (live.filter(({ meta }) => meta.routineMadeBy?.bot === maker).length >= max) {
        throw new HttpError(
            409,
            `This bot already made ${max} routines that are still in Routines: cancel one it no longer needs first.`,
        );
    }
}

async function readExistingRoutine(
    app: NadiApp,
    receipt: RoutineCreateReceipt,
    fallbackBot: { id: string; name: string; anchor: number },
): Promise<RoutineCreateResponse | undefined> {
    const sessionId = receipt.sessionId as unknown as ConversationId;
    const meta = app.sessionMeta(sessionId);

    if (meta === undefined) {
        return undefined;
    }

    const schedule = (await app.schedules.list(sessionId)).find((s) => s.id === receipt.scheduleId);

    if (schedule === undefined) {
        return undefined;
    }

    const budget = sessionBudgetOf(meta);

    return {
        sessionId: receipt.sessionId,
        sessionLink: `/s/${String(receipt.sessionId)}`,
        bot: fallbackBot,
        title: meta.title ?? fallbackBot.name,
        schedule: ownerScheduleView(schedule),
        ...(budget === undefined ? {} : { budget }),
        outcomes: [...(schedule.gateLog ?? [])].reverse(),
    };
}

function applyRoutineBudget(meta: SessionMeta, budget: RoutineBudget | undefined): void {
    if (budget?.unit === "cost") {
        meta.budget = budget.limit;
        delete meta.tokenBudget;
    } else if (budget?.unit === "tokens") {
        meta.tokenBudget = budget.limit;
        delete meta.budget;
    }
}

async function ensureRoutineScheduleInTx(
    app: NadiApp,
    tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
    sessionId: ConversationId,
    actor: User,
    input: ParsedCreateInput,
    scheduleKey: string,
    content: string,
): Promise<Schedule> {
    const scheduleDoc = await tx.doc(ScheduleDoc, sessionId);
    const existing = Object.values(scheduleDoc.items).find((item) => item.key === scheduleKey);

    if (existing !== undefined) {
        return existing;
    }

    let id = randomUUID().slice(0, 6);

    while (Object.hasOwn(scheduleDoc.items, id)) {
        id = randomUUID().slice(0, 6);
    }

    // Before the first table write: reads of tables are refused after it.
    if (input.runIn !== undefined) {
        await app.assertNotDeletedInTx(tx, input.runIn as unknown as ConversationId);
    }

    const perRun = freshDelivery(input)
        ? input.script === true
            ? { passive: true as const }
            : await routineModelPin(app, tx, sessionId)
        : undefined;
    const taskId = await tx.createTask(
        app.schedules.task,
        { scheduleId: id },
        { ownership: { kind: "conversation" }, background: true, conversationId: sessionId },
    );
    const schedule: Schedule = {
        id,
        text: input.text,
        content,
        next: input.parsed.next,
        ...(input.parsed.every === undefined ? {} : { every: input.parsed.every }),
        zone: input.zone,
        by: actor.id,
        createdAt: app.now(),
        runs: 0,
        taskId,
        key: scheduleKey,
        ...(input.gate === undefined ? {} : { gate: input.gate }),
        ...(input.script === undefined ? {} : { script: input.script }),
        ...(input.times === undefined ? {} : { times: input.times }),
        ...(input.drop === undefined ? {} : { drop: input.drop }),
        ...(input.runIn === undefined || input.runIn === Number(sessionId)
            ? {}
            : { runIn: chosenChat(app, input.runIn, input.ownerChose) }),
        ...(perRun === undefined ? { deliver: [{ kind: "here" }] } : { perRun }),
        ...(input.modelChoice ? { modelChoice: input.modelChoice } : {}),
    };

    scheduleDoc.items[id] = schedule;

    // Durable adopts a copy. The caller must bind the grant on the stored draft, not the input.
    return scheduleDoc.items[id]!;
}

async function bindCreatedProgram(
    app: NadiApp,
    tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
    actor: User,
    sessionId: ConversationId,
    schedule: Schedule,
    input: ParsedCreateInput,
) {
    if (!input.program) {
        return;
    }

    await app.hooks.registerProgram(
        tx,
        actor,
        sessionId,
        schedule.id,
        input.title,
        input.program.spec,
    );
    await bindProgram(tx, schedule, input.program);

    if (
        schedule.runIn !== undefined &&
        !(await validateProgramChat(
            app,
            tx,
            schedule.program!,
            schedule.runIn.chat as unknown as ConversationId,
        ))
    ) {
        throw new HttpError(
            400,
            "A program routine can only run in a private chat of the same bot.",
        );
    }
}

async function copiedPerRun(
    app: NadiApp,
    tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
    item: Schedule,
    startedId: ConversationId,
): Promise<Schedule["perRun"]> {
    if (item.perRun === undefined) {
        return undefined;
    }

    return item.script === true ? { passive: true } : routineModelPin(app, tx, startedId);
}

async function commitRoutineInTx(
    app: NadiApp,
    tx: Parameters<Parameters<NadiApp["harness"]["commit"]>[0]>[0],
    sessionId: ConversationId,
    actor: User,
    input: ParsedCreateInput,
    receiptKey: string,
    scheduleKey: string,
    content: string,
) {
    const catalogue = await tx.doc(SessionsDoc);
    const prior = catalogue.routineCreates?.[receiptKey];

    if (prior !== undefined) {
        if (prior.fingerprint !== input.fingerprint) {
            throw new HttpError(409, "That attemptId was already used for a different routine.");
        }

        const existingDoc = await tx.doc(ScheduleDoc, prior.sessionId as unknown as ConversationId);
        const existingSchedule = existingDoc.items[prior.scheduleId];

        if (existingSchedule === undefined) {
            throw new HttpError(
                410,
                "That routine was already cancelled. Use a new attemptId to create another.",
            );
        }

        return {
            sessionId: prior.sessionId,
            schedule: JSON.parse(JSON.stringify(existingSchedule)) as Schedule,
            meta: JSON.parse(
                JSON.stringify(catalogue.items[String(prior.sessionId)]),
            ) as SessionMeta,
            created: false,
        };
    }

    const meta = catalogue.items[String(sessionId)];

    if (meta === undefined) {
        throw new HttpError(404, "Routine session is no longer present.");
    }

    meta.title = input.title;
    meta.autoTitle = "manual";
    applyRoutineBudget(meta, input.budget);

    if (input.madeBy !== undefined) {
        meta.routineMadeBy = { bot: input.madeBy };
    }

    const schedule = await ensureRoutineScheduleInTx(
        app,
        tx,
        sessionId,
        actor,
        input,
        scheduleKey,
        input.program?.spec.trigger ? `[via webhook] ${input.text}` : content,
    );

    await bindCreatedProgram(app, tx, actor, sessionId, schedule, input);

    meta.routine = schedule.id;
    meta.updatedAt = app.now();
    catalogue.routineCreates = pruneReceipts({
        ...(catalogue.routineCreates ?? {}),
        [receiptKey]: {
            sessionId: Number(sessionId),
            scheduleId: schedule.id,
            anchor: input.bot.anchorNum,
            fingerprint: input.fingerprint,
            at: app.now(),
        },
    });

    return {
        sessionId: Number(sessionId),
        schedule: JSON.parse(JSON.stringify(schedule)) as Schedule,
        meta: JSON.parse(JSON.stringify(meta)) as SessionMeta,
        created: true,
    };
}

function freshDelivery({ runIn, keepHome }: ParsedCreateInput) {
    return runIn === undefined && !keepHome;
}

function validateCreateInput(
    app: NadiApp,
    input: ParsedCreateInput,
    body: Record<string, unknown>,
) {
    if (
        body.program !== undefined ||
        (!input.program && input.text.startsWith("[routine program]"))
    ) {
        throw new HttpError(409, "Use routine create in chat to authorize a program.");
    }

    if (input.program && (input.bot.anchorNum !== input.program.spec.anchor || input.gate)) {
        throw new HttpError(409, "Program destination changed.");
    }

    validateRoutineModel(app, input.modelChoice, input.ownerChose && freshDelivery(input));
}

/** Owner-only: create a repeating routine in its own dedicated session with durable attemptId dedupe. */
export async function createRoutine(
    app: NadiApp,
    user: User,
    body: Record<string, unknown>,
    /**
     * `ownerChose`: the owner picked the chat in the app: it may be one that is already shared. A bot's tool never sets
     * this. `madeBy`: the bot whose tool makes it, which may not repeat a live routine's name or pass its limit.
     */
    {
        ownerChose = false,
        madeBy,
        program,
    }: { ownerChose?: boolean; madeBy?: string; program?: PreparedProgram } = {},
): Promise<RoutineCreateResponse> {
    const actor = unscopedOwner(app, user);
    const trigger = program?.spec.trigger;
    const input = {
        ...parseCreateInput(app, body, trigger),
        ownerChose,
        madeBy,
        program,
    };

    validateCreateInput(app, input, body);

    const receiptKey = `${actor.id}:${input.attemptId}`;
    const existingReceipt = (await app.harness.snapshot(SessionsDoc, context))?.routineCreates?.[
        receiptKey
    ];

    if (existingReceipt !== undefined) {
        if (existingReceipt.fingerprint !== input.fingerprint) {
            throw new HttpError(409, "That attemptId was already used for a different routine.");
        }

        const existing = await readExistingRoutine(app, existingReceipt, {
            id: input.bot.botId,
            name: input.bot.botName,
            anchor: input.bot.anchorNum,
        });

        if (existing === undefined) {
            throw new HttpError(
                410,
                "That routine was already cancelled. Use a new attemptId to create another.",
            );
        }

        return existing;
    }

    if (madeBy !== undefined) {
        await refuseBotClutter(app, madeBy, input.bot.anchorNum, input.title);
    }

    const started = await startProfileSession(
        app,
        actor,
        input.bot.anchorId,
        `routine-${input.attemptId}`,
    );
    const scheduleKey = `routine:${actor.id}:${input.attemptId}`;
    const content = app.commands.messageText(actor, `${SCHEDULED_PREFIX}${input.text}`);
    const committed = await app.harness.commit(
        (tx) =>
            commitRoutineInTx(app, tx, started.id, actor, input, receiptKey, scheduleKey, content),
        context,
    );

    if (committed.created && input.budget !== undefined) {
        app.spend.notifyLimitsChanged();
    }

    const budget = sessionBudgetOf(committed.meta);

    return {
        sessionId: committed.sessionId,
        sessionLink: `/s/${String(committed.sessionId)}`,
        bot: { id: input.bot.botId, name: input.bot.botName, anchor: input.bot.anchorNum },
        title: committed.meta.title ?? input.title,
        schedule: ownerScheduleView(committed.schedule),
        ...(budget === undefined ? {} : { budget }),
        outcomes: [...(committed.schedule.gateLog ?? [])].reverse(),
    };
}

/**
 * Owner-only: move a routine to another bot. Its chat's agent, folder and tools are fixed, so the routine is made again
 * in a new home chat of that bot with the same stored state (time, skips, pause, prompt, gate and its state, chat,
 * times, cap), and the old one is removed and its chat archived, in one commit. Its runs, history and spend stay with
 * the old chat; the new one counts from zero. Refused while a run of it is going. A retry returns the moved routine.
 */
export async function moveRoutine(
    app: NadiApp,
    user: User,
    home: ConversationId,
    scheduleId: string,
    botRef: unknown,
): Promise<RoutineCreateResponse> {
    const actor = unscopedOwner(app, user);

    if (!app.schedules.running) {
        throw new HttpError(409, "Schedules are turned off in Extensions.");
    }

    const bot = resolveBotAnchor(app, botRef);
    const botView = { id: bot.botId, name: bot.botName, anchor: bot.anchorNum };
    const receiptKey = `${String(home)}:${scheduleId}:${String(bot.anchorNum)}`;
    const done = (await app.harness.snapshot(SessionsDoc, context))?.routineMoves?.[receiptKey];

    if (done !== undefined) {
        const moved = await readExistingRoutine(app, done, botView);

        if (moved === undefined) {
            throw new HttpError(410, "That routine was moved, then removed.");
        }

        return moved;
    }

    const { meta: oldMeta } = await editableRoutine(app, home, scheduleId);

    if (oldMeta.profileSession?.anchor === bot.anchorNum) {
        throw new HttpError(400, "The routine already belongs to that bot.");
    }

    const started = await startProfileSession(
        app,
        actor,
        bot.anchorId,
        `move-${String(home)}-${scheduleId}-${String(bot.anchorNum)}`,
    );
    const committed = await app.harness.commit(async (tx) => {
        const catalogue = await tx.doc(SessionsDoc);
        const prior = catalogue.routineMoves?.[receiptKey];

        if (prior !== undefined) {
            return { receipt: prior, oldTask: undefined };
        }

        const oldDoc = await tx.doc(ScheduleDoc, home);
        const item = oldDoc.items[scheduleId];
        const from = catalogue.items[String(home)];
        const meta = catalogue.items[String(started.id)];

        if (item === undefined || from?.routine !== scheduleId) {
            throw new HttpError(404, "No such routine");
        }

        if (meta === undefined) {
            throw new HttpError(404, "The new routine chat is no longer present.");
        }

        if (item.ended !== undefined || item.finished !== undefined || item.times === 0) {
            throw new HttpError(409, "This routine already ran all its times: it cannot move.");
        }

        // Its latest sendings, scheduled or run now, by request: one still queued or running holds the move.
        const latest = [item.sent, item.history?.at(-1)].filter((run) => run !== undefined);
        let going = false;

        for (const run of latest) {
            const chat = (run.chat ?? Number(home)) as unknown as ConversationId;
            const status = (await tx.submissionByRequest(chat, run.requestId))?.status;

            going ||= status === "queued" || status === "placed";
        }

        if (
            going ||
            admittedUnsettled(item) ||
            (await reconcileGatePending(tx, home, item, app.now())) === "active" ||
            item.runAllocation !== undefined ||
            item.gateDecision?.phase === "decided"
        ) {
            throw new HttpError(409, "A run of this routine is going: move it once that run ends.");
        }

        const newDoc = await tx.doc(ScheduleDoc, started.id);
        const perRun = await copiedPerRun(app, tx, item, started.id);
        let id = randomUUID().slice(0, 6);

        while (Object.hasOwn(newDoc.items, id)) {
            id = randomUUID().slice(0, 6);
        }

        // Table writes from here: no table reads after this.
        const taskId = await tx.createTask(
            app.schedules.task,
            { scheduleId: id },
            { ownership: { kind: "conversation" }, background: true, conversationId: started.id },
        );
        const now = app.now();

        newDoc.items[id] = {
            id,
            text: item.text,
            content: item.content,
            next: item.next,
            ...(item.every === undefined ? {} : { every: item.every }),
            zone: item.zone,
            ...(item.by === undefined ? {} : { by: item.by }),
            ...(item.requestedBy === undefined ? {} : { requestedBy: item.requestedBy }),
            createdAt: now,
            runs: 0,
            taskId,
            key: `move:${receiptKey}`,
            ...(item.gate === undefined ? {} : { gate: item.gate }),
            ...(item.gateState === undefined ? {} : { gateState: copy(item.gateState) }),
            ...(item.script === undefined ? {} : { script: item.script }),
            ...movedRoutineDelivery(item, perRun),
            ...(item.paused === undefined ? {} : { paused: { ...item.paused } }),
            ...(item.ownerSkips === undefined ? {} : { ownerSkips: [...item.ownerSkips] }),
            ...(item.times === undefined ? {} : { times: item.times }),
            ...(item.drop === undefined ? {} : { drop: item.drop }),
        };
        meta.title = from.title ?? bot.botName;
        meta.autoTitle = "manual";
        meta.routine = id;
        const oldBot =
            from.profileSession === undefined
                ? undefined
                : catalogue.items[String(from.profileSession.anchor)]?.bot?.id;

        meta.movedFrom = {
            session: Number(home),
            ...(oldBot === undefined ? {} : { bot: oldBot }),
        };

        if (from.budget !== undefined) {
            meta.budget = from.budget;
        }

        if (from.tokenBudget !== undefined) {
            meta.tokenBudget = from.tokenBudget;
        }

        if (from.routineMadeBy !== undefined) {
            meta.routineMadeBy = { ...from.routineMadeBy };
        }

        meta.updatedAt = now;
        delete oldDoc.items[scheduleId];
        archiveRoutineHome(from);
        from.updatedAt = now;
        const receipt = {
            sessionId: Number(started.id),
            scheduleId: id,
            anchor: bot.anchorNum,
            fingerprint: "move",
            at: now,
        };

        catalogue.routineMoves = pruneReceipts({
            ...(catalogue.routineMoves ?? {}),
            [receiptKey]: receipt,
        });

        return { receipt, oldTask: item.taskId };
    }, context);

    // The old schedule is gone: its task ends at its next wake; this ends it now.
    if (committed.oldTask !== undefined) {
        await app.harness.abortTask(committed.oldTask, context).catch(() => undefined);
    }

    app.spend.notifyLimitsChanged();
    const moved = await readExistingRoutine(app, committed.receipt, botView);

    if (moved === undefined) {
        throw new HttpError(410, "That routine was moved, then removed.");
    }

    return moved;
}

async function editableRoutine(app: NadiApp, home: ConversationId, id: string) {
    const item = (await app.schedules.list(home)).find((s) => s.id === id);
    const meta = app.sessionMeta(home);

    if (!item || meta?.routine !== id) {
        throw new HttpError(404, "No such routine");
    }

    legacyOnly(item);

    return { item, meta };
}

function movedRoutineDelivery(item: Schedule, perRun: Schedule["perRun"]) {
    return {
        ...(item.runIn === undefined ? {} : { runIn: copy(item.runIn) }),
        ...(perRun === undefined ? {} : { perRun }),
        ...(item.deliver === undefined ? {} : { deliver: copy(item.deliver) }),
        ...(item.modelChoice ? { modelChoice: item.modelChoice } : {}),
    };
}

function movedFromView(
    catalogue: Readonly<Record<string, SessionMeta>>,
    from: NonNullable<SessionMeta["movedFrom"]>,
) {
    const botName =
        from.bot === undefined
            ? undefined
            : Object.values(catalogue).find((meta) => meta.bot?.id === from.bot)?.bot?.name;

    return { sessionId: from.session, ...(botName === undefined ? {} : { botName }) };
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function runInView(app: NadiApp, to: RoutineChat) {
    const { chat } = to;
    const id = chat as unknown as ConversationId;
    const meta = app.sessionMeta(id);

    return {
        sessionId: chat,
        title: meta?.title ?? meta?.bot?.name ?? `Session ${String(chat)}`,
        ...(refusedChat(app, to) === undefined ? {} : { gone: true as const }),
    };
}

function deliveryFields(
    app: NadiApp,
    { program, programAttempt, programPlan, script, runIn, ended, times, drop, finished }: Schedule,
) {
    return {
        ...(program
            ? {
                  program: {
                      ...(program.trigger ? { hook: program.id } : {}),
                      revision: program.revision,
                      pending: !!programAttempt,
                      held: !!programPlan?.hold,
                      path: "~/" + programPath(program).join("/"),
                  },
              }
            : {}),
        ...(program?.trigger ? { repeat: "Webhook" } : {}),
        ...(ended === undefined ? {} : { ended }),
        ...(times === undefined ? {} : { times }),
        ...(drop === undefined ? {} : { drop }),
        ...(finished === undefined ? {} : { finished }),
        ...(script === undefined ? {} : { script }),
        ...(runIn === undefined ? {} : { runIn: runInView(app, runIn) }),
    };
}

const LATEST_RUN_CHATS = 5;

function runChatsOf(
    catalogue: Readonly<Record<string, SessionMeta>>,
    home: string,
    schedule: Schedule,
) {
    const runChats = Object.entries(catalogue)
        .filter(
            ([, meta]) =>
                meta.routineRun?.home === Number(home) &&
                meta.routineRun.schedule === schedule.id &&
                meta.routineRun.admitted === true &&
                // A run settled quietly left an empty chat, archived (`Schedules.quietEnded`): nothing to open.
                !(meta.routineQuiet !== undefined && chatIsArchived(meta)),
        )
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

function routineSpent(app: NadiApp, home: ConversationId, budget: RoutineBudget): number {
    const total = app.spend.routineTotal(home);

    return budget.unit === "tokens" ? total.tokens : total.cost;
}

function routineHoldFields(app: NadiApp, chat: ConversationId, schedule: Schedule) {
    const { admissionError } = schedule;
    const held = app.schedules.waits(chat, schedule)
        ? "the session tools are off"
        : app.schedules.held(chat, schedule);

    return {
        ...(held === undefined || held === admissionError ? {} : { held }),
        ...(admissionError === undefined ? {} : { admissionError }),
    };
}

function cronRoutineRow(
    app: NadiApp,
    catalogue: Readonly<Record<string, SessionMeta>>,
    idStr: string,
    meta: SessionMeta,
    schedule: Schedule,
): CronRoutineRow {
    const conversationId = Number(idStr) as unknown as ConversationId;
    const anchor =
        meta.profileSession === undefined
            ? meta.bot
            : catalogue[String(meta.profileSession.anchor)]?.bot;
    const gateLog = [...(schedule.gateLog ?? [])].reverse();
    const budget = sessionBudgetOf(meta);

    return {
        sessionId: Number(idStr),
        sessionLink: `/s/${idStr}`,
        title: meta.title ?? anchor?.name ?? "Routine",
        ...(anchor === undefined ? {} : { botId: anchor.id, botName: anchor.name }),
        scheduleId: schedule.id,
        ...(meta.routine === schedule.id ? { routine: true as const } : {}),
        ...(meta.movedFrom === undefined
            ? {}
            : { movedFrom: movedFromView(catalogue, meta.movedFrom) }),
        ...(meta.routine === schedule.id &&
        schedule.script !== true &&
        app.spend.routineCapReached(conversationId) !== undefined
            ? { capReached: true as const }
            : {}),
        text: schedule.text,
        ...(schedule.every === undefined ? {} : { repeat: describeRepeat(schedule.every) }),
        next: schedule.next,
        zone: schedule.zone,
        runs: schedule.runs,
        gate: schedule.gate,
        ...deliveryFields(app, schedule),
        ...runChatsOf(catalogue, idStr, schedule),
        ...(budget === undefined
            ? {}
            : { budget, spent: routineSpent(app, conversationId, budget) }),
        ...routineHoldFields(app, conversationId, schedule),
        lastOutcome: gateLog[0],
        gateLog,
        upcoming: [],
    };
}

const UPCOMING_SHOWN = 5;

/** The next times as the page shows them, each skip and early run matched to its time by the scheduler's own rule. */
function ownerTimingFields(schedule: Schedule) {
    const over = schedule.ended !== undefined || schedule.finished !== undefined;
    const upcoming = over ? [] : upcomingTimes(schedule, UPCOMING_SHOWN).slice(0, schedule.times);
    const replaced = new Set(schedule.history?.map((run) => run.replaced));
    const skips = upcoming.filter((at) => skippedAs(schedule, at) !== undefined);
    const early = skips.filter((at) => replaced.has(skippedAs(schedule, at)));

    return {
        ...(schedule.every === undefined ? {} : { every: schedule.every }),
        ...(schedule.paused === undefined ? {} : { paused: true as const }),
        ...(skips.length === 0 ? {} : { ownerSkips: skips }),
        ...(early.length === 0 ? {} : { ranEarly: early }),
        lastRunAt: schedule.history?.at(-1)?.at,
        upcoming,
    };
}

/** What the routine page saves in one go; each field left out stays as it is. */
type RoutineEdit = {
    when?: { next: number; every?: Repeat };
    text?: string;
    title?: string;
    /** `null`: no cap. */
    budget?: RoutineBudget | null;
    /** Runs left; `null`: it goes on. */
    times?: number | null;
    drop?: boolean;
};

function parseRoutineEdit(app: NadiApp, current: Schedule, body: Record<string, unknown>) {
    const edit: RoutineEdit = {};
    const script = current.script === true;

    if (body.when !== undefined) {
        const { parsed } = parseRoutineWhen(
            app,
            body.when,
            current.zone,
            script || current.gate === undefined,
        );
        const same =
            JSON.stringify(parsed.every ?? null) === JSON.stringify(current.every ?? null) &&
            (parsed.every !== undefined || parsed.next === current.next);

        if (!same) {
            edit.when = {
                next: parsed.next,
                ...(parsed.every === undefined ? {} : { every: parsed.every }),
            };
        }
    }

    if (body.text !== undefined) {
        if (script) {
            throw new HttpError(400, "A script-only routine sends no prompt.");
        }

        const text = typeof body.text === "string" ? body.text.trim() : "";
        const max = app.config.limit("scheduledTextChars");

        if (text === "") {
            throw new HttpError(400, "Say what the routine should send.");
        }

        if (text.length > max) {
            throw new HttpError(413, `Scheduled messages are limited to ${max} characters.`);
        }

        edit.text = text;
    }

    if (body.title !== undefined) {
        const title = typeof body.title === "string" ? body.title.replace(/\s+/g, " ").trim() : "";

        if (title === "") {
            throw new HttpError(400, "Give the routine a name.");
        }

        edit.title = title.slice(0, MAX_TITLE);
    }

    if (Object.hasOwn(body, "budget")) {
        if (script && body.budget !== null) {
            throw new HttpError(400, "A script-only routine runs no model: it has no spend cap.");
        }

        edit.budget = parseRoutineBudget(body.budget) ?? null;
    }

    if (Object.hasOwn(body, "times")) {
        edit.times = parseTimes(body.times) ?? null;
    }

    if (body.drop !== undefined) {
        edit.drop = body.drop === true;
    }

    const every = edit.when === undefined ? current.every : edit.when.every;

    // An ungated prompt routine at one time runs once.
    if (!script && every === undefined) {
        const times = edit.times === undefined ? current.times : edit.times;

        if (times !== 1 && (edit.when !== undefined || edit.times !== undefined)) {
            edit.times = onceTimes(edit.times ?? undefined);
        }
    } else if (script && every === undefined) {
        const times = edit.times === undefined ? current.times : edit.times;

        // A script at one time runs once: a count it keeps is one.
        if (times !== undefined && times !== null && times !== 1) {
            edit.times = onceTimes(edit.times ?? undefined);
        }
    }

    return edit;
}

/**
 * Owner-only: change a routine's time, prompt, name or spend cap from its page, in one commit for its schedule and its
 * session, so a restart never keeps half of a Save.
 */
export async function editRoutine(
    app: NadiApp,
    user: User,
    conversationId: ConversationId,
    scheduleId: string,
    body: Record<string, unknown>,
): Promise<RoutineScheduleView> {
    unscopedOwner(app, user);

    if (!app.schedules.running) {
        throw new HttpError(409, "Schedules are turned off in Extensions.");
    }

    const { item: current } = await editableRoutine(app, conversationId, scheduleId);
    const edit = parseRoutineEdit(app, current, body);
    const by = current.by === undefined ? undefined : app.config.userById(current.by);

    if (edit.text !== undefined && current.by !== undefined && by === undefined) {
        throw new HttpError(409, "Whoever set up this routine is gone: its prompt cannot change.");
    }

    const saved = await app.harness.commit(async (tx) => {
        const item = (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];
        const catalogue = await tx.doc(SessionsDoc);
        const meta = catalogue.items[String(conversationId)];

        if (item === undefined || meta?.routine !== scheduleId) {
            throw new HttpError(404, "No such routine");
        }

        if (item.ended !== undefined) {
            throw new HttpError(409, "This one-time routine already ran.");
        }

        if (item.finished !== undefined || item.times === 0) {
            throw new HttpError(409, "This routine has run all its times.");
        }

        // A gate attached since the page loaded: a gated routine with a prompt must repeat.
        if (
            edit.when !== undefined &&
            edit.when.every === undefined &&
            item.script !== true &&
            item.gate !== undefined
        ) {
            throw new HttpError(
                409,
                "A gated routine must repeat: the routine changed, reload it.",
            );
        }

        // First: it may signal the schedule's task, which has to come before this commit's writes.
        if (edit.when !== undefined) {
            await app.schedules.moveTimeInTx(tx, item, edit.when);
        }

        if (edit.text !== undefined) {
            const marked = `${SCHEDULED_PREFIX}${edit.text}`;

            item.text = edit.text;
            item.content = by === undefined ? marked : app.commands.messageText(by, marked);
        }

        if (edit.title !== undefined && edit.title !== meta.title) {
            meta.title = edit.title;
            meta.titleRevision = (meta.titleRevision ?? 0) + 1;
            meta.autoTitle = "manual";
            delete meta.naming;
        }

        if (edit.times === null) {
            delete item.times;
            delete item.drop;
        } else if (edit.times !== undefined) {
            item.times = edit.times;
        }

        if (edit.drop === false) {
            delete item.drop;
        } else if (edit.drop === true && item.times !== undefined) {
            item.drop = true;
        }

        if (edit.budget === null) {
            delete meta.budget;
            delete meta.tokenBudget;
        } else if (edit.budget !== undefined) {
            applyRoutineBudget(meta, edit.budget);
        }

        meta.updatedAt = app.now();

        return JSON.parse(JSON.stringify(item)) as Schedule;
    }, context);

    if (edit.budget !== undefined) {
        app.spend.notifyLimitsChanged();
    }

    return ownerScheduleView(saved);
}

/** Same owner and catalogue rules for the sidebar and the timed calendar. */
export async function* routineSchedules(app: NadiApp, user: User) {
    unscopedOwner(app, user);
    const catalogue = app.sessionCatalogue();

    for (const [idStr, meta] of Object.entries(catalogue)) {
        const conversationId = Number(idStr) as unknown as ConversationId;

        for (const schedule of await app.schedules.list(conversationId)) {
            if (
                meta.routine === schedule.id ||
                (meta.routine === undefined &&
                    meta.routineRun === undefined &&
                    !chatIsArchived(meta) &&
                    schedule.ended === undefined &&
                    schedule.finished === undefined &&
                    schedule.times !== 0)
            ) {
                yield { row: cronRoutineRow(app, catalogue, idStr, meta, schedule), schedule };
            }
        }
    }
}

/** Owner-only: Cron routines, upcoming in-session Schedules, and Hooks summary for the sidebar Routines section. */
export async function listRoutines(
    app: NadiApp,
    user: User,
    ownerFields?: (row: CronRoutineRow, schedule: Schedule) => Promise<void>,
): Promise<RoutinesListResponse> {
    const actor = unscopedOwner(app, user);
    const cron: CronRoutineRow[] = [];
    const schedules: CronRoutineRow[] = [];

    for await (const { row, schedule } of routineSchedules(app, user)) {
        Object.assign(row, ownerTimingFields(schedule));

        if (row.routine) {
            await ownerFields?.(row, schedule);
            cron.push(row);
        } else {
            schedules.push(row);
        }
    }

    // Ended ones go last, the latest first.
    cron.sort(
        (a, b) =>
            Number(a.ended !== undefined || a.finished !== undefined) -
                Number(b.ended !== undefined || b.finished !== undefined) ||
            (a.ended === undefined && a.finished === undefined ? a.next - b.next : b.next - a.next),
    );
    schedules.sort((a, b) => a.next - b.next || a.sessionId - b.sessionId);
    const hooks = (await app.hooks.list(actor)).map((hook) => {
        const target = hook.target as unknown as ConversationId;
        const targetTitle = app.sessionMeta(target)?.title ?? "New session";
        const lastOutcome = hook.gateLog?.[0];

        return { ...hook, targetTitle, ...(lastOutcome === undefined ? {} : { lastOutcome }) };
    });

    return { cron, schedules, hooks };
}
