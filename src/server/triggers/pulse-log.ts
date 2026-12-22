/**
 * Background pulses' durable log (`x.nadi.pulse-log`): per bot, its one pulse chat, the last outcome, list-USD cost
 * metadata and a short bounded history. IDs, timestamps, cost metadata and one-line summaries only, never copied
 * transcripts. Leaf module.
 */
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import { rebased } from "../storage/docs.ts";

export type PulseOutcome = "quiet" | "spoke" | "radar" | "escalated" | "deferred" | "failed";
export type PulseEngagement = "engaged" | "dismissed";

export type PulseEntry = {
    at: number;
    outcome: PulseOutcome;
    manual?: true;
    summary?: string;
    topic?: string;
    model?: string;
    escalated?: true;
    /** An old, ignored value (the removed Test mode). */
    testMode?: true;
    cacheRead?: number;
    /** Measured list-USD conversation spend for this pulse (excludes separate subagents); omitted when unmeasurable. */
    cost?: number;
    /** Owner's response to an automatic proactive offer: absent means ignored so far. */
    engagement?: PulseEngagement;
    /** True for automatic offers recorded under per-topic cooldown tracking (legacy untagged entries are ignored). */
    tracked?: true;
};

export type TopicCooldown = {
    unanswered: number;
    until: number;
    lastAt: number;
};

export type CoolingTopic = {
    topic: string;
    unanswered: number;
    until: number;
};

export type BotPulseState = {
    /** The bot's one persistent pulse chat: a real session of that bot. */
    pulseChatId?: ConversationId;
    lastPulseAt?: number;
    lastAutoPulseAt?: number;
    lastSpokeAt?: number;
    lastOutcome?: PulseOutcome;
    lastSummary?: string;
    lastTopic?: string;
    lastModel?: string;
    lastCacheRead?: number;
    /** A pulse admitted but not yet recorded: a restart finds and settles it. */
    inFlight?: { requestId: string; at: number; tier: 1 | 2; manual?: true; spendBefore?: number };
    /** Per server-local day (`YYYY-MM-DD`) list-USD pulse spend and costed-pulse count, pruned to 14 calendar days. */
    dailyCost?: Record<string, { cost: number; count: number }>;
    /**
     * A warm follow-up admitted but not yet settled: a restart marks it again before its turn resumes and records it
     * once. `openedAt` is its pointer's `updatedAt`; `recorded` means it was recorded at the turn limit while its turn
     * still ran, kept so its run's end stays the engine's (`ownsRun`).
     */
    warmInFlight?: {
        requestId: string;
        chatId: ConversationId;
        at: number;
        openedAt: number;
        recorded?: true;
    };
    recent: PulseEntry[];
    /** Warm follow-up turns that ran, apart from `recent`: the pulse cadence and Vitals never count them. */
    followUps?: PulseEntry[];
    /** Radar feedback: read and written there. */
    mutedTopics?: string[];
    snoozedUntil?: Record<string, number>;
    /** Per-topic automatic cooldowns after repeated unengaged offers on the same topic. */
    topicCooldowns?: Record<string, TopicCooldown>;
    feedback?: { at: number; cardId: string; topic?: string; reaction: PulseReaction }[];
    /**
     * Warm follow-up pointers by chat (`pulse-followup.ts`): `answer` is the entry of the bot's answer the owner has not
     * replied to. `summary` is an old, ignored value; a pointer without `answer` is dropped.
     */
    openThreads?: Record<
        string,
        { chatId: ConversationId; updatedAt: number; summary?: string; answer?: number }
    >;
};

export type PulseReaction = "useful" | "not_today" | "stop_these";

export const MAX_RECENT = 20;
export const DAILY_COST_DAYS = 14;

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const validCost = (cost: unknown): cost is number =>
    typeof cost === "number" && Number.isFinite(cost) && cost >= 0;

/** Server-local calendar day (`YYYY-MM-DD`), matching `attention.ts`. */
export const pulseLocalDay = (moment: number): string =>
    new Date(moment).toLocaleDateString("en-CA", { timeZone: tz() });

/** `days` server-local calendar days ending at `pulseLocalDay(now)` (today first). */
export function pulseLocalDays(now: number, days: number): string[] {
    const [y, m, d] = pulseLocalDay(now).split("-").map(Number) as [number, number, number];

    return Array.from({ length: days }, (_, i) =>
        new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10),
    );
}

export const PulseLogDoc = defineDoc<{ bots: Record<string, BotPulseState> }>({
    kind: "x.nadi.pulse-log",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ bots: {} }),
});

/** The bot's state, made on first use. Read back after making it: writes must go through the document. */
export function botPulse(doc: { bots: Record<string, BotPulseState> }, botId: string) {
    doc.bots[botId] ??= { recent: [] };

    return doc.bots[botId];
}

function keep<K extends keyof BotPulseState>(
    state: BotPulseState,
    key: K,
    value: BotPulseState[K],
) {
    if (value === undefined) {
        delete state[key];
    } else {
        state[key] = value;
    }
}

/** Add one warm follow-up turn to its own bounded list: no `last*` field and no pulse history changes. */
export function recordFollowUp(state: BotPulseState, entry: PulseEntry) {
    state.followUps = [...(state.followUps ?? []), entry].slice(-MAX_RECENT);
}

function recordDailyCost(state: BotPulseState, at: number, cost: number) {
    const keepDays = pulseLocalDays(at, DAILY_COST_DAYS);
    const keep = new Set(keepDays);
    const day = keepDays[0]!;
    const prev = state.dailyCost?.[day];

    state.dailyCost = {
        ...Object.fromEntries(Object.entries(state.dailyCost ?? {}).filter(([k]) => keep.has(k))),
        [day]: { cost: (prev?.cost ?? 0) + cost, count: (prev?.count ?? 0) + 1 },
    };
}

/** Add one outcome: the newest first in `last*`, the history bounded to `MAX_RECENT`. */
export function recordPulse(state: BotPulseState, entry: PulseEntry) {
    state.recent = [...state.recent, entry].slice(-MAX_RECENT);
    state.lastOutcome = entry.outcome;
    // Stored documents take no `undefined`: a field the entry lacks is removed.
    keep(state, "lastSummary", entry.summary);
    keep(state, "lastTopic", entry.topic);

    if (entry.outcome === "deferred") {
        return;
    }

    state.lastPulseAt = Math.max(state.lastPulseAt ?? 0, entry.at);

    if (!entry.manual) {
        state.lastAutoPulseAt = Math.max(state.lastAutoPulseAt ?? 0, entry.at);
    }

    keep(state, "lastModel", entry.model ?? state.lastModel);
    keep(state, "lastCacheRead", entry.cacheRead ?? state.lastCacheRead);

    if (pulseTold(entry)) {
        state.lastSpokeAt = entry.at;
    }

    if (validCost(entry.cost)) {
        recordDailyCost(state, entry.at, entry.cost);
    }

    if (isTrackedAutoOffer(entry) && entry.topic !== undefined) {
        recordTopicOffer(state, entry.topic, entry.at);
    }
}

/** Per-bot list-USD pulse cost aggregates for Vitals (conversation-level spend, excluding separate subagents). */
export function pulseCostSummary(state: BotPulseState | undefined, now: number) {
    const last =
        state?.recent.findLast((e) => e.outcome !== "deferred" && validCost(e.cost))?.cost ?? null;
    const buckets = pulseLocalDays(now, 7).map((day) => {
        const b = state?.dailyCost?.[day];

        return b && validCost(b.cost) && b.count > 0 ? b : undefined;
    });
    const week = buckets.reduce((sum, b) => sum + (b?.cost ?? 0), 0);
    const weekCount = buckets.reduce((sum, b) => sum + (b?.count ?? 0), 0);

    return {
        last,
        today: buckets[0]?.cost ?? 0,
        todayCount: buckets[0]?.count ?? 0,
        week,
        avg: weekCount > 0 ? week / weekCount : null,
    };
}

/** Whether a pulse told the owner something: it spoke, published a Radar card, or its Tier 2 turn delivered. */
export function pulseTold(entry: Pick<PulseEntry, "outcome">) {
    return entry.outcome === "spoke" || entry.outcome === "radar" || entry.outcome === "escalated";
}

const HOUR = 3_600_000;
const MAX_TOPIC_COOLDOWNS = 50;
const TOPIC_COOLDOWN_STALE_MS = 30 * 24 * HOUR;

/** Automatic proactive offer tracked under per-topic cooldown & engagement accounting (excludes legacy entries). */
export const isTrackedAutoOffer = (entry: PulseEntry) =>
    entry.tracked === true && !entry.manual && pulseTold(entry);

/** Per-topic cooldown gap after consecutive unanswered offers on the same topic: 0–1 normal, 2→24h, 3→48h, 4+→7d. */
export function topicCooldownGapMs(unanswered: number): number {
    if (unanswered >= 4) {
        return 7 * 24 * HOUR;
    }

    if (unanswered === 3) {
        return 48 * HOUR;
    }

    if (unanswered === 2) {
        return 24 * HOUR;
    }

    return 0;
}

function recordTopicOffer(state: BotPulseState, topic: string, at: number) {
    const cutoff = at - TOPIC_COOLDOWN_STALE_MS;
    const rawPrev = state.topicCooldowns?.[topic];
    const prev = rawPrev !== undefined && rawPrev.lastAt >= cutoff ? rawPrev : undefined;
    const unanswered = (prev?.unanswered ?? 0) + 1;
    const gap = topicCooldownGapMs(unanswered);
    const until = gap > 0 ? at + gap : 0;
    const muted = new Set(state.mutedTopics ?? []);
    const entries = Object.entries(state.topicCooldowns ?? {}).filter(
        ([key, value]) => key !== topic && !muted.has(key) && value.lastAt >= cutoff,
    );

    entries.push([topic, { unanswered, until, lastAt: at }]);
    entries.sort(([, a], [, b]) => b.lastAt - a.lastAt);
    state.topicCooldowns = Object.fromEntries(entries.slice(0, MAX_TOPIC_COOLDOWNS));
}

/** Topics currently cooling down after repeated unengaged offers on the same topic (excludes muted topics). */
export function coolingTopics(state: BotPulseState | undefined, now: number): CoolingTopic[] {
    const muted = new Set(state?.mutedTopics ?? []);

    return Object.entries(state?.topicCooldowns ?? {})
        .filter(([topic, value]) => value.until > now && !muted.has(topic))
        .map(([topic, value]) => ({ topic, unanswered: value.unanswered, until: value.until }))
        .sort((a, b) => b.until - a.until || a.topic.localeCompare(b.topic));
}

/** Rolling summary of the latest tracked automatic proactive offers for LLM self-calibration. */
export function recentEngagement(state: BotPulseState | undefined, limit = 6) {
    const offers = (state?.recent ?? []).filter(isTrackedAutoOffer).slice(-limit);
    let engaged = 0;
    let dismissed = 0;
    let ignored = 0;

    for (const offer of offers) {
        if (offer.engagement === "engaged") {
            engaged += 1;
        } else if (offer.engagement === "dismissed") {
            dismissed += 1;
        } else {
            ignored += 1;
        }
    }

    return { total: offers.length, engaged, ignored, dismissed };
}

function matchesSurface(entry: PulseEntry, surface: "radar" | "spoke" | undefined): boolean {
    if (surface === undefined || entry.outcome === "escalated") {
        return true;
    }

    return entry.outcome === surface;
}

function clearTopicCooldown(state: BotPulseState, topic: string | undefined): boolean {
    if (topic === undefined || state.topicCooldowns?.[topic] === undefined) {
        return false;
    }

    delete state.topicCooldowns[topic];

    return true;
}

function applyOfferEngagement(
    state: BotPulseState,
    entry: PulseEntry,
    engagement: PulseEngagement,
): boolean {
    if (engagement === "dismissed" && entry.engagement === "engaged") {
        return false;
    }

    entry.engagement = engagement;

    if (engagement === "engaged") {
        clearTopicCooldown(state, entry.topic);
    }

    return true;
}

/**
 * Mark the newest matching tracked automatic proactive offer as `engaged` or `dismissed` without wiping earlier
 * offers' history or downgrading an already-engaged offer. Positive engagement also clears that topic's cooldown.
 */
export function markOfferEngagement(
    state: BotPulseState,
    engagement: PulseEngagement,
    match?: { surface?: "radar" | "spoke"; topic?: string },
): boolean {
    const list = state.recent;

    if (match?.topic !== undefined) {
        const cleared = engagement === "engaged" ? clearTopicCooldown(state, match.topic) : false;

        for (let i = list.length - 1; i >= 0; i -= 1) {
            const entry = list[i]!;

            if (
                isTrackedAutoOffer(entry) &&
                matchesSurface(entry, match.surface) &&
                entry.topic === match.topic
            ) {
                return applyOfferEngagement(state, entry, engagement) || cleared;
            }
        }

        return cleared;
    }

    for (let i = list.length - 1; i >= 0; i -= 1) {
        const entry = list[i]!;

        if (isTrackedAutoOffer(entry) && matchesSurface(entry, match?.surface)) {
            return applyOfferEngagement(state, entry, engagement);
        }
    }

    return false;
}
