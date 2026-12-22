/**
 * The owner's feedback on a bot's proactive card (Useful, Not today, Stop these), written to that bot's pulse log
 * (`x.nadi.pulse-log`) in the card action's own commit, where the next pulse reads it.
 */
import type { Tx } from "@earendil-works/pi-durable";
import { botPulse, markOfferEngagement, PulseLogDoc } from "../../triggers/pulse-log.ts";
import {
    type CardAction,
    FEEDBACK,
    type FeedbackAction,
    type RadarCard,
    topicOf,
} from "./cards.ts";

export const MAX_FEEDBACK = 40;
export const MAX_MUTED_TOPICS = 100;

const POSITIVE_ACTIONS = new Set<CardAction>(["useful", "pin", "toggle-check", "custom"]);
const NEGATIVE_ACTIONS = new Set<CardAction>(["not-today", "stop-these"]);

/** The topic feedback acts on: the card's own, else its source key, else its title. */
export const cardTopic = (card: RadarCard) =>
    card.topic ?? topicOf(card.sourceKey ?? "") ?? topicOf(card.title);

/**
 * Record proactive offer engagement for a Radar card action without creating empty pulse logs for non-proactive bots.
 * Positive actions (`useful`, `pin`, `toggle-check`, `custom`) mark the matching offer `engaged` and lift that topic's
 * cooldown; explicit negative feedback (`not-today`, `stop-these`) marks it `dismissed` (never downgrading `engaged`).
 * Plain `dismiss` is neutral (seen/done) and leaves engagement untouched.
 */
export async function recordCardEngagement(tx: Tx, card: RadarCard, action: CardAction) {
    if (card.botId === undefined) {
        return;
    }

    let engagement: "engaged" | "dismissed" | undefined;

    if (POSITIVE_ACTIONS.has(action)) {
        engagement = "engaged";
    } else if (NEGATIVE_ACTIONS.has(action)) {
        engagement = "dismissed";
    }

    if (engagement === undefined) {
        return;
    }

    const state = (await tx.doc(PulseLogDoc)).bots[card.botId];

    if (state === undefined) {
        return;
    }

    const topic = cardTopic(card);

    markOfferEngagement(state, engagement, {
        surface: "radar",
        ...(topic === undefined ? {} : { topic }),
    });
}

/**
 * Record one feedback tap. Not today snoozes the topic until the card's own snooze ends; Stop these mutes the bot's
 * topic for good; Useful lifts a snooze. None of them is an Attention dismissal or mute: the whole bot or routine never
 * goes quiet from a feedback tap. A card no bot made has no pulse log, and a repeated Useful is logged once.
 */
export async function recordFeedback(
    tx: Tx,
    card: RadarCard,
    action: FeedbackAction,
    before: RadarCard["feedback"],
    now: number,
) {
    if (card.botId === undefined || (action === "useful" && before === "useful")) {
        return;
    }

    const state = botPulse(await tx.doc(PulseLogDoc), card.botId);
    const topic = cardTopic(card);
    // Ended snoozes go, and any snooze of this topic: feedback on it replaces it.
    const snoozed = Object.fromEntries(
        Object.entries(state.snoozedUntil ?? {}).filter(
            ([key, until]) => until > now && key !== topic,
        ),
    );

    if (topic !== undefined && action === "not-today" && card.snoozedUntil !== undefined) {
        snoozed[topic] = card.snoozedUntil;
    }

    if (topic !== undefined && action === "stop-these") {
        const others = (state.mutedTopics ?? []).filter((each) => each !== topic);

        state.mutedTopics = [...others, topic].slice(-MAX_MUTED_TOPICS);

        if (state.topicCooldowns?.[topic] !== undefined) {
            delete state.topicCooldowns[topic];
        }
    }

    state.snoozedUntil = snoozed;
    state.feedback = [
        ...(state.feedback ?? []),
        { at: now, cardId: card.id, ...(topic ? { topic } : {}), reaction: FEEDBACK[action] },
    ].slice(-MAX_FEEDBACK);
}
