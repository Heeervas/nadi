/**
 * Where a bot's question (`ask`) or capability request (`request_capability`) goes, and for whom. Four facts, kept apart:
 *
 * - execution: the chat whose call waits (`ApprovalRequest.conversationId`). It keeps its own authority.
 * - provenance: the work that call does, read from the chat's live run: one tracked hand-off (its brief, or a result
 *   coming back to the bot it was handed to), the owner's own chat, or the one message a worker runs now (its native
 *   submission, and the hand-off or Group turn its reporter recorded for it, `SubagentsDoc.work`; for a linked
 *   `team` session, its lead's operation for that message, `TeamWorkDoc`).
 * - display: the chat that also shows the card (`bubbleTo`): the owner's chat at the root of the hand-off chain, the
 *   Group room that asked, or the worker's root chat.
 * - beneficiary: the bot a permanent grant saves to: the execution chat's own bot, never the display chat's. A worker
 *   has none: it may get its work's grant only.
 *
 * Routing is display only: nothing here feeds `turnFacts` or `decideCapability`, so a card shown in the owner's chat
 * leaves a Group's or a hand-off's authority as it was. The card's id and its memo bind the payload together with this
 * route (`routeKey`), and the route is resolved again after the wait: an answer given to another route (a stopped
 * hand-off, a Group whose audience changed, another destination, another message) is not used. A route whose work is
 * no longer open is none at all.
 */
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    type ConversationId,
    LiveDoc,
    type SubmissionId,
    type SubmissionRecord,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import { isDeepStrictEqual } from "node:util";
import type { NadiApp } from "../../app.ts";
import type { ApprovalAnswer, ApprovalRequest } from "../../extension-runtime/host.ts";
import {
    BotPoliciesDoc,
    SubagentsDoc,
    TeamWorkDoc,
    type HelperOrigin,
} from "../../storage/docs.ts";
import {
    DelegationsDoc,
    MAX_AUTHORITY_HOPS,
    type Receipt,
} from "../bots/coordination/delegation-provenance.ts";
import { delegatedInput, incomingDelegationReceipt } from "../bots/coordination/delegations.ts";
import { ownerOf } from "../bots/owner.ts";
import { isTeamOperationActive } from "../bots/coordination/team-ops.ts";
import { spawnRunEligible } from "../bots/coordination/worker-admission.ts";
import { workerIn } from "../bots/coordination/worker-context.ts";
import { denyInTime } from "./approvals.ts";

/** The work a grant or an answer belongs to: one tracked hand-off, or the one message a worker runs. */
export type WorkKey =
    { kind: "delegation"; receipt: string } | { kind: "worker"; chat: number; submission: string };

export type EscalationRoute = {
    execution: ConversationId;
    provenance: "owner" | "group" | "delegated" | "worker";
    work?: WorkKey;
    display?: ConversationId;
    beneficiary?: string;
    /** Who handed the work over, for the card. */
    sender?: string;
    /** A Group hand-off's audience then (`GroupOrigin.members` and `audience`); it still holds, or there is no route. */
    audience?: string;
    externalRelay?: true;
};

/** Why an answer is not used: its route changed while it waited, or before a replay. */
export const ROUTE_CHANGED = "route changed";

type Items = Readonly<Record<string, Receipt>>;
type GroupOrigin = NonNullable<Receipt["group"]>;

const open = (item: Receipt | undefined) =>
    item !== undefined &&
    item.outcome === undefined &&
    item.stoppedBy === undefined &&
    item.stopping !== true;

/** The owner's chat at the root of a hand-off chain (or the Group room it came from), for display only. */
function ownerDisplay(items: Items, receipt: string, ownerId: string) {
    let id: string | undefined = receipt;

    for (let hop = 0; hop <= MAX_AUTHORITY_HOPS && id !== undefined; hop++) {
        const item: Receipt | undefined = items[id];

        if (item === undefined || item.owner !== ownerId || item.externalRelay === true) {
            return undefined;
        }

        if (item.group !== undefined) {
            return item.group.originRoom as ConversationId;
        }

        if (item.parent === undefined) {
            return item.source;
        }

        id = item.parent;
    }

    return undefined;
}

/** The Group's audience still holds, as its origin room's bot sees it (for nested work too, as `delegations.ts`). */
function audienceHolds(app: NadiApp, tx: Tx, group: GroupOrigin) {
    const bot = app.sessionMeta(group.originRoom as ConversationId)?.groupRoom?.botId;

    return app.groups.audienceHolds(tx, group, bot);
}

const audienceKey = (group: GroupOrigin) => JSON.stringify([group.members, group.audience ?? null]);

/** An open hand-off, its Group's audience still holding; undefined otherwise. */
async function handOff(app: NadiApp, tx: Tx, items: Items, id: string, ownerId: string) {
    const item = items[id];

    if (
        !open(item) ||
        (item!.group !== undefined && !(await audienceHolds(app, tx, item!.group)))
    ) {
        return undefined;
    }

    return {
        provenance: item!.group === undefined ? ("delegated" as const) : ("group" as const),
        work: { kind: "delegation" as const, receipt: id },
        display: ownerDisplay(items, id, ownerId) ?? item!.source,
        ...(item!.sender?.name === undefined ? {} : { sender: item!.sender.name }),
        ...(item!.group === undefined ? {} : { audience: audienceKey(item!.group) }),
        ...(item!.externalRelay === true ? { externalRelay: true as const } : {}),
    };
}

/** The live run's inputs, every one placed in this chat; undefined between turns. */
async function liveInputs(tx: Tx, id: ConversationId) {
    const { run } = await tx.doc(LiveDoc, id);
    const subs: SubmissionRecord[] = [];

    for (const input of run?.inputs ?? []) {
        const sub = await tx.submission(input);

        if (sub?.type !== "input" || sub.status !== "placed" || sub.conversationId !== id) {
            return undefined;
        }

        subs.push(sub);
    }

    return run === undefined || subs.length === 0 ? undefined : { run, subs };
}

/**
 * The tracked hand-off this chat's live run works on: its brief (`incomingDelegationReceipt`), or the results coming
 * back from work it handed on, which `delegatedInput` resolves to the receipt that brought that work here.
 */
export async function liveReceipt(app: NadiApp, tx: Tx, id: ConversationId) {
    const live = await liveInputs(tx, id);
    const owner = ownerOf(app);

    if (live === undefined || owner === undefined) {
        return undefined;
    }

    const brief = await incomingDelegationReceipt(tx, id, live.run.taskId);

    if (brief !== undefined) {
        return brief.id;
    }

    const found = new Set<string | undefined>();

    for (const sub of live.subs) {
        found.add((await delegatedInput(app, tx, id, sub, live.run.first, owner))?.receipt);
    }

    return found.size === 1 ? [...found][0] : undefined;
}

async function chatRoute(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    ownerId: string,
): Promise<EscalationRoute | undefined> {
    const receipt = await liveReceipt(app, tx, id);
    const beneficiary = app.bots.toolOrigin(id)?.bot?.id;
    const base = { execution: id, ...(beneficiary === undefined ? {} : { beneficiary }) };

    if (receipt === undefined) {
        const group = app.sessionMeta(id)?.groupRoom !== undefined;

        return { ...base, provenance: group ? ("group" as const) : ("owner" as const) };
    }

    const via = await handOff(app, tx, (await tx.doc(DelegationsDoc)).items, receipt, ownerId);

    return via === undefined ? undefined : { ...base, ...via };
}

/**
 * A linked session (a `team` session worker) works for its lead, never as its bot: only removing privileges may rest
 * on that link alone. What it may get comes from its lead's operation for the message it runs (`leadOperation`).
 */
export function isLinkedWorker(app: NadiApp, id: ConversationId): boolean {
    return app.parentOf(id) === undefined && app.sessionMeta(id)?.linkedFrom !== undefined;
}

const leadOf = (app: NadiApp, id: ConversationId) =>
    app.sessionMeta(id)!.linkedFrom!.id as unknown as ConversationId;

/** The lead's live operation that sent this message: by its submission, or by request id while it is admitted. */
async function leadOperation(app: NadiApp, tx: Tx, id: ConversationId, sub: SubmissionRecord) {
    const { operations } = await tx.doc(TeamWorkDoc, leadOf(app, id));

    return Object.values(operations).find(
        (op) =>
            op.engine === "session" &&
            op.worker === id &&
            isTeamOperationActive(op) &&
            (op.submission === undefined
                ? op.requestId === sub.requestId
                : op.submission === sub.id),
    );
}

/**
 * Whose work the message a worker runs does: its reporter's record (`SubagentsDoc.work`), or a linked worker's lead
 * operation. Undefined when none sent it, as a sibling's message.
 */
async function reporterOf(app: NadiApp, tx: Tx, id: ConversationId, sub: SubmissionRecord) {
    const parent = app.parentOf(id);

    if (parent === undefined) {
        return leadOperation(app, tx, id, sub);
    }

    const { work } = await tx.doc(SubagentsDoc, parent);

    return Object.values(work ?? {}).find(
        (each) => each.child === id && String(each.submission) === String(sub.id),
    );
}

/** The worker's message still belongs to its work: the hand-off is open, the Group turn's audience holds. */
async function originHolds(
    app: NadiApp,
    tx: Tx,
    origin: HelperOrigin | undefined,
    ownerId: string,
) {
    if (origin?.group !== undefined) {
        return audienceHolds(app, tx, origin.group);
    }

    if (origin?.delegation === undefined) {
        return undefined;
    }

    const via = await handOff(
        app,
        tx,
        (await tx.doc(DelegationsDoc)).items,
        origin.delegation,
        ownerId,
    );

    return via ?? false;
}

/**
 * The work a worker's message does, while it holds: its origin and open hand-off, if any. A linked worker's message
 * must be its lead's operation; a message none sent (a sibling's, the owner's own there) does no work.
 */
async function workerWork(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    sub: SubmissionRecord,
    ownerId: string,
) {
    const reporter = await reporterOf(app, tx, id, sub);

    if (reporter === undefined && isLinkedWorker(app, id)) {
        return undefined;
    }

    const held = await originHolds(app, tx, reporter?.origin, ownerId);

    return held === false
        ? undefined
        : { origin: reporter?.origin, via: held === true ? undefined : held };
}

/**
 * A worker's card shows where the work of the message it runs now goes: the hand-off or Group turn its reporter
 * recorded, or its root chat. A worker spawned by outside input carries that warning.
 */
async function workerRoute(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    ownerId: string,
): Promise<EscalationRoute | undefined> {
    const live = await liveInputs(tx, id);

    if (live === undefined) {
        return undefined;
    }

    // The message the run started with, whoever recorded it: the key stays the same once its lead fills its operation.
    const work = {
        kind: "worker" as const,
        chat: Number(id),
        submission: String(live.run.inputs[0]),
    };
    const holds = await workerWork(app, tx, id, live.subs[0]!, ownerId);

    if (holds === undefined) {
        return undefined;
    }

    const { origin, via } = holds;
    const binding = workerIn(await tx.doc(BotPoliciesDoc), app, id);
    const external =
        via?.externalRelay === true ||
        (binding !== undefined &&
            !(await spawnRunEligible(tx, binding.child.spawnInputs, ownerId)));
    const audience = origin?.group === undefined ? via?.audience : audienceKey(origin.group);

    return {
        execution: id,
        provenance: "worker",
        work,
        display: via?.display ?? app.rootOf(isLinkedWorker(app, id) ? leadOf(app, id) : id),
        ...(audience === undefined ? {} : { audience }),
        ...(external ? { externalRelay: true as const } : {}),
    };
}

async function routeIn(app: NadiApp, tx: Tx, id: ConversationId, ownerId: string) {
    return app.parentOf(id) === undefined && !isLinkedWorker(app, id)
        ? chatRoute(app, tx, id, ownerId)
        : workerRoute(app, tx, id, ownerId);
}

/** The route of a call in `id` now; undefined without an unscoped owner, or once its work stopped or ended. */
export async function resolveEscalation(
    app: NadiApp,
    id: ConversationId,
): Promise<EscalationRoute | undefined> {
    const owner = ownerOf(app);

    if (owner === undefined || owner.sessions !== undefined || app.isDeleted(id)) {
        return undefined;
    }

    return app.harness.commit((tx) => routeIn(app, tx, id, owner.id), BACKGROUND_CONTEXT);
}

/** What a card and its answer are bound to besides their payload. */
export function routeKey(route: EscalationRoute | undefined) {
    return route === undefined
        ? null
        : {
              display: route.display === undefined ? null : Number(route.display),
              beneficiary: route.beneficiary ?? null,
              provenance: route.provenance,
              work: route.work ?? null,
              audience: route.audience ?? null,
          };
}

/** `work` is what this chat's live run works on now, still open: grant admission and every use check this. */
export async function workIsLive(app: NadiApp, tx: Tx, id: ConversationId, work: WorkKey) {
    const owner = ownerOf(app);

    if (owner === undefined || owner.sessions !== undefined || app.isDeleted(id)) {
        return false;
    }

    return isDeepStrictEqual((await routeIn(app, tx, id, owner.id))?.work, work);
}

/**
 * The work is still open, running now or not (between a hand-off's turns, before a restart resumes it): its hand-off
 * neither ended nor was stopped and its Group's audience holds, or the worker's message is still placed.
 */
export async function workOpen(app: NadiApp, tx: Tx, id: ConversationId, work: WorkKey) {
    const owner = ownerOf(app);

    if (owner === undefined || app.isDeleted(id)) {
        return false;
    }

    if (work.kind === "delegation") {
        const { items } = await tx.doc(DelegationsDoc);

        return (
            items[work.receipt]?.route.target === id &&
            (await handOff(app, tx, items, work.receipt, owner.id)) !== undefined
        );
    }

    const sub = await tx.submission(work.submission as unknown as SubmissionId);

    if (Number(id) !== work.chat || sub?.conversationId !== id || sub.status !== "placed") {
        return false;
    }

    // A linked worker's work is its lead's operation: gone or stopped, the work is closed.
    return (await workerWork(app, tx, id, sub, owner.id)) !== undefined;
}

type Asker = {
    approvals: {
        request(request: ApprovalRequest, context: Context): Promise<ApprovalAnswer>;
        answer(id: string, answer: ApprovalAnswer): unknown;
    };
};

type CallApi = {
    conversationId: ConversationId;
    taskId: TaskId;
    callId: string;
    memo<T>(key: string, valueOrContext: T | Context, context?: Context): Promise<T | undefined>;
};

export type Escalation = {
    /** The card's stable id: one pending request per call and binding, the same after a restart. */
    id: string;
    /** Its answer's memo: one durable decision; absent when the caller keeps its own (`ask`). */
    memoKey?: string;
    route: EscalationRoute | undefined;
    card: Omit<
        ApprovalRequest,
        "id" | "conversationId" | "taskId" | "callId" | "createdAt" | "bubbleTo"
    >;
    /** Deny once `waitMs` is over (`approvals.ts`). */
    expires: boolean;
    /** Resolve the route again after the wait; a different one voids the answer. */
    recheck?: () => Promise<EscalationRoute | undefined>;
};

/** Ask the owner once: a stored answer is reused, the card goes to the route's display chat too. */
export async function escalate(
    host: Asker,
    api: CallApi,
    ctx: Context,
    asked: Escalation,
): Promise<ApprovalAnswer> {
    const prior =
        asked.memoKey === undefined
            ? undefined
            : await api.memo<ApprovalAnswer>(asked.memoKey, ctx);
    const answer = prior ?? (await ask(host, api, ctx, asked));

    if (answer.by === "superseded" || asked.recheck === undefined || !answer.allow) {
        return answer;
    }

    const now = await asked.recheck();
    const same = JSON.stringify(routeKey(now)) === JSON.stringify(routeKey(asked.route));

    return same ? answer : { allow: false, by: ROUTE_CHANGED };
}

async function ask(host: Asker, api: CallApi, ctx: Context, asked: Escalation) {
    const display = asked.route?.display;
    const timer = asked.expires ? denyInTime(host.approvals, asked.id) : undefined;
    let answer: ApprovalAnswer;

    try {
        answer = await host.approvals.request(
            {
                ...asked.card,
                id: asked.id,
                conversationId: api.conversationId,
                taskId: api.taskId,
                callId: api.callId,
                createdAt: Date.now(),
                ...(display !== undefined && display !== api.conversationId
                    ? { bubbleTo: display }
                    : {}),
            },
            ctx,
        );
    } finally {
        clearTimeout(timer);
    }

    return answer.by === "superseded" || asked.memoKey === undefined
        ? answer
        : ((await api.memo<ApprovalAnswer>(asked.memoKey, answer, ctx)) ?? answer);
}

/** A capability card bubbled from a hand-off shows in, and is answered from, the Group room that asked. */
export function cardRoom(request: ApprovalRequest): ConversationId {
    return request.tool === "request_capability" && request.bubbleTo !== undefined
        ? request.bubbleTo
        : request.conversationId;
}
