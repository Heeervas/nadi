/**
 * Persisted document descriptor and pure types for bot-to-bot mail (`BotMailRelayDoc`).
 * Kept as a zero-back-dependency leaf so cleanup and callers do not import `intercom.ts`.
 */
import { defineDoc } from "@earendil-works/pi-durable";
import { rebased } from "../../../storage/docs.ts";

/** How many messages bots may send each other before a person writes to a bot again. */
export const RELAY_CAP = 30;

/**
 * Messages between each pair of bots since a person last wrote to one of the two, by the pair's ids in order: counted
 * before each goes, so a restart never loses one. Per pair, so the owner talking to one bot does not let two others
 * loop on.
 */
export const BotMailRelayDoc = defineDoc<{ pairs: Record<string, number> }>({
    kind: "x.noid.bot-mail-relay",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ pairs: {} }),
});

export type IntercomArgs = {
    action: "list" | "send" | "ask" | "reply";
    peer?: string;
    to?: string;
    message?: string;
    askId?: string;
    steer?: boolean;
};
