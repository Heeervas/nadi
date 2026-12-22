/**
 * The one check whether a bot may take a background pulse now (SP-28): nothing of that bot runs (a chat, subagent or
 * background task), waits or works on a hand-off, and the owner is not actively using the bot or target chat.
 * Background pulses and warm follow-ups (PR 4) both call this; nobody re-implements it.
 */
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../app.ts";
import { ownerOf } from "../nadi/bots/owner.ts";
import { DelegationsDoc } from "../nadi/bots/coordination/delegation-provenance.ts";

export type PulseQuiet = { quiet: boolean; reason?: string };

/** Quiet window after the owner writes anywhere in Nadi: automatic pulses wait until they step away. */
export const OWNER_ACTIVE_COOLDOWN_MS = 15 * 60_000;

const busy = (reason: string): PulseQuiet => ({ quiet: false, reason });

function ownerBusyReason(
    app: NadiApp,
    ownerId: string,
    targetChatId: ConversationId | undefined,
    ownerCooldown: boolean,
    mine: (id: ConversationId | number) => boolean,
): string | undefined {
    if (!ownerCooldown) {
        return targetChatId !== undefined &&
            app.recentlyActive(ownerId, (id) => id === targetChatId, OWNER_ACTIVE_COOLDOWN_MS)
            ? "The owner is actively using this chat."
            : undefined;
    }

    const lastWrote = app.attribution.lastWroteAt(ownerId);

    if (lastWrote > 0 && app.now() - lastWrote < OWNER_ACTIVE_COOLDOWN_MS) {
        return "The owner was recently active in Nadi.";
    }

    return app.recentlyActive(ownerId, mine, OWNER_ACTIVE_COOLDOWN_MS)
        ? "The owner is actively using this bot."
        : undefined;
}

export async function isBotQuietForPulse(
    app: NadiApp,
    botId: string,
    targetChatId?: ConversationId,
    options?: { ownerCooldown?: boolean; tx?: Tx },
): Promise<PulseQuiet> {
    const mine = (id: ConversationId | number) =>
        app.bots.of(app.rootOf(id as ConversationId))?.id === botId;

    if (app.busyConversations().some(mine)) {
        return busy("A chat of this bot is working.");
    }

    if (app.backgroundConversations().some(mine)) {
        return busy("A background task of this bot is running.");
    }

    if (app.subagents().some((entry) => (entry.busy || entry.waiting) && mine(entry.id))) {
        return busy("A subagent of this bot is working.");
    }

    if (app.approvals.all().some((approval) => mine(approval.conversationId))) {
        return busy("This bot waits for an answer.");
    }

    const delegations =
        options?.tx !== undefined
            ? await options.tx.doc(DelegationsDoc)
            : await app.harness.snapshot(DelegationsDoc, context);
    const live = Object.values(delegations?.items ?? {}).some(
        (item) =>
            item.outcome === undefined &&
            (item.route.bot === botId || mine(item.source) || mine(item.route.target)),
    );

    if (live) {
        return busy("A hand-off of this bot is under way.");
    }

    const owner = ownerOf(app);
    const ownerWait = owner
        ? ownerBusyReason(app, owner.id, targetChatId, options?.ownerCooldown === true, mine)
        : undefined;

    return ownerWait === undefined ? { quiet: true } : busy(ownerWait);
}
