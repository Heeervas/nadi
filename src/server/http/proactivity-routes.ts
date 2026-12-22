/** `/api/proactivity`: the owner's Vitals (background pulses per bot) and Pulse now. Owner only. */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { HttpError } from "../runtime/errors.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import { botProactivityLevel, type ProactivityLevel } from "../triggers/attention.ts";
import {
    backoffUntil,
    type BotPulseState,
    pulseCostSummary,
    PulseLogDoc,
    trailingUnanswered,
} from "../triggers/pulse-log.ts";
import { type ApiRequest, json } from "./io.ts";

function vitalRow(
    app: NadiApp,
    conversationId: ConversationId,
    bot: BotProfile,
    level: ProactivityLevel,
    state: BotPulseState | undefined,
    now: number,
) {
    const until = backoffUntil(state);

    return {
        botId: bot.id,
        anchor: Number(conversationId),
        name: bot.name,
        level,
        running: app.pulses.running(bot.id),
        pulseChatId: state?.pulseChatId === undefined ? null : Number(state.pulseChatId),
        lastPulseAt: state?.lastPulseAt ?? null,
        lastOutcome: state?.lastOutcome ?? null,
        lastSummary: state?.lastSummary ?? null,
        unansweredOffers: trailingUnanswered(state),
        backoffUntil: until !== undefined && until > now ? until : null,
        cost: pulseCostSummary(state, now),
        recent: (state?.recent ?? []).slice(-5),
    };
}

/** Bots with Proactivity on, and any with pulse history, as the Vitals drawer shows them. */
async function vitals({ app }: ApiRequest) {
    const bots = (await app.harness.snapshot(PulseLogDoc, context))?.bots ?? {};
    const now = app.now();

    return app.bots.list().flatMap(({ conversationId, bot }) => {
        const level = botProactivityLevel(bot);
        const state = bots[bot.id];

        // Radar feedback alone (muted or snoozed topics) is no pulse history.
        if (level === "off" && !state?.recent.length) {
            return [];
        }

        return [vitalRow(app, conversationId, bot, level, state, now)];
    });
}

export async function proactivityRoutes(api: ApiRequest, action: string | undefined) {
    const { user, request, response, url } = api;
    const method = request.method ?? "GET";
    const [, , , , botId, extra] = url.pathname.split("/");

    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Owner only.");
    }

    if (action === "vitals" && method === "GET" && botId === undefined) {
        return json(response, 200, { bots: await vitals(api) });
    }

    if (action === "pulse" && method === "POST" && botId && extra === undefined) {
        return json(response, 202, await api.app.pulses.pulseNow(decodeURIComponent(botId)));
    }

    throw new HttpError(404, "Unknown API route");
}
