/**
 * Persisted document descriptor and pure data shapes for Group threads (`GroupsDoc`).
 * Kept as a zero-back-dependency leaf so cleanup, commands, and readers do not import `groups.ts`.
 */
import { defineDoc, type ModelRef, type TaskId } from "@earendil-works/pi-durable";
import { rebased } from "../../../storage/docs.ts";
import type { GroupActivity } from "./group-activity.ts";

export type ParkedTurn = {
    taskId: TaskId;
    messageId: string;
    roomId: number;
    ordinal: number;
};

export type GroupModelNotice = {
    id: string;
    botId: string;
    model: ModelRef;
    text: string;
    at: number;
};

export type GroupFile = { id: string; name: string; mime: string; size: number };

export type GroupMessage = {
    id: string;
    /** "owner", "system" for a roster event, or the bot's id. */
    from: string;
    kind?: "roster";
    /** Legacy messages are treated as sequence zero. */
    seq?: number;
    name: string;
    text: string;
    at: number;
    /** For a bot's answer: the owner's message it answers. */
    replyTo?: string;
    /** A bot could not answer: why. */
    failed?: true;
    /** Display-only summary of this turn in its private room. */
    activity?: GroupActivity;
    /** A room refreshed its context for this ask; no private room or prompt data. */
    contextRefreshed?: true;
    /** For the owner's: the key the app sent it with, so a retry does not post it twice. */
    key?: string;
    /** For the owner's keyed send: digest of its words, picked mentions and files; a retry that differs is refused. */
    digest?: string;
    /** For the owner's: attached files, by staged upload id with display metadata (never a host path). */
    files?: GroupFile[];
    /** For the owner's message with files: who it went to when sent (picked bots, or every member). */
    to?: string[];
    /** The tracked hand-off whose result this is: another chat's work, not a turn of that bot in this Group. */
    delegation?: string;
    /** Attached files that did not reach a recipient, by bot id: file names only. */
    undelivered?: Record<string, string[]>;
};

/** The turn that handed work out of a Group: where its result goes, and who was there to read it. */
export type GroupOrigin = {
    groupId: string;
    messageId: string;
    originRoom: number;
    /** The Group's bots then, sorted. Anyone more or less, and the result stays with the owner. */
    members: string[];
    /** Join-aware audience fingerprint (`#hostAudience`): catches remove + rejoin (`from_here`) with identical member IDs. */
    audience?: string;
};

/** Work a Group's bot gave out, as the owner sees it there: a persistent bot's, or a disposable subagent's. */
export type GroupTask = {
    id: string;
    kind: "bot" | "subagent" | "host";
    botId?: string;
    name: string;
    state: string;
    place: "Host" | "Computer";
    folder: string;
    at: number;
    /** The chat to open; a subagent lives in the hidden room. */
    target?: number;
    /** The sanitized start of what was asked (`safeBriefPreview`); absent when it might be sensitive. */
    preview?: string;
    /** A Host run's conversation and id, for its run viewer (`openAgyRun`). */
    hostSessionId?: number;
    hostRunId?: string;
};

/** One of a Group's current rooms: a member's private conversation in it, never shown as a chat of its own. */
export type GroupLineageRoom = { botId: string; botName: string; room: number };

/** One active bot's live turn, from durable room state: safe display fields only. */
export type GroupLiveRow = {
    botId: string;
    name: string;
    messageId: string;
    state: "thinking" | "tool";
    tool?: string;
    label?: string;
    toolCalls: number;
};

export type GroupAsyncWake = {
    room: number;
    botId: string;
    origin: GroupOrigin & { request?: string };
    kind: "background" | "delegation";
    turn: number;
};

export type GroupPendingWake = {
    room: number;
    botId: string;
    origin: GroupOrigin & { request?: string };
    requestId: string;
    content: string;
    kind: "background" | "delegation";
    fallbackPost?: string;
};

export type GroupWakeInput = {
    origin: GroupOrigin & { request?: string };
    botId: string;
    requestId: string;
    content: string;
    kind: "background" | "delegation";
    fallbackPost?: string;
};

export type GroupWakeOutcome = {
    changedGroupId?: string;
    postedFallback?: {
        groupId: string;
        groupName: string;
        name: string;
        text: string;
        failed?: boolean;
    };
};

export type Group = {
    id: string;
    name: string;
    /** Bot ids, in the order they answer. */
    members: string[];
    messages: GroupMessage[];
    createdAt: number;
    /** The last assigned sequence, independent of how much history is retained. */
    lastSeq?: number;
    /** Absent for original members, who can see pre-existing history. */
    memberJoined?: Record<string, { afterSeq: number; summary?: string; summaryPending?: true }>;
    /** The bot's private conversation in this group, allocated on first use. */
    rooms?: Record<string, number>;
    /** The round going on: its task, original owner message, and exact turn it asks now. */
    round?: {
        taskId: TaskId;
        messageId: string;
        asking?: string;
        roomId?: number;
        ordinal?: number;
    };
    /** Turns parked when the owner moved on while a bot waited on an Ask/Secret card, keyed by botId. */
    parked?: Record<string, ParkedTurn>;
    /** The owner's messages waiting for the round going on to end, oldest first. */
    waiting?: { messageId: string; members: string[] }[];
    /** Automatic async follow-up turns taken per `${messageId}:${botId}` (bounded). */
    followUps?: Record<string, number>;
    /** Admitted background/delegation wakes whose reply posts to the group once their turn ends. */
    asyncWakes?: Record<string, GroupAsyncWake>;
    /** Background/delegation wakes waiting for the bot's room to go idle or spend limit to lift. */
    pendingWakes?: GroupPendingWake[];
    /** Bounded dedupe ledger of hard-capped fallback posts already appended to `messages`. */
    settledFallbacks?: string[];
};

export const GroupsDoc = defineDoc<{ groups: Record<string, Group> }>({
    kind: "x.noid.groups",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ groups: {} }),
});
