/**
 * Nadi's own durable documents. They live next to the transcripts in the same storage and change in the same
 * commits, so a crash never leaves them disagreeing with the conversation.
 *
 * Kinds are part of the stored data: rename one and old sessions lose it.
 */
import type { BotToolPolicy } from "../nadi/tools/policy-types.ts";
import type { BotProfile } from "../nadi/bots/bots.ts";
import type { GroupOrigin } from "../nadi/bots/coordination/groups.ts";
import type { WorkRole } from "../nadi/bots/coordination/work-guard.ts";
import type { RoutineModel } from "../triggers/routine-model.ts";
import type { DelegationPick, DelegationSelector } from "../nadi/bots/profile-model.ts";
import type { McpServer } from "../nadi/mcp/config.ts";
import type { McpCatalog } from "../nadi/mcp/connections.ts";
import type { JsonValue } from "@earendil-works/chord/json";
import {
    type CheckpointInfo,
    type ConversationId,
    defineDoc,
    defineDocFamily,
    type EntryId,
    type SubmissionId,
    type TaskId,
} from "@earendil-works/pi-durable";
import type {
    GateDecision,
    GateLogEntry,
    GatePending,
    GateState,
    HookGateClaim,
    HookGateReceipt,
    RoutineCreateReceipt,
} from "../access/gates.ts";
import type { Repeat } from "../runtime/when.ts";
import type { ProgramDecision } from "../triggers/routine-program.ts";
import type { ManagedFolderProof } from "../work/files/managed-storage.ts";
import type { Worktree } from "../work/code/worktrees.ts";

/**
 * Every document here keeps only its current value, so its stored history is one base and the deltas after it, and a
 * cold read replays them all: without a new base now and then, a busy one (spend, the sessions list) replays tens of
 * thousands. Writing a base drops the revisions before it. Not part of the stored semantics, so safe to change.
 */
export const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/** Pending intercom waits and the first input of the latest peer-influenced run in each chat. */
export const IntercomDoc = defineDoc<{
    asks: Record<
        string,
        {
            sender: string;
            recipient: string;
            task: TaskId;
            deadline: number;
            submission: SubmissionId;
        }
    >;
    influence: Record<string, { first: SubmissionId; external: boolean }>;
}>({
    kind: "nadi.intercom",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ asks: {}, influence: {} }),
});

export type SessionMeta = {
    title?: string;
    /** Naming state is independent of archive and retirement. */
    titleRevision?: number;
    autoTitle?: "seeded" | "queued" | "attempted" | "manual";
    naming?: import("../sessions/lifecycle/titles.ts").NamingState;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    /** Persisted timestamp of the last finished model run or non-silent script/report delivery. */
    lastEndedAt?: number;
    createdBy?: string;
    archived?: boolean;
    /** On a bot's original chat only: hide the chat without retiring the bot (`archived`). */
    chatArchived?: true;
    /** HTTP retry identity, committed with the fork and its resend task. */
    resendReceipt?: { key: string; hash: string };
    /** The session this one was forked from, and the last entry it inherited; no entry: forked before the first message. */
    forkedFrom?: {
        id: number;
        entryId?: number;
        returned?: true;
        /** Set only when an unscoped owner forks a private, active bot session. */
        ownerBot?: {
            anchor: number;
            botId: string;
            /** Om fork's creation-time recipient ceiling. Missing means no additional ceiling. */
            delegates?: string[];
        };
    };
    /** The session that started this one (`linked-sessions.ts`): a link only, which gives no access and owns nothing. */
    linkedFrom?: { id: number; role?: WorkRole; agent?: string; name?: string };
    /** The most Pi may spend here, in dollars, subagents included. */
    budget?: number;
    /** Optional token spend cap for this session, subagents included (`spend.ts`). */
    tokenBudget?: number;
    /** Schedule id marking a dedicated routine session (listed under Routines, not ordinary Sessions). */
    routine?: string;
    /**
     * A model made this routine with the `routine` tool (`bot`: the maker bot's id, or `chat` for a chat with no bot);
     * counted against that maker's routine limit.
     */
    routineMadeBy?: { bot: string };
    /** This routine was moved here from another bot's routine chat, which keeps its runs, history and spend. */
    movedFrom?: { session: number; bot?: string };
    /** A chat started for one run of a routine (`routine-run.ts`): hidden from Sessions, listed under the routine. */
    routineRun?: { home: number; schedule: string; key: string; admitted?: true };
    /** The last routine run here its bot settled quietly (`routine_quiet`); its end decides (`Schedules.quietlySettled`). */
    routineQuiet?: { requestId: string };
    /** Read ceiling of the first automated input only. Never look up a later revision for this turn. */
    programInput?: SubmissionId;
    programWake?: { id: string; grantHash: string; anchor: number; external?: true };
    /** Reserved observation only: the owning task, input identity and immutable authority ceiling. */
    program?: {
        root: TaskId;
        inputHash: string;
        grantHash: string;
        action?: { home: number; schedule: string; id: string; task: TaskId };
    };
    /** A private conversation for one bot in a group, never the bot's primary chat. */
    groupRoom?: { groupId: string; botId: string };
    /** Owner-only tangent fork, hidden from the normal session lists. */
    scratch?: { of: number; at: number; effects?: true; ended?: "discarded" | "returned" };
    /** Its own checkout, retained as read-only history after release. */
    worktree?: Worktree;
    /** The session of Pi's in the terminal this one continues, and how many messages its file had then. */
    fromPi?: { session: string; count: number };
    /** Owner-created chat that never automatically includes Samskara. Set only at creation. */
    samskaraOff?: true;
    /**
     * Where an explicit task folder was placed at creation, so a path both sides may have (`/srv/x`) never flips side
     * on replay or restart. Applies while the session works at or inside `folder`; absent: placement by path.
     */
    placement?: { env: "host" | "computer"; folder: string };
    /** The bot definition and its original chat. */
    bot?: BotProfile;
    /** Owner request for the original Om; applied before startup resumes Durable. */
    omPlacementRequest?: { placement: "host" | "docker"; reason?: string };
    /** Where a profile chat last got its model and thinking. Old chats without this field count as overrides. */
    modelSource?: "file" | "override";
    /** Setup can revisit its own choices for an unused Om, never a manual selection. */
    setupModel?: true;
    omSpeedPicked?: true;
    /** An independent chat of an existing bot, with its own frozen tool choice. */
    profileSession?: {
        anchor: number;
        requestKey: string;
        tools: BotToolPolicy;
        firstTextHash?: string;
        draftChoiceHash?: string;
        /** Exact creation-time pair and request, only for a fresh delegation with an explicit selector. */
        delegationPick?: DelegationPick;
        /** The project folder a hand-off started this chat in, instead of the bot's own workspace. */
        workFolder?: string;
    };
    /** The session tools' call that started it: a call run again after a restart finds it, not a second one. */
    startedBy?: string;
    /** Source of the working-tool and skill ceiling on a session started by a bot. */
    botStartedFrom?: number;
};

export const chatIsArchived = (meta?: SessionMeta): boolean =>
    meta?.archived === true || meta?.chatArchived === true;

export function sessionArchiveFlags({ bot, archived, chatArchived }: SessionMeta) {
    return {
        ...(chatArchived === true ? { archived: true } : {}),
        ...(bot && archived === true ? { botRetired: true as const } : {}),
    };
}

export type SessionsCatalogue = {
    items: Record<string, SessionMeta>;
    pendingProfileSessions?: Record<string, { id: number; anchor: number; textHash: string }>;
    /** Durable create receipts for `POST /api/routines` by `<ownerId>:<attemptId>` (newest 200). */
    routineCreates?: Record<string, RoutineCreateReceipt>;
    /** Routines moved to another bot, by `oldHome:scheduleId:newAnchor`: a retried move returns the moved routine. */
    routineMoves?: Record<string, RoutineCreateReceipt>;
};

/**
 * Its catalogue entry went in the same commit that wrote this. `conversations`: what a later purge takes. `done`: when
 * all live runs, background tasks, queued inbox items, watches, and schedules were aborted and drained. Stage 1 removal
 * is irreversible from Nadi (there is no in-app undo/restore); managed files (`uploads/`, `worktrees/`) and SQLite rows
 * stay on disk until an explicit Stage 2 startup purge succeeds.
 */
export type RemovedSession = {
    title?: string;
    cwd: string;
    conversations: number[];
    by: string;
    at: number;
    worktree?: Worktree;
    /** The session it was forked from: a fork of this one still reads that session's uploads and bot policy through it. */
    forkedFrom?: { id: number; entryId?: number };
    /** Policy-ancestry hints preserved across tombstones so surviving descendants keep their bot tool policy and visibility guard. */
    linkedFrom?: { id: number };
    botStartedFrom?: number;
    profileSession?: SessionMeta["profileSession"];
    bot?: BotProfile;
    /** Bot id when this tombstone was a retired bot anchor, for diagnostics. */
    botId?: string;
    /** Directory scopes captured in the removal commit. Older records authorize no file deletion. */
    folders?: {
        uploads: Record<string, ManagedFolderProof>;
        worktree?: ManagedFolderProof;
    };
    /** Upload folders still retained (awaiting Stage 2 purge or needed by a surviving fork). */
    keepUploads?: number[];
    done?: number;
    /** When the session's rows were purged from `pocket.sqlite`. Absent while a live fork still reads it. */
    purged?: number;
    left?: string[];
};

/** Stored data: never rename the kind. */
export const DeletedDoc = defineDoc<{ items: Record<string, RemovedSession> }>({
    kind: "pocket.deleted",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** The catalogue of user-facing sessions. Subagents and unadmitted first sends are not listed in `items`. */
export const SessionsDoc = defineDoc<SessionsCatalogue>({
    kind: "pocket.sessions",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

export type BotPolicies = {
    bots: Record<string, BotToolPolicy>;
    /** A reload of an original session does not change the bot-wide defaults. */
    sessionFile?: Record<string, BotToolPolicy>;
    /** A derived conversation's ceiling, intersected with its origin's live selection. */
    derivedSkills?: Record<string, string[] | { exclude: string[] }>;
    derivedPreloadSkills?: Record<string, string[]>;
    /** An owner fork's creation-time tool ceilings, intersected with its origin's live selection. */
    derivedTools?: Record<string, string[] | { remove: string[] }>;
    derivedMcp?: Record<string, string[][]>;
    /** A named subagent uses the target bot's workspace and policy, not its parent's. */
    namedChildren?: Record<
        string,
        {
            bot: string;
            cwd: string;
            callerLocal?: true;
            tools: string[] | { remove: string[] };
            /** The spawn asked for no tools (`tools: []`): no MCP either (`worker-policy.ts`). */
            noTools?: true;
            skills?: string[];
            excludeSkills?: string[];
            preloadSkills?: string[];
            /**
             * Worker memory (`worker-context.ts`): `read`, `none`, or `write` only with `self` (the caller's own
             * profile). Absent on older children, which keep their behaviour, workspace notes included.
             */
            memory?: "read" | "none" | "write";
            self?: true;
            /** The run that spawned it: a worker reads Samskara only if none of these was outside input. */
            spawnInputs?: SubmissionId[];
            /** The agent file opted out of its workspace `AGENTS.md`. */
            agentsMd?: false;
            /**
             * Bound under the live worker policy (`nadi/tools/worker-policy.ts`): the target's own list, the caller's
             * MCP and the target's explicit read-only MCP. Absent on older children, which keep intersecting all.
             */
            composition?: 1;
        }
    >;
    /**
     * Workers spawned as their caller's own profile (`agent: "self"`, `worker-context.ts`): their memory only. Not
     * named children, so tool policy never reads them. Self children spawned before this have none.
     */
    selfWorkers?: Record<
        string,
        {
            bot: string;
            memory: "read" | "none" | "write";
            self: true;
            spawnInputs?: SubmissionId[];
        }
    >;
};

export const BotPoliciesDoc = defineDoc<BotPolicies>({
    kind: "x.noid.bot-policies",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ bots: {} }),
});

/** A message that Stop took out of the queue: it waits, and goes to Pi only when someone sends it. */
export type HeldMessage = {
    /** The id of the queued message it was. */
    key: string;
    /** Pi Durable's `UserInput`, as it was queued. */
    content: JsonValue;
    mode: "steer" | "followUp";
    /** The request id it goes out with: its sender's, so it stays theirs, and a retry never sends it twice. */
    requestId: string;
    /** Pi Durable's `InputEntry`, when it had one. */
    entry?: JsonValue;
    /** Who wrote it, when a person did. */
    by?: string;
    heldAt: number;
};

/**
 * The request id a message a Stop held goes again under (`Commands.#hold`): its first one's, so it stays its sender's,
 * with the old submission's id. A subagent's reporter follows it by this id (`extensions/subagents.ts`).
 */
export function heldRequest(request: string, submission: number): string {
    return `${request.replace(/(~\d+)+$/, "")}~${String(submission)}`;
}

/** The messages a Stop kept from the queue, in their order (`Commands.abort`, `Commands.sendHeld`). */
export const HeldDoc = defineDoc<{ items: HeldMessage[] }>({
    kind: "pocket.held",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: [] }),
});

/** Favorite working folders in shortcut order, private to each person and shared by their devices. */
export const FolderFavoritesDoc = defineDoc<{ users: Record<string, string[]> }>({
    kind: "pocket.folder-favorites",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

export const UserAttentionDoc = defineDoc<{
    users: Record<string, { seen: Record<string, number>; groupSeen: Record<string, number> }>;
}>({
    kind: "nadi.user-attention",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

/** Shared sidebar organization; folder collapse states and the filter stay on each device. */
export const SidebarLayoutDoc = defineDoc<{
    users: Record<
        string,
        {
            rev: number;
            layout: {
                pinned: string[];
                pinnedSessions: Record<string, number[]>;
                folders: { id: string; name: string; items: string[]; separatorAfter: boolean }[];
                topOrder: string[];
                botOrder: string[];
                sessionPins: number[];
                unread?: number[];
                collapsedBots?: string[];
            };
        }
    >;
}>({
    kind: "nadi.sidebar-layout",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

export type SidebarState = ReturnType<
    typeof SidebarLayoutDoc.definition.initial
>["users"][string]["layout"];

/**
 * a session's last run's failure line, and when it failed, so the session list still shows it after a restart
 * (pi-pocket 223a03d8, e55e001d): `#failed` and `#endedAt` in app.ts are memory only. A later run clears it.
 */
export const RunFailureDoc = defineDoc<{ text?: string; at?: number }>({
    kind: "x.noid.run-failure",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * The addresses this session knows its linked sessions by, so no session id goes into its transcript. A fork starts with
 * none, so it leaves the team: the addresses in the history it inherited do not resolve there.
 */
export const LinkedSessionPeersDoc = defineDoc<{ peers: Record<string, number> }>({
    kind: "pocket.linked-session-peers",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ peers: {} }),
});

/**
 * Messages between the linked sessions of one team since a person last wrote in any of them, kept on the team's top
 * session. Before 0.19.0 sessions stopped past 20 until a person wrote; since 0.28.0 nothing counts them, and this is
 * no longer written. Kept so the copies older versions stored keep their definition.
 */
export const LinkedSessionRelayDoc = defineDoc<{ sent: number }>({
    kind: "pocket.linked-session-relay",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ sent: 0 }),
});

/**
 * What each call to start or message a linked session did, by its key hashed with the session: the session it made or
 * messaged, whom Pi worked for, and when. A call run again finds it, so it acts once. `linked-sessions.ts` keeps them
 * 30 days, and the newest 1000, as `shell.ts` keeps its requests. (Not a document family: those cannot be pruned.)
 */
export const LinkedSessionCallsDoc = defineDoc<{
    items: Record<string, { conversationId?: number; by?: string; at: number }>;
}>({
    kind: "pocket.linked-session-calls",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * Who wrote each user message, by entry id. `requesters` holds, for a message no person wrote (a parent's message to
 * its subagent), whose work it is: the person the parent worked for then. `requests` is unused.
 */
export const AuthorsDoc = defineDoc<{
    requests: Record<string, string>;
    entries: Record<string, string>;
    requesters?: Record<string, string>;
}>({
    kind: "pocket.authors",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ requests: {}, entries: {} }),
});

export type ArtifactType = "html" | "markdown" | "svg";

export type ArtifactVersion = {
    version: number;
    /** The tool task that wrote it; a replayed call finds its version instead of writing another. */
    taskId: TaskId;
    /**
     * The call within that task. One codemode task makes many calls; versions from before this field match on the task
     * alone.
     */
    callId?: string;
    size: number;
    createdAt: number;
};

export type ArtifactMeta = {
    title: string;
    type: ArtifactType;
    versions: ArtifactVersion[];
};

/** The artifacts of one conversation, newest version last. Bodies live in `ArtifactBodyDoc`. */
export const ArtifactsDoc = defineDoc<{ items: Record<string, ArtifactMeta> }>({
    kind: "pocket.artifacts",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ items: {} }),
});

/** Latest published image at each fork point, independently of compaction and transcript pages. */
export const LatestImageDoc = defineDoc<{ entry?: EntryId }>({
    kind: "nadi.latest-image",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "rewindable",
    fork: "asOf",
    initial: () => ({}),
});

/** Requested speed at each conversation boundary. An absent value means Normal. */
export const RequestSpeedDoc = defineDoc<{ speed?: "fast" }>({
    kind: "nadi.request-speed",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "rewindable",
    fork: "asOf",
    initial: () => ({}),
});

/** One artifact version's content, keyed `<artifactId>@<version>`. */
export const ArtifactBodyDoc = defineDocFamily<{ content: string }, { content: string }>({
    kind: "pocket.artifact-body",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: (seed) => ({ content: seed.content }),
});

/** Redacted output clipped out of model history, private to the producing conversation. */
export const ToolOutputDoc = defineDocFamily<{ text: string }, { text: string }>({
    kind: "nadi.tool-output",
    version: 1,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    checkpointWhen: () => true,
    initial: ({ text }) => ({ text }),
});

/** Whose work a subagent does: a tracked hand-off's, or a Group turn's (`request` is that turn's own input). One of them. */
export type HelperOrigin = {
    cleanDelegationWake?: true;
    delegation?: string;
    group?: GroupOrigin & { request: string };
};

export type SubagentRecord = {
    /** Resolved profile at spawn, distinct from the handle that keys this record. */
    agent?: string;
    conversationId: ConversationId;
    /** Answers already reported to the parent: several messages can end in one answer, reported once. */
    reported: EntryId[];
    /** What the parent asked it last, the start of it, and when. */
    asked?: string;
    askedAt?: number;
    /** The last activity a person hid from the parent’s subagents bar. */
    hiddenAt?: number;
    /**
     * When it last answered, or failed to (`failed`), what the parent asked, or, once it failed, a person's own message to
     * it; and why it failed, or that it was stopped.
     */
    answeredAt?: number;
    failed?: boolean;
    error?: string;
    /**
     * The failure a person dealt with (seen, or dismissed), by its `answeredAt`: it needs nobody now. A later failure has
     * a later time, so it needs them again.
     */
    dealtAt?: number;
    /**
     * Who stopped it last, a person or its parent (`subagent stop`), and when (Pi Pocket e3aa23d1). It counts for a
     * message sent before then: one sent after, or a held one followed since, is not the one it stopped.
     */
    stoppedBy?: { by: "person" | "parent"; at: number };
    /** Its last answer stayed here: the Group that asked is gone, or others read it now. */
    held?: true;
    /** Optional soft-guard resource key and role inherited across follow-up sends to this subagent. */
    resourceKey?: string;
    role?: WorkRole;
};

/** Active work entry for a subagent reporter task while running or reporting. */
export type SubagentWork = {
    name: string;
    origin: HelperOrigin;
    child: ConversationId;
    submission?: SubmissionId;
    resourceKey?: string;
    role?: WorkRole;
    startedAt?: number;
};

/** A subagent's report waiting to go to its parent: all those waiting go together, as one message. */
export type PendingReport = {
    cleanDelegationWake?: true;
    name: string;
    text: string;
    /** True only when the parent turn that sent this subagent work passed `isDirectOwnerModelTurn`. */
    ownerDirect?: true;
    /** Owner user id verified at dispatch time when `ownerDirect` is true. */
    ownerId?: string;
    /** Only reports of the same work go together. */
    origin?: HelperOrigin;
};

/** Values codemode scripts keep with `store(key, value)`, read back with `load(key)` in later scripts. */
export const CodemodeStoreDoc = defineDoc<{ values: Record<string, JsonValue> }>({
    kind: "pocket.codemode-store",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ values: {} }),
});

export type ProgramRead =
    | { tool: "read"; path: string }
    | {
          tool: string;
          server: string;
          operation: string;
          generation: number;
          digest: string;
          args: Record<string, JsonValue>;
      };

export type ProgramAction = {
    id: string;
    tool: string;
    args: Record<string, JsonValue>;
    pin?: Omit<Extract<ProgramRead, { server: string }>, "args">;
};
export type ActionReceipt = {
    id: string;
    status: "pending" | "failed" | "uncertain" | "confirmed" | "previous";
};
export type ProgramGrant = {
    classify?: true;
    actions?: ProgramAction[];
    trigger?: "webhook" | "github";
    placement: "host" | "computer";
    anchorCwd: string;
    bot: string;
    cwd: string;
    revision: number;
    sourceHash: string;
    reads: ProgramRead[];
};

/** A logical effect outlives the sidebar history, configuration edits and hook dedup window. */
export const ProgramEffectDoc = defineDocFamily<{ status?: "confirmed" | "uncertain" }, null>({
    kind: "nadi.program-effect",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/** Owner-bound observation authority on the original bot, keyed by routine. Absent = revoked. */
export const ProgramGrantDoc = defineDocFamily<{ grant?: ProgramGrant }, null>({
    kind: "nadi.program-grant",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/** One script's nested-call reservations, retained across attempts until the script settles. */
export const CodemodeBudgetDoc = defineDoc<{
    enabled: boolean;
    deadline?: number;
    calls: Record<string, boolean>;
    active: TaskId[];
}>({
    kind: "x.noid.codemode-budget",
    version: 1,
    scope: "task",
    initial: () => ({ enabled: false, calls: {}, active: [] }),
    checkpointWhen: () => false,
});

/** A conversation's named background subagents, and the reporter task of each message sent to them. */
export const SubagentsDoc = defineDoc<{
    agents: Record<string, SubagentRecord>;
    reporters: Record<string, TaskId>;
    /** Reports not yet sent to the parent. */
    outbox?: PendingReport[];
    /** The task sending them, while there is one. */
    courier?: TaskId;
    /**
     * The batch taken from the outbox, kept until it has left the parent's queue, with the request id it goes with: a
     * courier that stops before then leaves it to the next, which sends it again under that id, so it goes once.
     */
    sending?: {
        request: string;
        reports: PendingReport[];
        /** A person took it out of the parent's queue (the queue's ×, or Stop): it is gone, not sent again. */
        discarded?: true;
    };
    /** Messages to subagents not yet reported on that belong to a hand-off, Group turn, or guarded resource, by reporter task. */
    work?: Record<string, SubagentWork>;
    /**
     * Batches of such reports, by request id. A Group's stays until the commit that posts its answer, or holds it, so a
     * restart in between posts it once.
     */
    wakes?: Record<string, { names: string[]; origin: HelperOrigin }>;
    /** How many batches went so far, for their request ids. */
    batches?: number;
    /**
     * Why the reports wait, while a spend limit holds them back: the parent would start a turn for them that its
     * session, or whoever pays there, may not pay for. They go when the limit is raised.
     */
    held?: string;
    /** An earlier build's names of the batch in the queue: no longer written, and cleared where found. */
    delivering?: string[];
}>({
    kind: "pocket.subagents",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    // A fork starts without subagents: they belong to the conversation that spawned them.
    fork: "initial",
    initial: () => ({ agents: {}, reporters: {} }),
});

export type TeamEngine = "quick" | "session";

export type TeamOperationStatus =
    "admitting" | "running" | "reporting" | "delivered" | "failed" | "stopped" | "held";

/**
 * One durable worker operation owned by a coordinator (`team-router.ts`).
 * Operation-scoped rather than chat-wide, so unrelated historical linked sessions never block settlement.
 */
export type TeamWorkerOperation = {
    id: string;
    engine: TeamEngine;
    /** Target worker handle: subagent name for `quick`, linked address (`session-...`) for `session`. */
    handle: string;
    worker?: ConversationId;
    origin?: HelperOrigin;
    ownerDirect?: true;
    ownerId?: string;
    requestedBy?: string;
    /** Native worker submission request id, used to reconcile interrupted admission across restarts. */
    requestId: string;
    submission?: SubmissionId;
    reporter?: TaskId;
    status: TeamOperationStatus;
    /** Exact assistant answer entry of the completed run (never "latest transcript entry"). */
    answerEntry?: EntryId;
    reportRequestId?: string;
    wakeSubmission?: SubmissionId;
    error?: string;
    role?: WorkRole;
    resourceKey?: string;
    createdAt: number;
    updatedAt: number;
    stoppedBy?: { by: "person" | "parent"; at: number };
};

export type TeamCallOutcome = {
    action: "start" | "send" | "ask" | "reply" | "stop" | "accept";
    engine: TeamEngine;
    handle?: string;
    worker?: ConversationId;
    operationId?: string;
    /** Exact run task id bound by `stop`, so replay never aborts newer work. */
    boundRunTaskId?: TaskId;
    by?: string;
    result?: string;
    at: number;
};

export type TeamAskRecord = {
    id: string;
    from: ConversationId;
    to: ConversationId;
    fromAddress: string;
    toAddress: string;
    question: string;
    answer?: string;
    status: "pending" | "answered" | "stopped";
    createdAt: number;
    answeredAt?: number;
};

export type TeamWorkState = {
    operations: Record<string, TeamWorkerOperation>;
    calls: Record<string, TeamCallOutcome>;
    asks?: Record<string, TeamAskRecord>;
};

/** Durable worker operations, replay bindings, and Q&A correlations for the unified `team` tool. */
export const TeamWorkDoc = defineDoc<TeamWorkState>({
    kind: "nadi.team-work",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ operations: {}, calls: {} }),
});

export type ChatMessage = {
    /** Made from the client's request id, so a retried send does not post twice. */
    id: string;
    userId: string;
    /** The sender's name when sent, for people removed since. */
    name: string;
    text: string;
    at: number;
    /** "event": a line of activity ("Alex stopped the run"), not something someone wrote. */
    kind?: "event";
    /** People named with `@Name` in the text. */
    mentions?: string[];
    /** A transcript message this one discusses. */
    quote?: { entryId: number; text: string };
};

/** The people's side chat in one conversation, oldest first, with activity lines. Pi does not see it. */
export const ChatDoc = defineDoc<{ messages: ChatMessage[] }>({
    kind: "pocket.chat",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ messages: [] }),
});

/** Messages a chat keeps; older ones drop off. */
export const CHAT_LIMIT = 500;

/** Emoji reactions to transcript entries: entry id → emoji → user ids. */
export const ReactionsDoc = defineDoc<{ entries: Record<string, Record<string, string[]>> }>({
    kind: "pocket.reactions",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ entries: {} }),
});

export type Pin = {
    /** `e<entryId>` or `c<chatId>`: pinning the same thing again unpins it. */
    id: string;
    entryId?: number;
    chatId?: string;
    /** A snippet of what was pinned, taken when pinned. */
    text: string;
    /** Who wrote the pinned message: a person's name or "Pi". */
    author: string;
    by: string;
    at: number;
};

/** Pinned messages of one conversation, newest last. */
export const PinsDoc = defineDoc<{ items: Pin[] }>({
    kind: "pocket.pins",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ items: [] }),
});

export type Notes = { text: string; rev: number; by?: string; at?: number };

/** One shared notes page per conversation. `rev` rises with every save, so two editors cannot overwrite each other unseen. */
export const NotesDoc = defineDoc<Notes>({
    kind: "pocket.notes",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ text: "", rev: 0 }),
});

export type Turns = { on: boolean; driver?: string; asks: string[] };

/** Take turns: while on, only the driver sends to Pi or changes its settings. */
export const TurnsDoc = defineDoc<Turns>({
    kind: "pocket.turns",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ on: false, asks: [] }),
});

/** `ask`: a question (Pi's `ask`), answered or declined rather than allowed or denied. */
export type Decision = { allow: boolean; by: string; userId: string; at: number; ask?: true };

/** Who allowed or denied each tool call Lancet Guard asked about, by tool call id. */
export const DecisionsDoc = defineDoc<{ calls: Record<string, Decision> }>({
    kind: "pocket.decisions",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ calls: {} }),
});

/** The text a subagent report starts with; the UI renders these as report cards. */
export const REPORT_PREFIX = "[subagent ";

/** Why a subagent that was stopped did not answer, in its report and its record. */
export const STOPPED = "stopped before it answered";

export type ScheduledProgram = {
    trigger?: ProgramGrant["trigger"];
    grantHash: string;
    id: string;
    anchor: number;
    revision: number;
    version: string;
    sourceHash: string;
};

export type Schedule = {
    program?: ScheduledProgram;
    programAttempt?: ScheduleRun;
    programPlan?: {
        root: TaskId;
        decision: ProgramDecision;
        chat?: number;
        hold?: "delivery" | "action";
    };

    /** Screened text for the one pending external occurrence, never copied to history. */
    programPayload?: string;
    /** Short and stable: what people and Pi use to cancel it. */
    id: string;
    /** What was asked for, as shown in the list. */
    text: string;
    /** What Pi gets: the text marked as scheduled, with who set it when several people use this server. */
    content: string;
    /** When it goes out next. Zero for signal-only webhook programs, never a deadline. */
    next: number;
    every?: Repeat;
    /** The time zone its clock times are in. */
    zone: string;
    /** Who set it; absent when Pi did. */
    by?: string;
    /** For one Pi set up: whom Pi worked for then. It goes out as Pi's, but as their work. */
    requestedBy?: string;
    /** A tool set up this schedule during an external webhook, watch, or relay turn. */
    externalRelay?: true;
    createdAt: number;
    /** How many times it went out: each time sends with its own request id, so a restart never sends one twice. */
    runs: number;
    /** How many of a repeat's times sent nothing because its last message still waited in the queue (`schedules.ts`). */
    skipped?: number;
    /** When the newest of those was. */
    skippedAt?: number;
    /** A due send refused before admission; an unsent one-shot stays here for Run now. */
    admissionError?: string;
    /** The durable task that sends it. */
    taskId: TaskId;
    /** Set by the same call already, when a tool call is replayed: its `taskId:callId`. */
    key?: string;
    /** Its latest sendings, oldest first: what came of each is found by its request id. */
    history?: ScheduleRun[];
    /** Optional owner-written Host gate script name (`~/.noid/gates/<name>`). */
    gate?: string;
    /** Monotonic gated-occurrence counter kept separate from `runs` (which counts actual sends). */
    gateTicks?: number;
    /** Changes on gate replacement or detachment, even if the same script is later reattached. */
    gateRevision?: number;
    /** Persisted JSON state passed to the gate script on its next run. */
    gateState?: GateState;
    /** Unresolved wake whose proposed state awaits turn completion. */
    gatePending?: GatePending;
    /** Last persisted gate decision, reused across restarts before admission. */
    gateDecision?: GateDecision;
    /** Owner-only recent gate outcomes (newest 20). */
    gateLog?: GateLogEntry[];
    /** A note was committed for the current gate failure streak. */
    gateNoticeOpen?: true;
    /** A routine with no model: the gate script's context is the message. */
    script?: true;
    /** Where a routine runs; absent means its own chat, the one that holds this schedule. */
    runIn?: RoutineChat;
    /** Starts a fresh chat per run; model routines pin `selector`, script-only routines use `passive: true`. */
    perRun?: { selector?: Required<DelegationSelector>; passive?: true };
    /** Owner override for model-backed fresh sends only. Absent keeps the original per-run pin. */
    modelChoice?: RoutineModel;
    /** Fresh destination allocated in the create commit, before any admission. */
    runAllocation?: { requestId: string; chat: number };
    /** Where its output goes; absent means `here`, the chat it runs in. */
    deliver?: Delivery[];
    /** The newest admitted sending, written in its admission commit: a replay looks in the same chat. */
    sent?: { requestId: string; chat?: number; fallback?: true; provider?: string };
    /** A script-only routine without `every` ran its one time: it stays to be seen and never runs again. */
    ended?: RoutineEnd;
    /** The owner paused this repeat: each due time passes without sending, and Resume picks up at the next one. */
    paused?: { at: number };
    /** Due times (ms) of a repeat the owner skipped or ran early, oldest first; each passes once without sending. */
    ownerSkips?: number[];
    /** Changes with each owner edit of when it goes out: the key its task's sleep wakes on (`schedules.ts`). */
    timing?: number;
    /** Since when a routine's due times pass at its own spend cap (its chat was told once); gone once one runs. */
    capPass?: { at: number };
    /** Runs left for a routine that stops after some (a reminder is 1): each run that goes out takes one. */
    times?: number;
    /** Removed from Routines, its chat archived, once its last run (`times`) succeeded. */
    drop?: true;
    /** The last run (`times` reached 0): watched until it ends, to drop or keep the routine. */
    finalRun?: { chat: number; requestId: string };
    /** A routine with `times` that ran them all and stays listed: kept, or its last run failed. */
    finished?: { at: number; outcome: "done" | "failed" };
};

export type RoutineChat = {
    kind: "chat";
    chat: number;
    /** The owner chose it while it was shared. Absent: it gets runs only while it is private. */
    shared?: true;
    /** It was Om's chat when chosen. Absent: it gets no runs once it is Om's. */
    om?: true;
};
export type Delivery = { kind: "here" };

export type RoutineEnd = { at: number; outcome: "delivered" | "silent" | "failed" };

/**
 * One sending of a schedule: at its time, or when someone ran it now. `provider`: the session's model's then, which a
 * quota it ran into belongs to.
 */
export type ScheduleRun = {
    classifier?: import("../triggers/program-classify.ts").ClassifierReceipt;
    actions?: ActionReceipt[];
    recovery?: "action" | "delivery";
    program?: {
        decision: "skip" | "report" | "wake" | "error";
        reason: string;
        delivery: "silent" | "delivered" | "admitted" | "failed";
        revision: number;
    };
    at: number;
    requestId: string;
    now?: true;
    provider?: string;
    /** The chat it was sent to, when not the schedule's own. */
    chat?: number;
    /** Run it now: the due time this run went out instead of. */
    replaced?: number;
    /** Outcome of a legacy script-only routine run (no model submission). */
    scriptOutcome?: "delivered" | "silent" | "failed";
    /** Failure reason for a failed script-only routine run. */
    error?: string;
    /** The woken bot settled this run quietly (`routine_quiet`): a successful run with nothing to tell. */
    quiet?: { reason: string };
};

/** Messages that go to Pi later, or on repeat. A fork starts without them: they belong to who set them up. */
export const ScheduleDoc = defineDoc<{ items: Record<string, Schedule> }>({
    kind: "pocket.schedules",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** The last check of a goal: whether it passed, its exit code, and the end of its output. */
export type GoalCheck = { passed: boolean; code: number; at: number; tail: string };

/**
 * "Done when": Pi keeps working until a check command passes, up to `max` checks. `counted` holds the generation
 * tasks whose answer was checked already, so an answer replayed after a restart is not counted twice.
 */
export type Goal = {
    command: string;
    by: string;
    max: number;
    tries: number;
    status: "working" | "met" | "gave-up";
    last?: GoalCheck;
    counted: string[];
};

export const GoalDoc = defineDoc<{ goal?: Goal }>({
    kind: "pocket.goal",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * What Pi spent for each person, in dollars: the work goes to whoever asked for it. `counted` is how much of each
 * conversation's spend is in `people` already, so every dollar is counted once, also across restarts. `tokensCounted`
 * is the same for tokens. `routines` is what each routine's runs spent in other chats than its own, by the routine's
 * chat; it adds to what that chat spent itself. Both are absent in older data: nothing counted yet.
 */
export type SpendState = {
    people: Record<string, number>;
    counted: Record<string, number>;
    tokensCounted?: Record<string, number>;
    routines?: Record<string, { cost: number; tokens: number }>;
};
export const SpendDoc = defineDoc<SpendState>({
    kind: "pocket.spend",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ people: {}, counted: {} }),
});

export type Lesson = {
    /** Short and stable: what Pi and people use to change or remove it. */
    id: string;
    text: string;
    /** The project it is for (`memory.ts`: the repository's shared git folder, or the folder); absent: everywhere. */
    project?: string;
    /** The project's folder name, for people to read. */
    projectName?: string;
    /** The session it came from: a subagent's lesson is its session's. */
    from?: { conversationId: number; title: string };
    /** Who saved it, or whom Pi worked for when it did. */
    by: string;
    byPi: boolean;
    createdAt: number;
    updatedAt?: number;
    /** Saved by Pi, or by someone who is not the owner: unused until the owner approves it. */
    pending?: boolean;
    /**
     * A change to it in force that waits for the owner, as Pi or a guest proposed it: new text, or forgetting it. The
     * lesson stays as it is until then.
     */
    proposal?: { text?: string; forget?: boolean; by: string; byPi: boolean; at: number };
    /** The tool call that made it, `taskId:callId`: the call run again finds it instead of saving another. */
    key?: string;
};

/**
 * Memory: short lessons Pi keeps across sessions, by id, for one project or everywhere. Pi gets those that apply in
 * its system prompt (`extensions/memory.ts`).
 */
export const MemoryDoc = defineDoc<{ items: Record<string, Lesson> }>({
    kind: "pocket.memory",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/**
 * The page a conversation's browser last showed, and its size, to open it again after a restart. The page itself lives
 * in memory only (`browser.ts`).
 */
export const BrowserDoc = defineDoc<{
    url?: string;
    viewport?: { width: number; height: number; scale: number; mobile: boolean };
}>({
    kind: "pocket.browser",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({}),
});

/**
 * The extensions' commands one person ran here, keyed by the person's id: each request id with its task, oldest first.
 * A request sent again, also after a restart, finds its task. A fork starts without them.
 */
export const CommandRequestsDoc = defineDocFamily<{ items: Record<string, number> }, null>({
    kind: "pocket.extension-command-request",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * The `!` commands people started here, by request id (`user:request`), oldest first: a request sent again after its
 * reply was lost runs its command once, also across a restart. A fork starts without them.
 */
export const ShellRequestsDoc = defineDoc<{ items: Record<string, number> }>({
    kind: "pocket.shell-requests",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * A bot's follows (`session-tools.ts`), by the key of the tool call that made each, so a call run again finds the
 * follow it made. `doneAt` marks one that reported (or was stopped); it stays a day, then goes.
 */
export const FollowsDoc = defineDoc<{
    items: Record<string, { taskId: number; session: number; at: number; doneAt?: number }>;
}>({
    kind: "pocket.session-follows",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * Which provider pays, as a bot was last told to ask its person (`session-tools.ts`): the models their words named, at
 * more than one provider, and the newest entry of the bot's conversation then (`at`). Their next message answers it
 * when it is just one of those providers' whole name or id, in the same context.
 */
export const ProviderAskedDoc = defineDoc<{
    asked?: { models: { provider: string; id: string }[]; at: number };
}>({
    kind: "pocket.provider-asked",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * Om's compactions whose summary it wrote itself (`nadi/context/compaction.ts`), by task id: their cost is in `pi.usage`,
 * added once. The newest few are kept.
 */
export const NadiCompactionDoc = defineDoc<{ counted: number[] }>({
    kind: "pocket.noid-compaction",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ counted: [] }),
});

/** Whether a PR watch still looks (`watching`), or why it stopped. */
export type WatchStatus = "watching" | "merged" | "closed" | "gave-up" | "failed" | "expired";

/** A session's watch of its pull request (`watches.ts`). */
export type PrWatch = {
    /** `owner/name`, or `host/owner/name` for GitHub Enterprise. */
    repo: string;
    number: number;
    url: string;
    title: string;
    branch: string;
    /** The PR is in another repository than the session's folder: Pi is told to work in a checkout of it. */
    elsewhere?: boolean;
    /**
     * `gh`'s account could not push to the PR's repository when the watch began, so GitHub does not tell it who can
     * write there: members' and collaborators' remarks do not count, only the owner's (and bots' reviews).
     */
    unchecked?: boolean;
    /** Whose work it is: messages go to Pi for them, and their checks and spend limit apply. */
    by: string;
    /** Pi set it up, for `by`. */
    byPi?: boolean;
    createdAt: number;
    /** The durable task that looks. */
    taskId: TaskId;
    status: WatchStatus;
    /** When it looks next. */
    next: number;
    /** Messages sent to Pi, and the most it sends. */
    sent: number;
    max: number;
    /** Comments older than this were there before the watch: ISO time, as GitHub gives it. */
    since: string;
    /** Comments, reviews, and review comments told already, by id. */
    seen: string[];
    /** The commit whose failed checks Pi was told about, and the one whose conflicts. */
    failedSha?: string;
    conflictSha?: string;
    /** What the last look found, for the bar: the checks of the PR's last commit. */
    checks?: "pending" | "passed" | "failed" | "none";
    lastAt?: number;
    /** When it last found something to tell: two weeks with nothing and it stops. */
    lastNewsAt: number;
    /** Looks or sends in a row that failed, and why the last did: it stops after a while of them. */
    errors: number;
    note?: string;
    /** The tool call that set it up, so a replayed call finds it. */
    key?: string;
};

/** A session's PR watch. A fork starts without it: the PR is the session's. */
export const WatchDoc = defineDoc<{ watch?: PrWatch }>({
    kind: "pocket.pr-watch",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/** A webhook (`hooks.ts`): an address that turns each post to it into a message to a session's Pi, or to the main bot. */
export type Hook = {
    program?: { schedule: string; version: string; keys: { key: string; at: number }[] };
    /** In its address, with the secret. */
    id: string;
    secret: string;
    name: string;
    /** What Pi should do with each post: the message's first part. */
    instructions: string;
    /** The session (or the main bot) it messages. */
    target: number;
    /**
     * For GitHub: a post gets in only with GitHub's signature made with the secret, which is not in the address, so
     * whoever sees the address (a repository's admins do) cannot post as the hook. Absent: the secret is in the address.
     */
    signed?: boolean;
    /**
     * For GitHub: posts about what people outside the repository wrote (not its owner, nor members or collaborators who
     * can write to it) reach Pi too. Absent: they are dropped. Only a person sets it, in the hooks sheet.
     */
    anyone?: boolean;
    /** Who made it: posts go as their work, with their checks and spend limit. */
    by: string;
    createdAt: number;
    /** Posts that became messages, and when the last did. */
    count: number;
    lastAt?: number;
    /** Optional owner-written Host gate script name (`~/.noid/gates/<name>`), generic unsigned hooks only. */
    gate?: string;
    /** Persisted JSON state passed to the gate script on its next run. */
    gateState?: GateState;
    /** Unresolved wake whose proposed state awaits turn completion. */
    gatePending?: GatePending;
    /** Last persisted gate decision, reused across restarts before admission. */
    gateDecision?: GateDecision;
    /** Owner-only recent gate outcomes (newest 20). */
    gateLog?: GateLogEntry[];
    /** Bounded receipts of handled delivery keys (newest 200). */
    gateReceipts?: HookGateReceipt[];
    /** Active in-flight gate claim; expires after 60s on crash. */
    gateClaim?: HookGateClaim;
    /** A note was committed for the current gate failure streak. */
    gateNoticeOpen?: true;
};

/** Every webhook, by id. */
export const HooksDoc = defineDoc<{ items: Record<string, Hook> }>({
    kind: "pocket.hooks",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** What a repository watch looks for (`repo-watches.ts`). */
export type RepoEvent = "issues" | "pulls" | "ci" | "releases" | "mentions";

/**
 * A watch of a GitHub repository `gh`'s account can push to: what happens there (new issues and PRs, CI failing on a
 * branch, releases, @pi mentions) goes, with its person's standing instructions, to the main bot or a session.
 */
export type RepoWatch = {
    /** Short and stable: what bots and people use to remove it. */
    id: string;
    /** `owner/name`, or `host/owner/name` off github.com, as GitHub spells it. */
    repo: string;
    events: RepoEvent[];
    /** What to do when something comes: the message's first part. */
    instructions: string;
    /** Issues and PRs with this label only. */
    label?: string;
    /** Issues and PRs assigned to `gh`'s account only. */
    assigned?: boolean;
    /** The branch whose failing CI counts; the repository's default branch. */
    branch: string;
    /**
     * Issues and PRs from anyone, not only from the repository's owner, and members and collaborators who can write to
     * it (and bots' PRs).
     * Only a person turns it on, in the hooks sheet; bots cannot.
     */
    anyone?: boolean;
    /** The conversation it messages: the main bot, or a session. */
    target: number;
    /** Whose work it is: messages go for them, with their checks and spend limit. */
    by: string;
    /** A bot set it up, for `by`. */
    byPi: boolean;
    createdAt: number;
    /** What happened before this (ISO, as GitHub writes times) was there before the watch. */
    since: string;
    taskId: TaskId;
    /** When it looks next. */
    next: number;
    /** What was told already, by kind and id (`i12`, `p7`, `r123`, `v9`, `c456`, `l789`). */
    seen: string[];
    /** Messages sent, and when the last one went. */
    count: number;
    lastNewsAt?: number;
    /** When it last looked, and how many looks in a row failed, with why the last did. */
    lastAt?: number;
    errors: number;
    note?: string;
    /** The tool call that set it up, so a replayed call finds it. */
    key?: string;
};

/** Every repository watch, by id. */
export const RepoWatchesDoc = defineDoc<{ items: Record<string, RepoWatch> }>({
    kind: "pocket.repo-watches",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** Server settings and their never-reused generation, including after removal of the last server. */
export const McpServersDoc = defineDoc<{ generation: number; servers: McpServer[] }>({
    kind: "x.noid.mcp-servers",
    version: 1,
    scope: "session",
    ...rebased,
    initial: () => ({ generation: 0, servers: [] }),
});

/** Bounded, sanitized tool metadata tied to the immutable generation that discovered it. */
export const McpCatalogDoc = defineDoc<{
    entries: (McpCatalog & { generation: number })[];
}>({
    kind: "x.noid.mcp-catalog",
    version: 1,
    scope: "session",
    checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 8,
    initial: () => ({ entries: [] }),
});

/** A scoped Antigravity run lives on Host, but belongs to this originating room or hand-off. */
export type AntigravityScope =
    | {
          kind: "delegated";
          receipt: string;
          source: ConversationId;
          requesterChat?: ConversationId;
          requesterBot?: string;
      }
    | {
          kind: "group";
          groupId: string;
          request: string;
          audience: string;
          source: ConversationId;
          messageId?: string;
          members?: string[];
      };

export type AntigravityRunBinding = {
    scope?: AntigravityScope;
    folder: string;
    binary: string;
    mode: string;
    sandbox: boolean;
    model: string;
    effort: string;
    agent: string;
    autoCompact: string;
    timeLimitMinutes: number;
    idleTimeoutMinutes?: number;
};

/** A command Pi started in the background (`background.ts`), and how it ended. */
export type BackgroundTask = {
    cleanDelegationWake?: true;
    explicitNotify?: true;
    /** Short and stable: identifies this attempt, including its processes and output. */
    id: string;
    /** A legacy row is a standalone job, never grouped by command or process. */
    jobId?: string;
    attempt?: number;
    resumedFrom?: string;
    superseded?: true;
    processObservedAt?: number;
    processAlive?: boolean;
    lastOutputAt?: number;
    outputBytes?: number;
    /** On a running attempt, the watch committed its quiet stop and must finish it after restart. */
    timedOut?: true;
    launchFailed?: true;
    /** The launcher ended this attempt before it called the process adapter. No process can belong to it. */
    neverSpawned?: true;
    command: string;
    cwd: string;
    /** Its launcher (or a member found during adoption); 0 while it is starting. */
    pid: number;
    /** POSIX process identity: kernel start time plus PID. */
    startTicks?: number;
    /** Windows process identity: a unique kernel Job Object name suffix, reserved before launch. */
    windowsJob?: string;
    /** A stop against a verified Windows job was requested; only an empty-job probe settles it. */
    windowsStopRequested?: "pi" | "person" | "nadi";
    startedAt: number;
    /** `starting` from when it is reserved until its process is known; `running` while any process of its group runs. */
    status: "starting" | "running" | "exited" | "stopped" | "lost";
    /** Its exit code, once it exited by itself. */
    code?: number;
    /** `split`'s exit code, when writing its log failed (a full disk): its output may stop short. */
    logFailed?: number;
    /** Why Nadi stopped it, when it did of itself (its output came too fast to keep, or nothing for too long). */
    why?: string;
    /** "person": a person stopped it, and Pi is told, as Pi may wait for it. */
    by?: "person";
    /** How long it may print nothing before Nadi stops it; 0 or absent: no limit. */
    quietMs?: number;
    /** Processes it started that left its group and still ran when it ended (a daemon): a stop ends them. */
    left?: number[];
    /** The machine's boot it started in: a task of another boot has no process left. */
    boot?: string;
    endedAt?: number;
    /** When Pi was told that it ended, if it was: a task told once is not told again. */
    toldAt?: number;
    /** Pi is still to be told that it ended. */
    untold?: true;
    /** The request id of the message that tells it, saved before that message is sent, until it is told. */
    batch?: string;
    /** Whether Pi gets a message when it ends: false for one Pi stopped itself, which needs no message. */
    notify: boolean;
    /** Whom Pi worked for when it started the command: its message goes out as their work. */
    requestedBy?: string;
    /** True only when the turn that started this task passed `isDirectOwnerModelTurn`. */
    ownerDirect?: true;
    /** The tracked hand-off (`DelegationsDoc` id) whose turn started it: only that work may see it later. */
    delegation?: string;
    antigravity?: AntigravityRunBinding;
    /** Originating Group room wake target for Group-scoped Antigravity/background runs. */
    groupWake?: GroupOrigin & { botId: string; request?: string };
    /** The durable task that watches it. */
    taskId: TaskId;
    /** Set by the same call already, when a tool call is replayed: its `taskId:callId`. */
    key?: string;
    /** The size of its log's segments, in bytes: a segment's place in the output follows from its number. */
    segment?: number;
    /** How much of its output Pi has read, in bytes from its very start (counting what a sweep removed). */
    read: number;
};

export type BackgroundJobSummary = {
    jobId: string;
    attemptId: string;
    attempt: number;
    resumedFrom?: string;
    startedAt: number;
    endedAt?: number;
    status: BackgroundTask["status"];
    outcome?: "exited" | "timeout" | "failure" | "stopped" | "lost";
    processObservedAt?: number;
    processAlive?: boolean;
    lastOutputAt?: number;
    outputBytes?: number;
    code?: number;
};

export type BackgroundState = {
    items: Record<string, BackgroundTask>;
    /** Monotonic attempt IDs cannot alias a pruned attempt's processes or its watch. */
    nextAttemptId?: number;
    /** Idempotent autonomous Antigravity debits keyed by the original owner submission, not retained runs. */
    antigravityBudget?: Record<string, string[]>;
    /** Adverse attempts have their own retention, independent of later successful launcher exits. */
    adverse?: BackgroundJobSummary[];
};

/** Commands Pi runs in the background. A fork starts without them: their processes belong to the session they were started in. */
export const BackgroundDoc = defineDoc<BackgroundState>({
    kind: "pocket.background",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {}, nextAttemptId: 1 }),
});

/** One compact receipt per keyed start. Trimming task rows or logs never permits a second launch. */
export const BackgroundCallDoc = defineDocFamily<{ attemptId: string; requestedBy?: string }, null>(
    {
        kind: "pocket.background-call",
        version: 1,
        ...rebased,
        family: true,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        initial: () => ({ attemptId: "" }),
    },
);

export type BotWorkspaceFolder = {
    id: string;
    name: string;
    createdAt: number;
};

export type BotWorkspaceState = {
    /** User-pinned child session IDs in display order; the bot's anchor ("Infinite session") is implicit first. */
    pinnedSessionIds: number[];
    /** Optional 1-level folders for organizing this bot's child sessions. */
    folders: BotWorkspaceFolder[];
    /** Map of child session ID (stringified) to folder ID. */
    sessionFolder: Record<string, string>;
    updatedAt: number;
};

/** Per-bot home organization (pinned sessions and optional folders), stored on the bot's anchor conversation. */
export const BotWorkspaceDoc = defineDoc<BotWorkspaceState>({
    kind: "nadi.bot-workspace",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ pinnedSessionIds: [], folders: [], sessionFolder: {}, updatedAt: 0 }),
});

export type SamskaraSnapshotDelta = {
    anchorEntryId: number;
    text: string;
    cards: Record<string, string>;
};

export type SamskaraPersistedSnapshot = {
    key: string;
    botId: string;
    profile?: string;
    placement: "host" | "computer";
    budget: number;
    headId: number;
    baseAnchorEntryId: number;
    baseText: string;
    baseCards: Record<string, string>;
    deltas: SamskaraSnapshotDelta[];
};

export type SamskaraSnapshotState = {
    snapshot?: SamskaraPersistedSnapshot;
};

/**
 * Per-conversation frozen Samskara memory block and anchored deltas for private owner turns.
 * `fork: "initial"` ensures forks start empty and re-verify eligibility before reusing any line.
 */
export const SamskaraSnapshotDoc = defineDoc<SamskaraSnapshotState>({
    kind: "x.nadi.samskara-snapshot",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

export type TurnGrantState = {
    /** Matches `LiveDoc.run.inputs[0]` (constant across tool rounds of one turn; clears when turn ends). */
    turnKey?: string;
    tools: string[];
    mcp: string[];
    skills: string[];
    addedAgentTools: string[];
    addedAgentExtensions: string[];
};

/**
 * Ephemeral per-turn capability grants ("This turn only" on `request_capability`).
 * Scoped to one conversation and bound to `LiveDoc.run.inputs[0]`; `fork: "initial"` prevents leaking to forks.
 */
export const TurnGrantsDoc = defineDoc<TurnGrantState>({
    kind: "nadi.turn-grants",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({
        tools: [],
        mcp: [],
        skills: [],
        addedAgentTools: [],
        addedAgentExtensions: [],
    }),
});

/**
 * A work-scoped capability grant ("For this task" on `request_capability`, `nadi/tools/origin-escalation.ts`): bound to
 * one tracked hand-off (its receipt) or one worker chat, the bot it was granted for, and what was approved. It counts
 * only while that work runs in this chat (checked at each call, so it survives the work's own wakes and restarts) and
 * is cleared once it does not; `fork: "initial"` keeps it out of forks.
 */
export type WorkGrantState = TurnGrantState & {
    /** A hand-off, or the one message a worker runs (its native submission): it ends with that. */
    work?:
        | { kind: "delegation"; receipt: string }
        | { kind: "worker"; chat: number; submission: string };
    /** The bot the work runs as, if any: never the chat that showed the card. */
    beneficiary?: string;
    /** Each granted MCP entry as approved (`server:tool` → generation, digest, access): a changed one is not granted. */
    mcpPins?: Record<string, string>;
};

export const WorkGrantsDoc = defineDoc<WorkGrantState>({
    kind: "nadi.work-grants",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({
        tools: [],
        mcp: [],
        skills: [],
        addedAgentTools: [],
        addedAgentExtensions: [],
    }),
});

/** Bounded per-(bot, capability) counter of "This turn only" grants for 3rd-use Pin promotion. */
export const CapTempCountsDoc = defineDoc<{ counts: Record<string, number> }>({
    kind: "nadi.cap-temp-counts",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ counts: {} }),
});
