/**
 * Background pulses (Proactivity v2): each bot with Proactivity on gets one real chat of its own (its Instructions,
 * memory, skills, tools and workspace come with it) that a light timer wakes a few times a day on the Proactivity
 * model. Cadence is hidden and derived from the durable log (`pulse-log.ts`); the Noise filter delivers what a pulse
 * says.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
    AgentDoc,
    AssistantEntry,
    configure,
    type ConversationId,
    type EntryRecord,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { saveSpeed, type RequestSpeed } from "../models/providers/request-speed.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import {
    previewProfileSession,
    startProfileSession,
} from "../nadi/bots/coordination/profile-sessions.ts";
import { admitWake } from "../nadi/context/cold-resume.ts";
import { configuredFunctionModel } from "../nadi/function-models/function-models.ts";
import { describe, HttpError } from "../runtime/errors.ts";
import { entryText, projectEntry } from "../sessions/records/projection.ts";
import { modelConfiguration } from "../sessions/submissions/commands.ts";
import { requestFor } from "../sessions/submissions/requests.ts";
import { SessionsDoc } from "../storage/docs.ts";
import { botProactivityLevel, type ProactivityLevel } from "./attention.ts";
import {
    type BotPulseState,
    botPulse,
    markOfferEngagement,
    type PulseEntry,
    PulseLogDoc,
    pulseTold,
    recordPulse,
} from "./pulse-log.ts";
import { type Turn, WarmFollowUps, type WarmHooks } from "./pulse-followup.ts";
import { clipSummary, escalationPrompt, pulsePrompt, readPulse } from "./pulse-prompt.ts";
import { isBotQuietForPulse } from "./pulse-quiet.ts";

type Level = Exclude<ProactivityLevel, "off">;
type Pair = { provider: string; modelId: string; thinkingLevel: string; speed: RequestSpeed };
type Bot = { anchor: ConversationId; bot: BotProfile; level: Level };
type Flags = Pick<PulseEntry, "manual">;
/** The request ids of a pulse's turns: only their `inFlight` is cleared, never another pulse's. */
type Run = { requestIds: string[]; flags: Flags; spendBefore?: number; admitted?: true };
type Admit = { run: Run; halt: () => string | undefined };

const HOUR = 3_600_000;
const TICK_MS = 5 * 60_000;
/** A pulse turn that has not settled by then (an ask nobody answered) frees the slot as failed. */
const TURN_LIMIT_MS = 15 * 60_000;

/** At least this long between two pulses of different bots: one bot at a time, fairly. */
export const GLOBAL_GAP_MS = 20 * 60_000;
/** Hidden cadence: never shown as counts. */
export const CADENCE: Record<Level, { gap: number; perDay: number }> = {
    low: { gap: 8 * HOUR, perDay: 2 },
    medium: { gap: 4 * HOUR, perDay: 4 },
    high: { gap: 2.5 * HOUR, perDay: 6 },
};

const ranAutomatically = (entry: PulseEntry) => entry.outcome !== "deferred" && !entry.manual;
const pairName = (pair: Pair) => `${pair.provider}/${pair.modelId}`;
/** Stored documents take no `undefined`: an empty summary is left out; long text clips on word boundaries. */
const summaryOf = (text: string) => (text ? { summary: clipSummary(text, 200) } : {});

function autoLastAt(state: BotPulseState | undefined) {
    if (state?.lastAutoPulseAt !== undefined || !state?.recent.some((e) => e.manual)) {
        return state?.lastAutoPulseAt ?? state?.lastPulseAt;
    }

    // A manual pulse may have overwritten the legacy lastPulseAt before the first automatic one.
    const times = state.recent.filter(ranAutomatically).map((e) => e.at);

    return times.length ? Math.max(...times) : undefined;
}

/** Whether a bot is due: spaced by its level and under its rolling day's count. */
export function pulseDue(level: Level, state: BotPulseState | undefined, now: number) {
    const { gap, perDay } = CADENCE[level];
    const last = autoLastAt(state);
    const today = (state?.recent ?? []).filter(
        (entry) => ranAutomatically(entry) && entry.at > now - 24 * HOUR,
    );

    return (last === undefined || now - last >= gap) && today.length < perDay;
}

function within<T>(work: Promise<T>, ms: number): Promise<T | "late"> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), ms);
        timer.unref();
    });

    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A settled answer as a pulse reads it: its text, a failure, and its prompt-cache reuse (an opportunistic metric). */
function turnOf(entry: EntryRecord | undefined): Turn {
    const shown = entry ? projectEntry(entry) : undefined;
    const usage = (entry?.model?.[0] as { usage?: { cacheRead?: number } } | undefined)?.usage;
    const stopped =
        shown?.kind === "assistant" &&
        (shown.stopReason === "error" || shown.stopReason === "aborted");

    return {
        text: shown ? entryText(shown) : "",
        ...(stopped ? { failed: shown.error ?? "The model request failed." } : {}),
        ...(usage?.cacheRead !== undefined ? { cacheRead: usage.cacheRead } : {}),
    };
}

export class BackgroundPulses {
    readonly #app: NadiApp;
    #timer: NodeJS.Timeout | undefined;
    /** Pulse chats → their bot's id, kept with the log so alerts can ask synchronously. */
    readonly #chats = new Map<number, string>();
    /** One claim per bot, taken synchronously: an automatic and a manual pulse never share the slot. */
    readonly #running = new Map<string, symbol>();
    #closed = false;
    /** Warm follow-ups in a bot's active chat (`pulse-followup.ts`): their pointers and turns. */
    readonly followUps: WarmFollowUps;

    constructor(app: NadiApp) {
        this.#app = app;
        this.followUps = new WarmFollowUps(app, (id) => this.#chats.has(Number(app.rootOf(id))));
    }

    async start(): Promise<void> {
        const doc = await this.#app.harness.snapshot(PulseLogDoc, context);

        for (const [botId, state] of Object.entries(doc?.bots ?? {})) {
            if (state.pulseChatId !== undefined) {
                this.#chats.set(Number(state.pulseChatId), botId);
            }

            if (state.inFlight !== undefined && state.pulseChatId !== undefined) {
                const { pulseChatId, inFlight } = state;

                this.#track(botId, () => this.#resume(botId, pulseChatId, inFlight)).catch(
                    (error: unknown) => this.#app.log(`pulse resume: ${describe(error)}`),
                );
            }
        }

        await this.followUps.restore(
            doc?.bots ?? {},
            (botId, work) =>
                void this.#track(botId, work).catch((error: unknown) =>
                    this.#app.log(`warm follow-up resume: ${describe(error)}`),
                ),
            (botId) => this.#hooks(botId),
        );

        this.#timer = setInterval(
            () =>
                void this.tick().catch((error: unknown) =>
                    this.#app.log(`pulse tick: ${describe(error)}`),
                ),
            TICK_MS,
        );
        this.#timer.unref();
    }

    close(): void {
        this.#closed = true;
        clearInterval(this.#timer);
    }

    /** Whether a run's end here is the engine's to deliver: a pulse chat or warm follow-up the owner did not answer. */
    ownsRun(id: ConversationId): boolean {
        const root = this.#app.rootOf(id);

        return (
            this.followUps.owns(root) ||
            (this.#chats.has(Number(root)) && !this.#app.attribution.wroteLast(root))
        );
    }

    /** Record owner engagement when the owner directly replies inside a bot's pulse chat (never unrelated 1:1 chats). */
    async ownerRepliedInPulseChat(id: ConversationId): Promise<void> {
        const root = this.#app.rootOf(id);
        const botId = this.#chats.get(Number(root));

        if (
            botId === undefined ||
            !this.#app.attribution.wroteLast(root) ||
            this.#app.attribution.scheduleSendingOf(id) !== undefined
        ) {
            return;
        }

        await this.#app.harness.commit(async (tx) => {
            const doc = await tx.doc(PulseLogDoc);
            const state = doc.bots[botId];

            if (state !== undefined) {
                markOfferEngagement(state, "engaged");
            }
        }, context);
    }

    /**
     * Whether every input in the live turn batch on `id` is this bot's own active server-admitted pulse or warm
     * follow-up request (`extension-host-adapter.ts` `historyCaller`). Never true for webhooks, routines, guests or
     * mixed batches.
     */
    async isActivePulseTurn(id: ConversationId, requestIds: string[]): Promise<boolean> {
        if (requestIds.length === 0) {
            return false;
        }

        const botId = this.#app.bots.of(id)?.id;

        if (botId === undefined) {
            return false;
        }

        const state = (await this.#app.harness.snapshot(PulseLogDoc, context))?.bots[botId];

        if (state === undefined) {
            return false;
        }

        const allowed =
            state.pulseChatId === id && state.inFlight !== undefined
                ? state.inFlight.requestId
                : state.warmInFlight !== undefined &&
                    state.warmInFlight.chatId === id &&
                    state.warmInFlight.recorded !== true
                  ? state.warmInFlight.requestId
                  : undefined;

        return allowed !== undefined && requestIds.every((requestId) => requestId === allowed);
    }

    running(botId: string): boolean {
        return this.#running.has(botId);
    }

    /** Bots with Proactivity on, by their original chat. */
    enabled(): Bot[] {
        return this.#app.bots.list().flatMap(({ conversationId, bot }) => {
            const level = botProactivityLevel(bot);

            return level === "off" || bot.fileClaimReleased
                ? []
                : [{ anchor: conversationId, bot, level }];
        });
    }

    /** No automatic pulse now: closing, a pulse running, or Stop all. */
    #busy() {
        return this.#closed || this.#running.size > 0 || this.#app.pausedAll !== undefined;
    }

    /** One timer step: at most one pulse, of the most overdue bot, never within the global gap. */
    async tick(): Promise<void> {
        const app = this.#app;

        if (this.#busy() || ownerOf(app) === undefined) {
            return;
        }

        const now = app.now();
        const bots = (await app.harness.snapshot(PulseLogDoc, context))?.bots ?? {};

        // The Daily summary's clock on days with nothing staged (`attention.ts`); never in the way of a pulse.
        await app.attention
            .summaryTick(bots, now)
            .catch((error: unknown) => app.log(`daily summary: ${describe(error)}`));

        // A Pulse now or Stop all may have come meanwhile.
        if (this.#busy()) {
            return;
        }

        if (await this.#warm(bots, now)) {
            return;
        }

        const last = Math.max(0, ...Object.values(bots).map((state) => autoLastAt(state) ?? 0));
        const due = this.enabled()
            .filter(({ bot, level }) => pulseDue(level, bots[bot.id], now))
            .sort((a, b) => (autoLastAt(bots[a.bot.id]) ?? 0) - (autoLastAt(bots[b.bot.id]) ?? 0));

        if (now - last < GLOBAL_GAP_MS) {
            return;
        }

        // A bot that must wait (busy, an ask open) does not hold up the next one.
        for (const next of due) {
            if (this.#busy()) {
                return;
            }

            const entry = await this.pulse(next, false).catch((error: unknown) => {
                app.log(`pulse failed: ${describe(error)}`);

                return undefined;
            });

            if (entry?.outcome !== "deferred") {
                return;
            }
        }
    }

    /**
     * Due warm follow-ups go before any cold pulse, outside the cold cadence; Do not disturb holds them too. At most one
     * runs; one that must wait does not hold up the next.
     */
    async #warm(bots: Record<string, BotPulseState>, now: number): Promise<boolean> {
        await this.followUps.prune(bots, now);
        const due = this.followUps.due(this.enabled(), bots, now);

        if (due.length === 0 || (await this.#app.attention.inDoNotDisturb(now))) {
            return false;
        }

        for (const next of due) {
            if (this.#busy()) {
                return false;
            }

            const entry = await this.#track(next.bot.id, () =>
                this.followUps.run(next, this.#hooks(next.bot.id)),
            ).catch((error: unknown) => {
                this.#app.log(`warm follow-up failed: ${describe(error)}`);

                return undefined;
            });

            if (entry?.outcome !== "deferred") {
                return entry !== undefined;
            }
        }

        return false;
    }

    #hooks(botId: string): WarmHooks {
        return {
            halt: () => this.#halted(botId, false),
            answer: (chat, requestId) => this.#answer(chat, requestId),
            deliver: (bot, chat, entry) => this.#deliver(bot, chat, entry),
        };
    }

    /** Pulse now (the Vitals button): Off bots and a pulse already running are refused. */
    async pulseNow(botId: string): Promise<{ started: true }> {
        const target = this.enabled().find(({ bot }) => bot.id === botId);

        if (target === undefined) {
            throw new HttpError(409, "Proactivity is off for this bot.");
        }

        if (this.#running.has(botId)) {
            throw new HttpError(409, "A pulse of this bot is already running.");
        }

        void this.pulse(target, true).catch((error: unknown) =>
            this.#app.log(`pulse failed: ${describe(error)}`),
        );

        return { started: true };
    }

    pulse(target: Bot, manual: boolean): Promise<PulseEntry> {
        if (this.#running.has(target.bot.id)) {
            return Promise.reject(new HttpError(409, "A pulse of this bot is already running."));
        }

        return this.#track(target.bot.id, () => this.#beat(target, manual));
    }

    /** Claim the bot's slot before the work's first await; release it only if the claim is still ours. */
    #track(botId: string, work: () => Promise<PulseEntry>) {
        const claim = Symbol(botId);

        this.#running.set(botId, claim);

        return work().finally(() => {
            if (this.#running.get(botId) === claim) {
                this.#running.delete(botId);
            }
        });
    }

    /** Why a pulse may not admit its next turn now: Proactivity turned Off, or Stop all for an automatic one. */
    #halted(botId: string, manual: boolean): string | undefined {
        if (!this.enabled().some(({ bot }) => bot.id === botId)) {
            return "Proactivity is off.";
        }

        return manual ? undefined : this.#app.pausedAll;
    }

    /** Manual Pulse now runs unless its own pulse chat is busy; automatic pulses wait out DND, bot work & owner cooldown. */
    async #waitReason(
        botId: string,
        state: BotPulseState | undefined,
        now: number,
        manual: boolean,
    ): Promise<string | undefined> {
        const app = this.#app;

        if (manual) {
            return state?.pulseChatId !== undefined && app.isBusy(state.pulseChatId)
                ? "This pulse chat is already working."
                : undefined;
        }

        if (await app.attention.inDoNotDisturb(now)) {
            return "Do not disturb.";
        }

        return (await isBotQuietForPulse(app, botId, state?.pulseChatId, { ownerCooldown: true }))
            .reason;
    }

    async #beat({ anchor, bot, level }: Bot, manual: boolean): Promise<PulseEntry> {
        const app = this.#app;
        const now = app.now();
        const state = (await app.harness.snapshot(PulseLogDoc, context))?.bots[bot.id];
        const flags: Flags = manual ? { manual: true } : {};
        const wait = await this.#waitReason(bot.id, state, now, manual);

        if (wait !== undefined) {
            return this.#defer(bot.id, now, wait, flags);
        }

        let chat = anchor;
        let pairs: { base: Pair; tier1: Pair } | undefined;
        const run: Run = { requestIds: [], flags };
        const halt = () => this.#halted(bot.id, manual);

        try {
            chat = await this.#chat(anchor, bot, state);
            const base = await this.#defaultPair(anchor);
            const tier1 = this.#tier1(bot, base);
            // Tier 2 only when it is a different, fuller model; else the prompt does not offer it.
            const tiered = pairName(tier1) !== pairName(base);

            pairs = { base, tier1 };
            await this.#pin(chat, tier1);
            run.spendBefore = app.spend.conversationSpent(chat);
            const prompt = pulsePrompt(level, state, now, tiered);
            const first = await this.#turn(bot.id, chat, 1, prompt, { run, halt });

            if (first === "halted") {
                return await this.#defer(bot.id, now, halt() ?? "Stopped.", flags);
            }

            const second = tiered
                ? await this.#escalate(bot.id, chat, pairs, first, { run, halt })
                : undefined;

            return await this.#finish(bot, chat, now, run, {
                first,
                ...(second === undefined ? {} : { second }),
                ...pairs,
            });
        } catch (error) {
            return this.#finish(bot, chat, now, run, {
                first: { text: "", failed: describe(error) },
                ...(pairs ?? {}),
            });
        }
    }

    async #escalate(
        botId: string,
        chat: ConversationId,
        { base, tier1 }: { base: Pair; tier1: Pair },
        first: Turn,
        admit: Admit,
    ): Promise<Turn | undefined> {
        const ask = first.failed === undefined ? readPulse(first.text).escalate : undefined;

        // At most one Tier 2 pass, and none once Proactivity is Off or Stop all came.
        if (ask === undefined || admit.halt() !== undefined) {
            return undefined;
        }

        try {
            await this.#pin(chat, { ...base, speed: tier1.speed });
            const second = await this.#turn(botId, chat, 2, escalationPrompt(ask), admit);

            return second === "halted" ? undefined : second;
        } finally {
            // Back on Tier 1 for the next pulse; the next pulse pins it again anyway.
            await this.#pin(chat, tier1).catch(() => undefined);
        }
    }

    /** List-USD conversation spend delta for a settled pulse; omitted if unmeasured or still running. */
    #pulseCost(chat: ConversationId, spendBefore: number | undefined, timedOut?: true) {
        if (timedOut || spendBefore === undefined || !Number.isFinite(spendBefore)) {
            return {};
        }

        const delta = Math.max(0, this.#app.spend.conversationSpent(chat) - spendBefore);

        return Number.isFinite(delta) ? { cost: delta } : {};
    }

    async #finish(
        bot: BotProfile,
        chat: ConversationId,
        at: number,
        { requestIds, flags, spendBefore, admitted }: Run,
        run: { first: Turn; second?: Turn; tier1?: Pair; base?: Pair },
    ): Promise<PulseEntry> {
        const last = run.second ?? run.first;
        const read = readPulse(last.text);
        const failed = last.failed;
        const model = run.second ? run.base : run.tier1;
        const outcome = failed !== undefined ? "failed" : run.second ? "escalated" : read.outcome;
        const entry: PulseEntry = {
            at,
            outcome,
            ...summaryOf(failed ?? read.summary),
            ...(read.topic === undefined || failed ? {} : { topic: read.topic }),
            ...(model ? { model: pairName(model) } : {}),
            ...(run.second ? { escalated: true as const } : {}),
            ...flags,
            ...(!flags.manual && pulseTold({ outcome }) ? { tracked: true as const } : {}),
            ...(last.cacheRead !== undefined ? { cacheRead: last.cacheRead } : {}),
            ...this.#pulseCost(chat, admitted ? spendBefore : undefined, last.timedOut),
        };

        await this.#record(bot.id, entry, requestIds);
        await this.#deliver(bot, chat, entry);

        return entry;
    }

    /** Delivery never fails a pulse already recorded: its error is logged. */
    #deliver(bot: BotProfile, chat: ConversationId, entry: PulseEntry): Promise<void> {
        return this.#send(bot, chat, entry).catch((error: unknown) =>
            this.#app.log(`pulse delivery: ${describe(error)}`),
        );
    }

    /** Quiet: read at once. Said something: the Noise filter. Failed: one failure push. */
    async #send(bot: BotProfile, chat: ConversationId, entry: PulseEntry) {
        const app = this.#app;
        const owner = ownerOf(app);

        if (owner === undefined) {
            return;
        }

        if (entry.outcome === "quiet") {
            await app.userAttention.update(owner, { sessions: { [String(chat)]: app.now() } });

            return;
        }

        const message = {
            title: `${entry.outcome === "failed" ? "Pulse failed" : "Pulse"} · ${bot.name}`,
            body: entry.summary ?? "",
            url: `/s/${String(chat)}`,
            tag: `pulse-${String(chat)}`,
        };

        await (entry.outcome === "failed"
            ? app.alerts.push(owner.id, chat, "failure", message, "high")
            : app.attention.offer(chat, message));
    }

    /** A deferral is logged once per stretch, not at every tick. */
    async #defer(botId: string, at: number, reason: string, flags: Flags) {
        const entry: PulseEntry = {
            at,
            outcome: "deferred",
            summary: reason,
            ...flags,
        };

        await this.#app.harness.commit(async (tx) => {
            const state = botPulse(await tx.doc(PulseLogDoc), botId);

            if (state.lastOutcome !== "deferred") {
                recordPulse(state, entry);
            }
        }, context);

        return entry;
    }

    /** Record a settled pulse; `inFlight` is cleared only if it is one of this pulse's turns. */
    async #record(botId: string, entry: PulseEntry, requestIds: string[]) {
        await this.#app.harness.commit(async (tx) => {
            const state = botPulse(await tx.doc(PulseLogDoc), botId);

            recordPulse(state, entry);

            if (state.inFlight !== undefined && requestIds.includes(state.inFlight.requestId)) {
                delete state.inFlight;
            }
        }, context);
    }

    /** The bot's one pulse chat: the stored one while it lives, else a new real chat of the bot. */
    async #chat(anchor: ConversationId, bot: BotProfile, state: BotPulseState | undefined) {
        const app = this.#app;
        const live = state?.pulseChatId;
        const meta = live === undefined ? undefined : app.sessionMeta(live);

        if (live !== undefined && meta !== undefined) {
            return live;
        }

        // One key per bot: a retry after a crash finds the chat it made instead of making another.
        const { id } = await startProfileSession(app, ownerOf(app)!, anchor, `pulse-${bot.id}`);

        await app.harness.commit(async (tx) => {
            const made = (await tx.doc(SessionsDoc)).items[String(id)];

            // Archived: out of the bot's chat list and unread count; Vitals opens it.
            if (made !== undefined) {
                made.title = "Pulse";
                made.autoTitle = "manual";
                made.archived = true;
            }

            botPulse(await tx.doc(PulseLogDoc), bot.id).pulseChatId = id;
        }, context);
        this.#chats.set(Number(id), bot.id);

        return id;
    }

    /** The model a fresh chat of the bot gets: its Tier 2. */
    async #defaultPair(anchor: ConversationId): Promise<Pair> {
        const preview = await previewProfileSession(this.#app, ownerOf(this.#app)!, anchor);

        if (!preview.model) {
            throw new HttpError(409, "Pick a model for this bot first.");
        }

        return { ...preview.model, thinkingLevel: preview.thinkingLevel, speed: "normal" };
    }

    /** Per-bot Proactivity overrides, else Settings → Task models → Proactivity, else the bot's own model/thinking and normal speed. */
    #tier1(bot: BotProfile, base: Pair): Pair {
        const settings = this.#app.config.functionModels;
        const spec = bot.proactivity?.model ?? settings.proactivityModel;
        const model = spec ? configuredFunctionModel(this.#app, spec) : undefined;

        return {
            provider: model?.provider ?? base.provider,
            modelId: model?.id ?? base.modelId,
            thinkingLevel:
                bot.proactivity?.thinking ?? settings.proactivityThinking ?? base.thinkingLevel,
            speed: bot.proactivity?.speed ?? settings.proactivitySpeed ?? "normal",
        };
    }

    /** Pin the pair (and speed independently) on the pulse chat itself before each turn. */
    async #pin(chat: ConversationId, pair: Pair) {
        const app = this.#app;

        await app.harness.commit(async (tx) => {
            const agent = await tx.doc(AgentDoc, chat);
            const { ref, thinkingLevel } = modelConfiguration(
                app.models,
                {
                    model: { provider: pair.provider, modelId: pair.modelId },
                    thinkingLevel: pair.thinkingLevel,
                },
                agent,
            );
            const same =
                agent.model?.provider === ref?.provider &&
                agent.model?.modelId === ref?.modelId &&
                agent.thinkingLevel === thinkingLevel;

            if (!same) {
                await configure(tx, chat, { model: ref, thinkingLevel });
            }

            await saveSpeed(tx, chat, pair.speed);

            const meta = (await tx.doc(SessionsDoc)).items[String(chat)];

            if (meta !== undefined) {
                meta.modelSource = "override";
            }
        }, context);
    }

    /**
     * Admit one pulse turn (refused, never queued, while the chat works) and wait for its answer. Not admitted
     * ("halted") once Proactivity is Off or, for an automatic pulse, Stop all came: rechecked inside the admission.
     */
    async #turn(
        botId: string,
        chat: ConversationId,
        tier: 1 | 2,
        text: string,
        { run, halt }: Admit,
    ): Promise<Turn | "halted"> {
        const app = this.#app;
        const owner = ownerOf(app)!;
        const at = app.now();
        const requestId = requestFor(owner.id, `pulse-${tier}-${at}`);
        const raw = await app.harness.conversation(chat, context);

        if (raw === undefined) {
            throw new HttpError(404, "The pulse chat is gone.");
        }

        if (halt() !== undefined) {
            return "halted";
        }

        app.spend.check(owner, chat);
        run.requestIds.push(requestId);
        const admitted = await app.harness.commit(async (tx) => {
            await app.assertNotDeletedInTx(tx, chat);

            if (halt() !== undefined) {
                return false;
            }

            const state = botPulse(await tx.doc(PulseLogDoc), botId);

            state.inFlight = {
                requestId,
                at,
                tier,
                ...run.flags,
                ...(run.spendBefore === undefined ? {} : { spendBefore: run.spendBefore }),
            };
            state.lastPulseAt = Math.max(state.lastPulseAt ?? 0, at);

            if (!run.flags.manual) {
                state.lastAutoPulseAt = Math.max(state.lastAutoPulseAt ?? 0, at);
            }

            await admitWake(app, tx, raw, {
                type: "input",
                content: text,
                whenBusy: "reject",
                requestId,
            });

            return true;
        }, context);

        if (!admitted) {
            return "halted";
        }

        run.admitted = true;

        return this.#answer(chat, requestId);
    }

    /** What the pulse turn with this request id answered, once it settles. */
    async #answer(chat: ConversationId, requestId: string): Promise<Turn> {
        const app = this.#app;
        const found = await app.harness.commit(
            (tx) => tx.submissionByRequest(chat, requestId),
            context,
        );
        const handle = found ? await app.harness.submission(found.id, context) : undefined;
        const settled = handle ? await within(handle.wait(context), TURN_LIMIT_MS) : undefined;

        if (settled === "late") {
            return {
                text: "",
                failed: "The pulse took too long; it goes on in its chat.",
                timedOut: true,
            };
        }

        if (settled?.status !== "done" || settled.answer === undefined) {
            return {
                text: "",
                failed: settled?.reason ? `Not answered: ${settled.reason}` : "Not admitted.",
            };
        }

        const answer = settled.answer;

        return turnOf(await app.harness.commit((tx) => tx.entry(AssistantEntry, answer), context));
    }

    /**
     * After a restart: settle the pulse a previous process admitted, no further pass (a Tier 1 that asked for Tier 2
     * settles as it said), and pin the pulse chat back on Tier 1: a crash may have left Tier 2 there.
     */
    async #resume(
        botId: string,
        chat: ConversationId,
        flight: NonNullable<BotPulseState["inFlight"]>,
    ): Promise<PulseEntry> {
        const app = this.#app;
        const turn: Turn = await this.#answer(chat, flight.requestId).catch((error: unknown) => ({
            text: "",
            failed: describe(error),
        }));
        const read = readPulse(turn.text);
        const escalated = flight.tier === 2;
        const outcome =
            turn.failed !== undefined ? "failed" : escalated ? "escalated" : read.outcome;
        const entry: PulseEntry = {
            at: flight.at,
            outcome,
            ...summaryOf(turn.failed ?? read.summary),
            ...(read.topic === undefined || turn.failed !== undefined ? {} : { topic: read.topic }),
            ...(escalated ? { escalated: true as const } : {}),
            ...(flight.manual ? { manual: true } : {}),
            ...(!flight.manual && pulseTold({ outcome }) ? { tracked: true as const } : {}),
            ...this.#pulseCost(chat, flight.spendBefore, turn.timedOut),
        };
        const found = app.bots.list().find((each) => each.bot.id === botId);

        if (found !== undefined) {
            await this.#defaultPair(found.conversationId)
                .then((base) => this.#pin(chat, this.#tier1(found.bot, base)))
                .catch((error: unknown) => app.log(`pulse restore: ${describe(error)}`));
        }

        await this.#record(botId, entry, [flight.requestId]);

        if (found !== undefined) {
            await this.#deliver(found.bot, chat, entry);
        }

        return entry;
    }
}
