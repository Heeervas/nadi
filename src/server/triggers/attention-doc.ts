/** The Noise filter's stored document (`x.nadi.attention`): its settings, staged items and sleeper. Leaf module. */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc } from "@earendil-works/pi-durable";
import type { RequestSpeed } from "../models/providers/request-speed.ts";

export type BotProactivity = {
    trust: "cautious" | "balanced" | "autonomous";
    shadow?: true;
    pulse?: true;
    model?: string;
    thinking?: ModelThinkingLevel;
    speed?: RequestSpeed;
};

export type AttentionSettings = {
    dailyCap: number;
    quietHours: { enabled: boolean; start: string; end: string };
    eveningDigest: { enabled: boolean; time: string };
};

type StoredPush = { title: string; body: string; url: string; tag?: string };

export type AttentionItem = {
    id: string;
    chat: number;
    botChat?: number;
    source: string;
    at: number;
    due: number;
    stage: "soon" | "digest" | "held";
    requestId?: string;
    answerId?: number;
    message?: StoredPush;
};

export type AttentionDispatch = {
    sends: { chat: number; message: StoredPush; countCap: boolean }[];
    itemIds: string[];
};

export const AttentionDoc = defineDoc<{
    settings?: AttentionSettings;
    day?: { resetAt: number; sent: number };
    items: AttentionItem[];
    dismissed: Record<string, number>;
    muted: Record<string, number>;
    seenActions?: string[];
    dispatching?: AttentionDispatch;
    /** The Daily summary time the main bot last got its input for. */
    summaryAt?: number;
    wakeAt?: number;
    wakeTaskId?: string;
    wakeRev?: number;
}>({
    kind: "x.nadi.attention",
    version: 1,
    checkpointWhen: () => true,
    scope: "session",
    initial: () => ({ items: [], dismissed: {}, muted: {} }),
});
