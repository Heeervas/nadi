/** Durable Noise filter (#8) and per-bot Proactivity level (`x.nadi.attention`). Core-only. */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AssistantEntry,
    type ConversationHandle,
    type ConversationId,
    defineSignal,
    defineTask,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import { num, obj } from "@earendil-works/pi-schema";
import type { NadiApp } from "../app.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../models/providers/models.ts";
import { checkedSpeed, type RequestSpeed } from "../models/providers/request-speed.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { parseProfileModel } from "../nadi/bots/profile-model.ts";
import { assertNoPendingOmPlacementInTx } from "../nadi/computer/host-cutover.ts";
import { admitWake } from "../nadi/context/cold-resume.ts";
import type { User } from "../runtime/config.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import { nextClockTime } from "../runtime/when.ts";
import { requestFor } from "../sessions/submissions/requests.ts";
import { type SessionMeta, SessionsDoc, UserAttentionDoc } from "../storage/docs.ts";
import { composeBoundRoutine } from "./alerts.ts";
import {
    type AttentionDispatch,
    AttentionDoc,
    type AttentionItem,
    type AttentionSettings,
} from "./attention-doc.ts";
import { pulsesTold, summaryInput } from "./daily-summary.ts";
import { type BotPulseState, PulseLogDoc } from "./pulse-log.ts";
import type { PushMessage } from "./push.ts";

export type RoutineProvenance = {
    home: ConversationId;
    scheduleId: string;
    requestId?: string;
    program?: boolean;
};

const BURST_MS = 60_000;
const DEFER_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const RETRY_BASE_MS = 10_000;
const MAX_RETRIES = 3;
const AUTO_MUTE_AFTER = 3;
const MAX_ITEMS = 200;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const TRUSTS = ["cautious", "balanced", "autonomous"] as const;
const DEFAULTS: AttentionSettings = {
    dailyCap: 3,
    quietHours: { enabled: false, start: "22:00", end: "08:00" },
    eveningDigest: { enabled: true, time: "20:00" },
};
const Wake = defineSignal({
    name: "x.nadi.attention.wake",
    version: 1,
    schema: obj({ rev: num() }),
});
const DONE = { status: "terminal", outcome: { status: "completed", result: null } } as const;

type Doc = ReturnType<typeof AttentionDoc.definition.initial>;
type Ready = AttentionItem & { message: PushMessage };
type Send = AttentionDispatch["sends"][number];
type Trust = (typeof TRUSTS)[number];
type State = { phase: "wait" | "flush"; attempt?: number };
export type ProactivityLevel = "off" | "low" | "medium" | "high";
const LEVEL_OF: Record<Trust, ProactivityLevel> = {
    cautious: "low",
    balanced: "medium",
    autonomous: "high",
};

/** The one reading of a bot's Proactivity: Off unless the owner turned pulses on, whatever its stored trust says. */
export function botProactivityLevel(bot: Pick<BotProfile, "proactivity"> | undefined) {
    const p = bot?.proactivity;

    return p?.pulse === true ? LEVEL_OF[p.trust] : "off";
}

const has = Object.hasOwn;
const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (now: number, clock: string) => nextClockTime(now, clock, undefined, tz());
const dayOf = (moment: number) => new Date(moment).toLocaleDateString("en-CA", { timeZone: tz() });
const inQuietHours = (s: AttentionSettings, now: number) =>
    s.quietHours.enabled && at(now, s.quietHours.end) < at(now, s.quietHours.start);
const isClock = (v: unknown) => typeof v === "string" && CLOCK.test(v);
const isTok = (v: unknown, n: number) =>
    typeof v === "string" && v.length > 0 && v.length <= n && !/\s/.test(v);
const isObj = (v: unknown, keys: object): v is Record<string, unknown> =>
    Boolean(v && typeof v === "object" && !Array.isArray(v)) &&
    Object.keys(v as object).every((k) => has(keys, k));

const assert = (ok: boolean, why: string, status = 400, field?: string) => {
    if (!ok) {
        throw new HttpError(status, why, field);
    }
};

const ownerCheck = (u: User) =>
    assert(u.role === "owner" && u.sessions === undefined, "Owner only.", 403);

const activeBot = (m: SessionMeta | undefined) => {
    assert(Boolean(m?.bot && !m.archived && !m.bot.fileClaimReleased), "No active bot here.", 404);

    return m!.bot!;
};

const rows = (items: AttentionItem[] = []) =>
    items.map(({ message, ...i }) => ({ ...i, title: message?.title }));

/** The Daily summary time that last passed and still waits for its summary; undefined while it is off or done. */
const summaryTime = (d: Pick<Doc, "settings" | "summaryAt">, now: number) => {
    const s = d.settings ?? DEFAULTS;
    const before = at(now - DAY_MS, s.eveningDigest.time);
    // On a 23-hour day the time after "24 hours ago" can be yesterday's while today's has passed too.
    const after = at(before, s.eveningDigest.time);
    const last = after <= now ? after : before;

    return s.eveningDigest.enabled && last <= now && (d.summaryAt ?? 0) < last ? last : undefined;
};

const earliestDue = (d: Doc) => {
    const m = d.items.reduce(
        (acc, i) => (i.stage === "held" ? acc : Math.min(acc, i.due)),
        Infinity,
    );

    return Number.isFinite(m) ? m : undefined;
};

const burstDue = (d: Doc, now: number) =>
    d.items.find((i) => i.stage === "soon" && i.due > now && i.due <= now + BURST_MS)?.due ??
    now + BURST_MS;
const sourceOf = (chat: ConversationId, meta: SessionMeta | undefined, p?: RoutineProvenance) => ({
    botChat: Number(p?.home ?? meta?.routineRun?.home ?? chat),
    source: p
        ? `${p.home}:${p.scheduleId}`
        : `${meta?.routineRun?.home ?? chat}:${meta?.routineRun?.schedule ?? meta?.routine ?? "chat"}`,
});

const sleep = (doc: Doc, until: number, checkpoint: State) => {
    doc.wakeAt = until;

    return {
        status: "sleeping" as const,
        until,
        signals: [Wake.key(`${doc.wakeRev ?? 0}:${until}`)],
        checkpoint,
    };
};

function checkedSettings(saved: AttentionSettings, patch: unknown): AttentionSettings {
    assert(isObj(patch, DEFAULTS), "Unknown attention setting.");
    const b = patch as Record<string, unknown>;

    assert(
        b.quietHours === undefined || isObj(b.quietHours, saved.quietHours),
        "Invalid Do not disturb.",
        400,
        "quietHours.enabled",
    );
    assert(
        b.eveningDigest === undefined || isObj(b.eveningDigest, saved.eveningDigest),
        "Invalid Daily summary.",
        400,
        "eveningDigest.enabled",
    );
    const q = { ...saved.quietHours, ...(b.quietHours as object) };
    const d = { ...saved.eveningDigest, ...(b.eveningDigest as object) };
    const cap = has(b, "dailyCap") ? b.dailyCap : saved.dailyCap;

    assert(
        Number.isSafeInteger(cap) && Number(cap) >= 0 && Number(cap) <= 50,
        "Daily limit: 0 to 50.",
        400,
        "dailyCap",
    );
    assert(typeof q.enabled === "boolean", "Must be on or off.", 400, "quietHours.enabled");
    assert(typeof d.enabled === "boolean", "Must be on or off.", 400, "eveningDigest.enabled");
    assert(isClock(q.start), "Time must look like 22:00.", 400, "quietHours.start");
    assert(isClock(q.end), "Time must look like 08:00.", 400, "quietHours.end");
    assert(isClock(d.time), "Time must look like 20:00.", 400, "eveningDigest.time");

    return { dailyCap: cap as number, quietHours: q, eveningDigest: d };
}

function formatSend(items: Ready[]): Send {
    const n = `${items.length} update${items.length === 1 ? "" : "s"}`;
    const { chat, message } = items.at(-1)!;
    const title = items.length === 1 ? message.title : `${n} · ${message.title}`;

    return { chat, message: { ...message, title }, countCap: true };
}

type Sleeper = Awaited<ReturnType<Tx["task"]>> | undefined;

const readSleeper = async (tx: Tx, taskId: string | undefined): Promise<Sleeper> =>
    taskId ? tx.task(Number(taskId) as unknown as TaskId) : undefined;

async function checkSleeper(tx: Tx, t: Sleeper, rev?: number) {
    const st = t?.state.status;
    const alive = Boolean(t && !t.abortRequested && st !== "completing" && st !== "terminal");
    const key =
        alive && rev !== undefined && st === "sleeping"
            ? t!.state.signals?.find((s) => s.signal === Wake.name)?.key
            : undefined;

    if (key !== undefined) {
        await tx.signal(t!.id, Wake, key, { rev: rev! });
    }

    return alive;
}

export class Attention {
    readonly #app: NadiApp;
    #flushing: Promise<void> = Promise.resolve();
    #seq = 0;
    #summaryTried?: number;

    readonly task = defineTask<Record<string, never>, State, null>({
        name: "x.nadi.attention-wake",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
            wait: (t, rt, ctx) => rt.commit((tx) => this.#wait(tx, String(t.id), rt.now()), ctx),
            flush: async (t, rt, ctx) => {
                const n = (t.state.checkpoint as State | undefined)?.attempt ?? 0;

                try {
                    await this.flush(String(t.id));
                    await rt.commit((tx) => this.#wait(tx, String(t.id), rt.now()), ctx);
                } catch (err) {
                    this.#app.log(`attention flush failed (#${n + 1}): ${describe(err)}`);
                    await rt.commit((tx) => this.#retry(tx, n, rt.now()), ctx);
                }
            },
        },
        abort: (_t, rt, ctx) =>
            rt.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
    });

    constructor(app: NadiApp) {
        this.#app = app;
    }

    /** Stored routine cards may name only the chat that published them. */
    routineSource(sessionId: number | undefined) {
        if (sessionId === undefined) {
            return undefined;
        }

        const chat = sessionId as ConversationId;
        const meta = this.#app.sessionMeta(chat);

        return meta?.routineRun || meta?.routine ? sourceOf(chat, meta).source : undefined;
    }

    /** Originating routine provenance; undefined for human turns and explicit reminders. */
    resolveRoutine(id: ConversationId): RoutineProvenance | undefined {
        const s = this.#app.attribution.scheduleSendingOf?.(id);
        const sc = s ? this.#app.spend.scheduleOf?.(s.task) : undefined;

        return s && sc && this.#app.sessionMeta(sc.home)?.routine === sc.id
            ? { home: sc.home, scheduleId: sc.id, requestId: s.requestId, program: sc.program }
            : undefined;
    }

    offer(chat: ConversationId, message?: PushMessage, prov?: RoutineProvenance): Promise<void> {
        return new Promise((res, rej) =>
            setImmediate(() => void this.#enqueue(chat, message, prov).then(res, rej)),
        );
    }

    async #enqueue(chat: ConversationId, message?: PushMessage, prov?: RoutineProvenance) {
        let title: string | undefined;

        if (!message && prov?.requestId) {
            const owner = ownerOf(this.#app);

            if (owner && (await this.#app.sessionTools.reportsOn(chat, owner.id))) {
                return;
            }

            const failed = await this.#app.schedules.failedSending(chat).catch(() => undefined);

            if (failed) {
                return this.#app.alerts.pushRoutineFailed(chat, failed);
            }

            title = await this.#app.conversationTitle(chat);
        }

        const opt = { message, prov, title };
        const bypass = await this.#app.harness.commit((tx) => this.#take(tx, chat, opt), context);

        if (bypass) {
            await this.#app.alerts.sendDone(chat, bypass, true);
        }
    }

    async #wait(tx: Tx, taskId: string, now: number) {
        const doc = await tx.doc(AttentionDoc);

        if (doc.wakeTaskId !== taskId) {
            return DONE;
        }

        const due = earliestDue(doc);

        if (doc.dispatching || (due !== undefined && now >= due)) {
            doc.wakeAt = due ?? now;

            return { status: "running", checkpoint: { phase: "flush", attempt: 0 } } as const;
        }

        if (due === undefined) {
            delete doc.wakeAt;
            delete doc.wakeTaskId;

            return DONE;
        }

        return sleep(doc, due, { phase: "wait" });
    }

    async #retry(tx: Tx, n: number, now: number) {
        const doc = await tx.doc(AttentionDoc);

        if (n + 1 < MAX_RETRIES) {
            return sleep(doc, now + RETRY_BASE_MS * (n + 1), { phase: "flush", attempt: n + 1 });
        }

        delete doc.dispatching;
        doc.items
            .filter((i) => i.stage !== "held" && i.due <= now)
            .forEach((i) => (i.due = now + DEFER_MS));

        return { status: "running", checkpoint: { phase: "wait" } } as const;
    }

    async #bind(tx: Tx, chat: ConversationId, prov: RoutineProvenance, title: string) {
        const sub = await tx.submissionByRequest(chat, prov.requestId!);

        if (sub?.type !== "input" || sub.status !== "done" || sub.answer === undefined) {
            return undefined;
        }

        const answerId = Number(sub.answer);
        const quiet = this.#app.sessionMeta(chat)?.routineQuiet?.requestId === prov.requestId;
        const done = composeBoundRoutine(
            chat,
            title,
            await tx.entry(AssistantEntry, sub.answer),
            answerId,
            {
                quiet,
                program: prov.program,
            },
        );

        return done ? { ...done, answerId } : undefined;
    }

    async #take(
        tx: Tx,
        chat: ConversationId,
        opt: { message?: PushMessage; prov?: RoutineProvenance; title?: string },
    ) {
        const { message, prov, title } = opt;
        const doc = await tx.doc(AttentionDoc);
        const now = this.#app.now();
        const { botChat, source } = sourceOf(chat, this.#app.sessionMeta(chat), prov);
        const bound =
            !message && prov?.requestId && title !== undefined
                ? await this.#bind(tx, chat, prov, title)
                : undefined;

        if (bound?.failed) {
            return bound.message;
        }

        const msg = message ?? bound?.message;

        if (!msg || doc.muted[source] !== undefined) {
            return undefined;
        }

        const req = prov?.requestId;

        doc.items = doc.items.filter((i) => !(req && i.requestId === req)).slice(-(MAX_ITEMS - 1));
        doc.items.push({
            id: `${chat}-${now}-${++this.#seq}`,
            chat: Number(chat),
            botChat,
            source,
            at: now,
            due: burstDue(doc, now),
            stage: "soon",
            ...(req ? { requestId: req } : {}),
            ...(bound?.answerId === undefined ? {} : { answerId: bound.answerId }),
            message: msg,
        });
        await this.#arm(tx, doc, now);

        return undefined;
    }

    flush(taskId?: string): Promise<void> {
        return (this.#flushing = this.#flushing
            .catch(() => {})
            .then(() => this.#flushOnce(taskId)));
    }

    async #flushOnce(taskId?: string): Promise<void> {
        const main = await this.#summaryChat();
        const batch = await this.#app.harness.commit(
            (tx) => this.#prepare(tx, taskId, main),
            context,
        );
        const ownerId = batch ? ownerOf(this.#app)?.id : undefined;

        if (!batch) {
            return;
        }

        for (const s of ownerId ? batch.sends : []) {
            await this.#app.alerts.push(ownerId!, s.chat as never, "routine", s.message);
        }

        await this.#app.harness.commit((tx) => this.#finalize(tx, batch, taskId), context);
    }

    #canPush(ownerId: string | undefined) {
        const st = this.#app.pushStore;

        return Boolean(
            ownerId && st?.prefs(ownerId).routine && st.subscriptions(ownerId).length > 0,
        );
    }

    async #summaryChat(): Promise<ConversationHandle | undefined> {
        const main = this.#app.sessionTools.mainBotSession();

        return main === undefined ? undefined : this.#app.harness.conversation(main, context);
    }

    /** Read in the admission commit, before its write: whether the main bot may get this day's input now. */
    async #admissible(tx: Tx, main: ConversationId, owner: User, requestId: string) {
        const app = this.#app;

        if (
            app.pausedAll !== undefined ||
            !app.sessionTools.available(owner) ||
            app.spend.heldBack(main, owner.id) !== undefined ||
            (await tx.submissionByRequest(main, requestId)) !== undefined
        ) {
            return false;
        }

        // An unused main bot with a pending Host or Docker move gets no first turn from here.
        return assertNoPendingOmPlacementInTx(app, tx, main).then(
            () => true,
            () => false,
        );
    }

    /**
     * The Daily summary, once per day: one input in the main bot's chat with the day's traces, admitted in the commit
     * that drops the staged items it carries. Nothing produced: no input. Stop all, no main bot to reach, or this day's
     * input already there: nothing is consumed and the items wait for the next summary time. A day left unwritten is
     * tried again by any later flush, then with its pulse lines only; unwritten pulse lines go into the next summary.
     * Admission is delivery: a turn that then fails or is stopped shows in that chat, and its day is not retried.
     * A time moved to one already passed today is due at once; staged items wait for its next occurrence.
     */
    async #summarize(tx: Tx, doc: Doc, now: number, staged: Ready[], main?: ConversationHandle) {
        const app = this.#app;
        const s = doc.settings ?? DEFAULTS;
        const owner = ownerOf(app);
        const due = summaryTime(doc, now);
        const names = new Map(app.bots.list().map(({ bot }) => [bot.id, bot.name]));
        const content =
            due === undefined || this.#deferUntil(s, now) !== undefined
                ? undefined
                : summaryInput({
                      items: staged,
                      pulses: (await tx.doc(PulseLogDoc)).bots,
                      since: doc.summaryAt ?? due - DAY_MS,
                      until: due,
                      botName: (id) => names.get(id),
                      chatBotName: (chat) => app.bots.of(chat as never)?.name,
                  });
        // One per day of the summary time itself, also when Do not disturb moved the pass past midnight.
        const requestId = requestFor(owner?.id ?? "", `summary-${dayOf(due ?? now)}`);

        if (
            content === undefined ||
            owner === undefined ||
            main === undefined ||
            !(await this.#admissible(tx, main.id, owner, requestId))
        ) {
            staged.forEach((i) => (i.due = at(now, s.eveningDigest.time)));

            return;
        }

        // Queued behind the main bot's running turn; the chat's normal cold resume applies.
        await admitWake(app, tx, main, { type: "input", content, whenBusy: "followUp", requestId });
        doc.summaryAt = due;
        doc.items = doc.items.filter((i) => !staged.includes(i as Ready));
    }

    /**
     * From the pulse engine's tick: a day with nothing staged has no sleeper, so the summary's time is noticed here,
     * once per summary time (a restart tries again), when a pulse told something since the last summary.
     */
    async summaryTick(pulses: Record<string, BotPulseState>, now: number): Promise<void> {
        const stored = await this.#app.harness.snapshot(AttentionDoc, context);
        const doc: Pick<Doc, "settings" | "summaryAt"> = stored ?? {};
        const due = summaryTime(doc, now);

        if (
            due === undefined ||
            due === this.#summaryTried ||
            this.#deferUntil(doc.settings ?? DEFAULTS, now) !== undefined ||
            !pulsesTold(pulses, { since: doc.summaryAt ?? due - DAY_MS, until: due })
        ) {
            return;
        }

        await this.flush();
        this.#summaryTried = due;
    }

    async #prepare(
        tx: Tx,
        taskId?: string,
        main?: ConversationHandle,
    ): Promise<AttentionDispatch | undefined> {
        const doc = await tx.doc(AttentionDoc);

        if (doc.dispatching) {
            return JSON.parse(JSON.stringify(doc.dispatching)) as AttentionDispatch;
        }

        const now = this.#app.now();
        const ownerId = ownerOf(this.#app)?.id;
        const seen = ownerId ? (await tx.doc(UserAttentionDoc)).users[ownerId]?.seen : undefined;
        const sessions = (await tx.doc(SessionsDoc)).items;

        if (!doc.day || now >= doc.day.resetAt) {
            doc.day = { resetAt: at(now, "00:00"), sent: 0 };
        }

        doc.items = doc.items.filter((i) => this.#live(i, doc, seen, sessions));
        const b = { soon: [] as Ready[], digest: [] as Ready[] };

        for (const i of doc.items as Ready[]) {
            const dst = i.due <= now && i.message ? this.#route(i, doc, now) : undefined;

            if (dst) {
                b[dst].push(i);
            }
        }

        // Read before the admission: Pi Durable takes no task read after a write in the same commit.
        const sleeper =
            doc.wakeTaskId === taskId ? undefined : { task: await readSleeper(tx, doc.wakeTaskId) };

        // Before the push gate: what waits for the summary reaches the main bot's chat without a push subscription.
        await this.#summarize(tx, doc, now, b.digest, main);
        const gone = b.soon.map((i) => i.id);

        if (!this.#canPush(ownerId) || !gone.length) {
            return this.#drop(tx, doc, now, gone, taskId, sleeper);
        }

        const batch: AttentionDispatch = { sends: [formatSend(b.soon)], itemIds: gone };

        doc.dispatching = batch;

        return batch;
    }

    #live(
        i: AttentionItem,
        doc: Doc,
        seen: Record<string, number> | undefined,
        sessions: Record<string, SessionMeta>,
    ) {
        const over =
            i.answerId !== undefined &&
            this.#app.attribution.lastAuthorEntryOf(i.chat as never) > i.answerId;

        return Boolean(
            i.message &&
            !over &&
            doc.muted[i.source] === undefined &&
            (seen?.[String(i.chat)] ?? 0) < i.at &&
            sessions[String(i.chat)],
        );
    }

    async #drop(
        tx: Tx,
        doc: Doc,
        now: number,
        ids: string[],
        taskId?: string,
        sleeper?: { task: Sleeper },
    ) {
        const drop = new Set(ids);

        doc.items = doc.items.filter((i) => !drop.has(i.id)).slice(-MAX_ITEMS);
        await this.#arm(tx, doc, now, taskId, sleeper);

        return undefined;
    }

    async #finalize(tx: Tx, batch: AttentionDispatch, taskId?: string): Promise<void> {
        const doc = await tx.doc(AttentionDoc);
        const now = this.#app.now();

        if (!doc.day || now >= doc.day.resetAt) {
            doc.day = { resetAt: at(now, "00:00"), sent: 0 };
        }

        doc.day.sent += batch.sends.filter((s) => s.countCap).length;
        delete doc.dispatching;
        await this.#drop(tx, doc, now, batch.itemIds, taskId);
    }

    /** Whether the owner's Do not disturb holds now: background pulses wait it out too. */
    async inDoNotDisturb(now: number): Promise<boolean> {
        const doc = await this.#app.harness.snapshot(AttentionDoc, context);

        return inQuietHours(doc?.settings ?? DEFAULTS, now);
    }

    #deferUntil(s: AttentionSettings, now: number) {
        if (inQuietHours(s, now)) {
            return at(now, s.quietHours.end);
        }

        const owner = ownerOf(this.#app);

        return owner && this.#app.looking(owner.id) ? now + DEFER_MS : undefined;
    }

    /** Shared live eligibility check for BOTH `soon` and `digest` batches. */
    #route(item: Ready, doc: Doc, now: number): "soon" | "digest" | undefined {
        const s = doc.settings ?? DEFAULTS;
        const bot = this.#app.bots.of((item.botChat ?? item.chat) as never);
        // Low holds back the bot's own unasked messages (pulses, warm follow-ups), whose source is their chat itself.
        // A routine's notice names its schedule and goes out as for any other level.
        const own = item.source === sourceOf(item.chat as ConversationId, undefined).source;
        const heldByLevel = own && botProactivityLevel(bot) === "low";

        if (item.stage === "digest" && !s.eveningDigest.enabled) {
            item.stage = "held";

            return undefined;
        }

        const defer = this.#deferUntil(s, now);

        if (defer !== undefined) {
            item.due = defer;

            return undefined;
        }

        if (item.stage === "digest") {
            return "digest";
        }

        if (heldByLevel || doc.day!.sent >= s.dailyCap) {
            item.stage = s.eveningDigest.enabled ? "digest" : "held";
            item.due = at(now, s.eveningDigest.time);

            return undefined;
        }

        return "soon";
    }

    /** Maintain at most ONE active sleeper (`wakeTaskId`), signaling it on earlier/rescheduled wakes. */
    async #arm(tx: Tx, doc: Doc, now: number, runId?: string, read?: { task: Sleeper }) {
        const sleeper = () => (read ? read.task : readSleeper(tx, doc.wakeTaskId));
        const due = earliestDue(doc);
        const until = doc.dispatching ? now : due !== undefined ? Math.max(now, due) : undefined;
        const rev = (doc.wakeRev ?? 0) + 1;

        if (until === undefined) {
            if (doc.wakeTaskId !== runId) {
                await checkSleeper(tx, await sleeper(), rev);
                delete doc.wakeTaskId;
            }

            delete doc.wakeAt;

            return;
        }

        if (doc.wakeTaskId && doc.wakeTaskId === runId) {
            doc.wakeAt = until;

            return;
        }

        const keep =
            !doc.dispatching && doc.wakeAt !== undefined && doc.wakeAt > now && doc.wakeAt <= until;

        if (keep && (await checkSleeper(tx, await sleeper()))) {
            return;
        }

        doc.wakeAt = until;
        doc.wakeRev = rev;

        if (!(await checkSleeper(tx, await sleeper(), rev))) {
            const cid =
                this.#app.sessionTools.mainBotSession() ?? (doc.items.at(-1)!.chat as never);
            const opt = {
                ownership: { kind: "conversation" as const },
                conversationId: cid,
                background: true,
            };

            doc.wakeTaskId = String(await tx.createTask(this.task, {}, opt));
        }
    }

    pending = async () => rows((await this.#app.harness.snapshot(AttentionDoc, context))?.items);

    async settings(user: User, patch?: unknown) {
        ownerCheck(user);

        if (patch !== undefined) {
            await this.#app.harness.commit(async (tx) => {
                const doc = await tx.doc(AttentionDoc);
                const now = this.#app.now();
                const next = checkedSettings(doc.settings ?? DEFAULTS, patch);
                const stage = next.eveningDigest.enabled ? "digest" : "held";
                const due = at(now, next.eveningDigest.time);

                doc.settings = next;
                doc.items
                    .filter((i) => i.stage === "digest")
                    .forEach((i) => Object.assign(i, { stage, due }));
                delete doc.wakeAt;
                await this.#arm(tx, doc, now);
            }, context);
        }

        const doc = await this.#app.harness.snapshot(AttentionDoc, context);
        const sentToday = doc?.day && this.#app.now() < doc.day.resetAt ? doc.day.sent : 0;
        const muted = Object.keys(doc?.muted ?? {});

        return { settings: doc?.settings ?? DEFAULTS, sentToday, pending: rows(doc?.items), muted };
    }

    async mark(
        user: User,
        source: unknown,
        action: "dismiss" | "mute" | "unmute",
        actionId?: unknown,
        transaction?: Tx,
    ) {
        ownerCheck(user);
        assert(isTok(source, 200), "Say which source.");
        assert(actionId === undefined || isTok(actionId, 128), "Invalid actionId.");

        const apply = async (tx: Tx) => {
            const doc = await tx.doc(AttentionDoc);

            if (typeof actionId === "string") {
                const seen = (doc.seenActions ??= []);

                if (seen.includes(actionId)) {
                    return;
                }

                doc.seenActions = [...seen, actionId].slice(-MAX_ITEMS);
            }

            const key = source as string;
            const count = (doc.dismissed[key] ?? 0) + 1;

            delete doc.dismissed[key];

            if (action === "unmute") {
                delete doc.muted[key];
            } else {
                const mute = action === "mute" || count >= AUTO_MUTE_AFTER;

                (mute ? doc.muted : doc.dismissed)[key] = mute ? this.#app.now() : count;
            }

            Object.keys(doc.dismissed)
                .slice(0, -MAX_ITEMS)
                .forEach((k) => delete doc.dismissed[k]);
        };

        if (transaction) {
            return apply(transaction);
        }

        await this.#app.harness.commit(apply, context);

        return this.settings(user);
    }

    async botProactivity(user: User, id: ConversationId, raw?: unknown) {
        ownerCheck(user);
        this.#app.requireSee(user, id);

        if (raw === undefined) {
            return { proactivity: shownProactivity(activeBot(this.#app.sessionMeta(id))) };
        }

        assert(
            isObj(raw, { trust: 1, pulse: 1, model: 1, thinking: 1, speed: 1 }) &&
                Object.keys(raw).length > 0,
            "Invalid update.",
        );
        const b = raw as Record<string, unknown>;

        assert(!has(b, "trust") || TRUSTS.includes(b.trust as Trust), "Invalid Proactivity level.");
        assert(!has(b, "pulse") || typeof b.pulse === "boolean", "Proactivity must be on or off.");
        const updates = {
            ...(has(b, "trust") ? { trust: b.trust as Trust } : {}),
            ...(has(b, "pulse") ? { pulse: b.pulse === true } : {}),
            ...(has(b, "model") ? { model: checkedProactivityModel(b.model) } : {}),
            ...(has(b, "thinking") ? { thinking: checkedProactivityThinking(b.thinking) } : {}),
            ...(has(b, "speed") ? { speed: checkedProactivitySpeed(b.speed) } : {}),
        };

        return this.#app.harness.commit(async (tx) => {
            const bot = activeBot((await tx.doc(SessionsDoc)).items[String(id)]);

            bot.proactivity = mergeBotProactivity(bot.proactivity, updates);

            return { proactivity: shownProactivity(bot) };
        }, context);
    }
}

const MAX_MODEL_SPEC = 512;

function mergeBotProactivity(
    p: BotProfile["proactivity"],
    u: {
        trust?: Trust;
        pulse?: boolean;
        model?: string | null;
        thinking?: ModelThinkingLevel | null;
        speed?: RequestSpeed | null;
    },
) {
    const next = <T>(val: T | null | undefined, cur: T | undefined) =>
        val === undefined ? cur : (val ?? undefined);
    const model = next(u.model, p?.model);
    const thinking = next(u.thinking, p?.thinking);
    const speed = next(u.speed, p?.speed);

    return {
        trust: u.trust ?? p?.trust ?? "balanced",
        ...((u.pulse ?? p?.pulse === true) ? { pulse: true as const } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(thinking !== undefined ? { thinking } : {}),
        ...(speed !== undefined ? { speed } : {}),
    };
}

/** `null` or `""` clears the per-bot override; otherwise require a bounded `provider/modelId` (never `"inherit"`). */
function checkedProactivityModel(value: unknown): string | null {
    if (value === null || value === "") {
        return null;
    }

    if (typeof value !== "string" || value === "inherit") {
        throw new HttpError(400, "Proactivity model must be provider/modelId or blank.");
    }

    if (value.length > MAX_MODEL_SPEC) {
        throw new HttpError(400, "Proactivity model ID is too long.");
    }

    const { model } = parseProfileModel({ model: value });

    return `${model!.provider}/${model!.modelId}`;
}

function checkedProactivityThinking(value: unknown): ModelThinkingLevel | null {
    if (value === null || value === "") {
        return null;
    }

    if (!isThinkingLevel(value)) {
        throw new HttpError(
            400,
            `Proactivity thinking must be one of ${THINKING_LEVELS.join(", ")} or blank.`,
        );
    }

    return value;
}

function checkedProactivitySpeed(value: unknown): RequestSpeed | null {
    if (value === null || value === "") {
        return null;
    }

    if (value === undefined) {
        throw new HttpError(400, "speed must be normal or fast");
    }

    return checkedSpeed(value)!;
}

/** What Edit bot shows: the level (`off` without `pulse`), stored trust, and optional model/thinking/speed overrides. */
function shownProactivity(bot: BotProfile) {
    const p = bot.proactivity;

    return {
        level: botProactivityLevel(bot),
        trust: p?.trust ?? "balanced",
        model: p?.model ?? null,
        thinking: p?.thinking ?? null,
        speed: p?.speed ?? null,
    };
}
