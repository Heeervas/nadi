/**
 * Who a live turn works for, worked out on the server from its stored inputs and receipts, and what that origin may do.
 * Every private-owner check in the app reads these facts; none of them reads a request id itself.
 */
import {
    type ConversationId,
    GenerationTask,
    LiveDoc,
    type LiveState,
    type SubmissionId,
    type SubmissionRecord,
    type TaskId,
    ToolTask,
    type ToolTaskInput,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../app.ts";
import type { User } from "../../runtime/config.ts";
import {
    EXTERNAL_EVENT_REQUEST,
    peerInfluence,
    requestPerson,
    sendingTask,
} from "../../sessions/submissions/requests.ts";
import { TurnsDoc } from "../../storage/docs.ts";
import { delegatedInput, groupWork, MAX_AUTHORITY_HOPS } from "../bots/coordination/delegations.ts";
import { OWNER_WAKE, certifiedWake } from "../bots/coordination/delegation-provenance.ts";
import { ownerOf } from "../bots/owner.ts";

/**
 * `external-or-guest` is also the closed default: bot mail, plain background or subagent wakes, subagents themselves,
 * unproven hand-offs and mixed batches all land there. They keep `automation` when their chat and inputs allow it.
 */
export type TurnOrigin =
    "direct-owner" | "owner-delegated" | "owner-group" | "routine" | "external-or-guest";

type InputKind = "owner" | "wake" | "delegated" | "routine" | "internal" | "external";

export type TurnFacts = {
    origin: TurnOrigin;
    /** Inside the private boundary automation tools use: the owner's chat, and nothing external or a guest's in it. */
    automation: boolean;
    /** Work a Group handed over, private in every other way: never `automation`, but it may use its own subagents. */
    groupWork: boolean;
    /** Every input is the owner's own message, not a schedule sent in their name. */
    written: boolean;
    /** Nobody else can see the chat, and the owner drives it when it takes turns. */
    unshared: boolean;
    call: "model" | "nested" | "generation";
    requestIds: string[];
    /** The tracked hand-offs this turn works on. Antigravity runs are bound to them. */
    receipts: string[];
    /** Verified initiating private chat, for routing only. */
    ownerRoot?: ConversationId;
    /** Owner input reached through a verified brief from the main bot, not mixed with other inputs. */
    mainRoot?: { source: ConversationId; input: SubmissionId };
    /** A hand-off more than `MAX_AUTHORITY_HOPS` bots from the owner: it runs, without private-owner authority. */
    tooDeep: boolean;
};

const SCHEDULED = /^(?:[up]:[^:]+:)?schedule[-:]/;

async function runningTool(tx: Tx, id: ConversationId, taskId: TaskId) {
    const task = await tx.task(taskId);

    return task?.kind === ToolTask.definition.name &&
        task.conversationId === id &&
        task.state.status === "running" &&
        !task.abortRequested
        ? (task.input as ToolTaskInput)
        : undefined;
}

/** How `taskId` runs in this chat's live turn: the model's own call, a script inside its Codemode call, or the request. */
export async function liveCall(
    tx: Tx,
    live: LiveState,
    id: ConversationId,
    taskId: TaskId,
    phase: "tool" | "generation",
): Promise<TurnFacts["call"] | undefined> {
    if (phase === "generation") {
        // The request hook runs in the current generation, not in any of its later tool tasks.
        const task = await tx.task(taskId);

        return live.run?.taskId === taskId &&
            task?.kind === GenerationTask.definition.name &&
            task.conversationId === id &&
            task.state.status === "running" &&
            !task.abortRequested
            ? "generation"
            : undefined;
    }

    const input = await runningTool(tx, id, taskId);

    if (input?.kind === "model") {
        return live.tools?.some((slot) => slot.taskId === taskId) ? "model" : undefined;
    }

    if (input?.kind !== "nested" || (await runningTool(tx, id, input.parent))?.kind !== "model") {
        return undefined;
    }

    const slot = live.tools?.find((each) => each.taskId === input.parent);

    return slot?.name === "codemode" && slot.status === "running" ? "nested" : undefined;
}

function plainInputKind(sub: SubmissionRecord, ownerId: string): InputKind {
    const requestId = sub.requestId ?? "";
    const person = requestPerson(requestId);

    if (
        EXTERNAL_EVENT_REQUEST.test(requestId) ||
        (person !== undefined && person.userId !== ownerId)
    ) {
        return "external";
    }

    if (sendingTask(requestId) !== undefined || SCHEDULED.test(requestId)) {
        return "routine";
    }

    if (sub.type !== "input") {
        return "internal";
    }

    if (person?.wrote === true) {
        return "owner";
    }

    return OWNER_WAKE.test(requestId) ? "wake" : "internal";
}

/** A fork an owner made of a bot chat works only while the fork itself stays private. */
export function ownerForkStillPrivate(app: NadiApp, root: ConversationId, owner: User): boolean {
    return (
        app.sessionMeta(root)?.forkedFrom?.ownerBot === undefined ||
        (owner.sessions === undefined &&
            app.bots.of(root) !== undefined &&
            app.isOwnerPrivateSession(owner, root))
    );
}

function unseenByOthers(app: NadiApp, owner: User, ids: ConversationId[]): boolean {
    return !app.config.users.some(
        (user) => user.id !== owner.id && ids.some((id) => app.canSee(user, id)),
    );
}

/** Only the owner sees this chat or its root (a Group room counts), it has no invite, and it is no eval trial. */
export function isPrivateOwnerChat(app: NadiApp, owner: User, id: ConversationId): boolean {
    const root = app.rootOf(id);

    return (
        owner.sessions === undefined &&
        app.sessionMeta(root) !== undefined &&
        app.canSee(owner, root, { groupRoom: true }) &&
        ownerForkStillPrivate(app, root, owner) &&
        unseenByOthers(app, owner, [id, root]) &&
        [id, root].every(
            (each) =>
                !app.cwdOf(each).startsWith("eval://") &&
                !app.config.hasSessionInvite(String(each), app.now()),
        )
    );
}

/** The least of what every input proves: one unproven input leaves the whole turn unproven. */
function originOf(app: NadiApp, root: ConversationId, kinds: InputKind[]): TurnOrigin {
    if (kinds.includes("external")) {
        return "external-or-guest";
    }

    if (app.sessionMeta(root)?.groupRoom !== undefined) {
        return "owner-group";
    }

    if (kinds.includes("internal")) {
        return "external-or-guest";
    }

    if (kinds.includes("routine")) {
        return "routine";
    }

    return kinds.includes("delegated") ? "owner-delegated" : "direct-owner";
}

function delegationRoots(
    work: Awaited<ReturnType<typeof delegatedInput>>,
    kinds: InputKind[],
    receipts: string[],
) {
    const nonOwner = kinds.filter((kind) => kind !== "owner" && kind !== "wake");

    if (
        receipts.length !== 1 ||
        !nonOwner.length ||
        nonOwner.some((kind) => kind !== "delegated")
    ) {
        return {};
    }

    return {
        ownerRoot: work?.ownerRoot?.source,
        mainRoot: kinds.length === nonOwner.length ? work?.mainRoot : undefined,
    };
}

async function batchInputs(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    run: NonNullable<LiveState["run"]>,
    owner: User,
) {
    const kinds: InputKind[] = [];
    const certified: number[] = [];
    const requestIds: string[] = [];
    const receipts: (string | undefined)[] = [];
    let hops = 0;
    let workRoots: Awaited<ReturnType<typeof delegatedInput>>;

    for (const inputId of run.inputs) {
        const sub = await tx.submission(inputId);

        if (sub?.status !== "placed" || sub.conversationId !== id) {
            return undefined;
        }

        let kind = plainInputKind(sub, owner.id);

        if (["internal", "external"].includes(kind)) {
            const work = await delegatedInput(app, tx, id, sub, run.first, owner);

            receipts.push(work?.receipt);

            if (work !== undefined) {
                workRoots = work;
            } else if (await certifiedWake(tx, id, sub.requestId, owner.id)) {
                certified.push(kinds.length);
            }

            // A relayed hand-off only brings its receipt, so its ceiling holds. It never proves the owner.
            if (kind === "internal") {
                kind = work?.verified === true ? "delegated" : kind;
                hops = Math.max(hops, work?.hops ?? 0);
            }
        }

        kinds.push(kind);
        requestIds.push(sub.requestId ?? "");
    }

    return {
        kinds,
        certified,
        requestIds,
        receipts: [...new Set(receipts.filter((x) => x !== undefined))],
        tooDeep: hops > MAX_AUTHORITY_HOPS,
        workRoots,
    };
}

/** The facts of the live turn `taskId` runs in, or undefined when it is in none. */
export async function turnFacts(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    taskId: TaskId,
    phase: "tool" | "generation" = "tool",
): Promise<TurnFacts | undefined> {
    const owner = ownerOf(app);
    const root = app.rootOf(id);

    if (owner === undefined || owner.sessions !== undefined || !app.sessionMeta(root)) {
        return undefined;
    }

    const live = await tx.doc(LiveDoc, id);
    const call = live.run?.inputs.length ? await liveCall(tx, live, id, taskId, phase) : undefined;

    if (call === undefined) {
        return undefined;
    }

    const batch = await batchInputs(app, tx, id, live.run!, owner);

    if (!batch) {
        return undefined;
    }

    const { kinds, requestIds, receipts, tooDeep, certified } = batch;
    let { workRoots } = batch;
    const peer = await peerInfluence(tx, id, live.run!.inputs[0]);

    if (peer !== undefined) {
        kinds.push(peer.external ? "external" : "internal");
        workRoots = undefined;
    }

    // A clean wake that lands in the owner's own or delegated turn, on Host or Computer, keeps that turn's origin.
    if (!peer && certified.length && (kinds.includes("owner") || kinds.includes("delegated"))) {
        for (const i of certified) {
            kinds[i] = "wake";
        }
    }

    if (receipts.length > 1) {
        kinds.push("internal");
    }

    const fromGroup = (await groupWork(app, tx, id)) !== undefined;
    const turns = await tx.doc(TurnsDoc, root);

    // Sharing is read last, so a guest let in during the reads above already counts.
    const unshared =
        (!turns.on || turns.driver === owner.id) && unseenByOthers(app, owner, [id, root]);
    const privateTurn =
        unshared && !tooDeep && !kinds.includes("external") && isPrivateOwnerChat(app, owner, id);
    const automation = privateTurn && !fromGroup;

    return {
        origin: automation ? originOf(app, root, kinds) : "external-or-guest",
        automation,
        groupWork: privateTurn && fromGroup,
        written: kinds.every((kind) => kind === "owner"),
        unshared,
        call,
        requestIds,
        receipts,
        ...delegationRoots(workRoots, kinds, receipts),
        tooDeep,
    };
}

// Keep the cached prefix only for declarations whose handlers independently refuse withheld calls.
const CALL_TIME_ENFORCED = new Set([
    "samsk_add",
    "samsk_update",
    "background",
    "report_feedback",
    "external_history_search",
    "external_history_read",
]);

/** `withheld` already passed the chat policy. Keep only the head declarations, never grant a call. */
export async function retainedHeadTools(
    app: NadiApp,
    id: ConversationId,
    taskId: TaskId,
    withheld: readonly string[],
) {
    const retained = withheld.filter((name) => CALL_TIME_ENFORCED.has(name));

    if (!retained.length || app.rootOf(id) !== id || app.sessionMeta(id)?.program) {
        return [];
    }

    const facts = await app.turnFacts(id, taskId, "generation");

    return facts?.automation === true && facts.written === false && facts.receipts.length === 0
        ? retained
        : [];
}

export type ToolExposure = "direct" | "tool_search" | "codemode" | "unavailable" | "unknown";

/**
 * What a tool asks of the turn besides its grant. `own`: its own code asks more than an origin says, at its effect.
 * `direct`: the owner's own turn; verified hand-offs may use only the operations in `delegated`.
 */
type TurnRule = "own" | { direct: true; delegated: readonly string[] };

const TURN_RULES: Readonly<Record<string, TurnRule>> = {
    antigravity: "own",
    bot_settings: { direct: true, delegated: ["read", "name", "model", "thinkingLevel"] },
    ...Object.fromEntries(
        [
            "write_dotenv",
            "set_env",
            "gate",
            "routine",
            "webhook",
            "background",
            "request_secret",
            "list_secrets",
            "computer_maintenance",
            "report_feedback",
            "external_history_search",
            "external_history_read",
            "eval_list",
            "eval_get",
            "eval_draft",
            "eval_run",
            "eval_report",
            "samsk_context",
            "samsk_search",
            "samsk_get",
            "samsk_health",
            "samsk_add",
            "samsk_update",
        ].map((name) => [name, "own" as const]),
    ),
};

const ORIGIN_LABELS: Readonly<Record<TurnOrigin, string>> = {
    "direct-owner": "the owner's own message",
    "owner-delegated": "work another bot handed over",
    "owner-group": "a Group",
    routine: "a routine",
    "external-or-guest":
        "a bot message, an outside event, a shared chat or an unverified mix of inputs",
};

function turnDenial(rule: TurnRule, turn: TurnFacts | undefined, tool: string, op?: string) {
    if (rule === "own" || turn?.origin === "direct-owner") {
        return undefined;
    }

    if (turn?.origin === "owner-delegated" && op !== undefined && rule.delegated.includes(op)) {
        return undefined;
    }

    const from =
        turn === undefined
            ? "no live turn"
            : turn.tooDeep
              ? `a hand-off more than ${MAX_AUTHORITY_HOPS} bots from the owner`
              : ORIGIN_LABELS[turn.origin];

    return `${tool}${op === undefined ? "" : ` ${op}`} needs the owner's own message in this private chat; this turn comes from ${from}.`;
}

type CapabilityContext = {
    granted?: (tool: string) => boolean;
    /** A specific restriction known from the conversation, independent of the grant. */
    blocked?: (tool: string) => string | undefined;
    /** False outside what Om's Host placement supports. */
    placed?: (tool: string) => boolean;
    exposure?: (tool: string) => ToolExposure;
    /** This chat's placement adds a turn check of its own to the tool. */
    turnGuarded?: (tool: string) => boolean;
    turn?: { facts: TurnFacts | undefined };
};

function permissionDenial(context: CapabilityContext, tool: string) {
    const blocked = context.blocked?.(tool);

    if (blocked !== undefined) {
        return blocked;
    }

    if (context.placed?.(tool) === false) {
        return `${tool} is unavailable in Om's current environment. Try a bot that has this tool enabled in its workspace.`;
    }

    if (context.granted?.(tool) === false) {
        return `${tool} is off in this bot's tool list.`;
    }

    return undefined;
}

function antigravityDenial(turn: TurnFacts | undefined): string | undefined {
    if (turn?.call !== "model") {
        return "Antigravity must be called directly by the model, not from Codemode.";
    }

    if (!["direct-owner", "owner-delegated", "owner-group"].includes(turn.origin)) {
        return "Only a direct private owner turn on Host can use Antigravity, unless this is verified delegated work or an owner Group.";
    }

    return undefined;
}

/**
 * The one answer to "may this chat use this tool": execution, exposure and the owner's diagnostics all ask here.
 * Without `turn` nothing about the live turn is claimed: a tool that depends on it is `unknown`, `turnChecked` false.
 */
export function decideCapability(context: CapabilityContext, tool: string, op?: string) {
    const rule = Object.hasOwn(TURN_RULES, tool) ? TURN_RULES[tool] : undefined;
    // The bot's own settings are always readable, so only their changes wait on the turn.
    const turnGuarded =
        (rule !== undefined && tool !== "bot_settings") || context.turnGuarded?.(tool) === true;
    const turnChecked =
        context.turn !== undefined &&
        (tool === "antigravity" || (rule !== undefined && rule !== "own"));
    const reason =
        permissionDenial(context, tool) ??
        (turnChecked
            ? tool === "antigravity"
                ? antigravityDenial(context.turn!.facts)
                : turnDenial(rule!, context.turn!.facts, tool, op)
            : undefined);
    const reasons = reason === undefined ? [] : [reason];

    const availability: "available" | "denied" | "unknown" =
        reasons.length > 0 ? "denied" : turnGuarded && !turnChecked ? "unknown" : "available";

    return {
        availability,
        exposure: context.exposure?.(tool) ?? ("unknown" as const),
        reasons,
        turnGuarded,
        turnChecked,
    };
}
