import {
    defineDoc,
    LiveDoc,
    type ConversationId,
    type EntryId,
    type EntryRecord,
    type SubmissionId,
    type SubmissionRecord,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import type { User } from "../../../runtime/config.ts";
import { COLD_RESUME_ENTRY, NOTE_ENTRY } from "../../../sessions/records/entry-format.ts";
import { requestFor, requestPerson } from "../../../sessions/submissions/requests.ts";
import {
    BackgroundDoc,
    rebased,
    SubagentsDoc,
    TeamWorkDoc,
    type BackgroundTask,
} from "../../../storage/docs.ts";
import type { ProfileModel } from "../profile-model.ts";
import { isDelegationEntry, isResultEntry } from "./delegation-entries.ts";
import type { Call } from "./delegations.ts";
import type { GroupOrigin } from "./groups.ts";
import { isTeamOperationActive } from "./team-ops.ts";

export const RESULT_PREFIX = "requested-result:";
const MAX_PROVENANCE_HOPS = 25;

/** Bots a hand-off may pass through and still act with the owner's private authority. Not the admission limit. */
export const MAX_AUTHORITY_HOPS = 3;
/** A parent's message in a subagent's chat (`subagents.ts`). */
const SUBAGENT_MESSAGE = /(?:^|:)subagent[:-]\d+/;

export const OWNER_WAKE =
    /^p:[^:]+:(?:owner-background-batch-|owner-subagent-reports:|owner-team-report:)/;
export const MAX_DELEGATION_WAKES = 20;
export const REVIEW = "Needs review";

type Outcome = "Completed" | "Failed" | "Not admitted" | typeof REVIEW;
export type Receipt = Call & {
    watch: TaskId;
    deadline: number;
    /** Timestamp when this delegation receipt was reserved. */
    startedAt?: number;
    submission?: SubmissionId;
    /** Request-only context for this submission. Never an inbox input, even on retry or Stop. */
    corrections?: { task: TaskId; message: string }[];
    /** Snapshot from this admission, not current conversation settings or a historical inference. */
    admittedPair?: Required<ProfileModel>;
    /** Native input for the sender's latest nested result, not its original brief. */
    continuation?: SubmissionId;
    childWakes?: SubmissionId[];
    failureReason?: string;
    lastProgressNoteAt?: number;
    childWaitDeadline?: number;
    /** Last observed real progress in this delegation's subtree (excludes synthetic notes and process polls). */
    lastActivityAt?: number;
    /** Compact fingerprint of the subtree's last observed real progress state. */
    activityFingerprint?: string;
    /** When a non-destructive stall alert was posted for the current quiet window; cleared on new activity. */
    stalledAlertAt?: number;
    relayBlocked?: true;
    outcome?: Outcome;
    selectionRefusal?: string;
    answer?: EntryId;
    write?: SubmissionId;
    delivery?: "placed" | "held";
    settledAt?: number;
    /** The brief still waits behind the target's current run. */
    queued?: true;
    /** The owner stopped this task, or the one it was handed on from (the shape a subagent's stop has). */
    stoppedBy?: { by: "person"; at: number };
    /** On the task the owner stopped, until its own runs and its helpers' have ended. */
    stopping?: true;
    /** When the owner opened the target chat or dismissed a `Needs review` notice. */
    reviewSeenAt?: number;
};
/** The chat a hand-off created: who asked, and the Group it works for. Kept when its receipt is pruned. */
export type DelegatedChat = { source: number; group?: GroupOrigin };
export type DelegationData = {
    items: Record<string, Receipt>;
    automatic?: Record<string, number>;
    chats?: Record<string, DelegatedChat>;
};
export const DelegationsDoc = defineDoc<DelegationData>({
    kind: "x.noid.delegations",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

export const keyOf = (call: Call, id: string) =>
    requestFor(call.owner, call.externalRelay ? `hook-relay-${id}` : id);

export function isOwnerDelegationInput(
    sub: SubmissionRecord | undefined,
    source: ConversationId,
    ownerId: string,
) {
    const person = requestPerson(sub?.requestId);

    // By the time a requested result arrives, the placed owner input has normally settled to done.
    return (
        sub?.type === "input" &&
        (sub.status === "placed" || sub.status === "done") &&
        sub.conversationId === source &&
        person?.wrote === true &&
        person.userId === ownerId &&
        !/^u:[^:]+:schedule-\d+-/.test(sub.requestId ?? "")
    );
}

/** A requested result already in `source`'s transcript (placed or done, with its result entry). Read-only. */
export async function isPlacedResult(
    tx: Tx,
    sub: SubmissionRecord | undefined,
    source: ConversationId,
): Promise<boolean> {
    return (
        sub?.type === "input" &&
        (sub.status === "placed" || sub.status === "done") &&
        sub.conversationId === source &&
        sub.requestId?.startsWith(RESULT_PREFIX) === true &&
        sub.entry !== undefined &&
        isResultEntry(await tx.entry(sub.entry))
    );
}

async function priorResultReceiptId(
    tx: Tx,
    items: DelegationData["items"],
    sub: SubmissionRecord | undefined,
    source: ConversationId,
    ownerId: string,
) {
    if (sub === undefined || !(await isPlacedResult(tx, sub, source))) {
        return undefined;
    }

    return Object.entries(items).find(
        ([, each]) => each.source === source && each.owner === ownerId && each.write === sub.id,
    )?.[0];
}

async function ownerDelegationRoot(
    tx: Tx,
    items: DelegationData["items"],
    id: string,
    ownerId: string,
) {
    const visited = new Set<string>();
    let current = id;

    // Automatic delegations also name the owner; only the root input proves who wrote it.
    for (let depth = 0; depth < MAX_PROVENANCE_HOPS; depth++) {
        const item = items[current];

        if (
            !Object.hasOwn(items, current) ||
            item?.owner !== ownerId ||
            item.unverifiedBatch === true ||
            item.externalRelay === true ||
            visited.has(current)
        ) {
            return undefined;
        }

        if (item.parent !== undefined) {
            visited.add(current);
            current = item.parent;
            continue;
        }

        const sub = await tx.submission(item.input);

        if (isOwnerDelegationInput(sub, item.source, ownerId)) {
            return { source: item.source, input: item.input };
        }

        // Sequential waves on the top-level bot carry a requested-result wake whose receipt proves the owner root.
        const prior = await priorResultReceiptId(tx, items, sub, item.source, ownerId);

        if (prior === undefined || visited.has(prior)) {
            return undefined;
        }

        visited.add(current);
        current = prior;
    }

    return undefined;
}

export async function hasOwnerDelegationRoot(
    tx: Tx,
    items: DelegationData["items"],
    id: string,
    ownerId: string,
): Promise<boolean> {
    return (await ownerDelegationRoot(tx, items, id, ownerId)) !== undefined;
}

/** How many bots this hand-off is from the owner's own chat: 1 for the first. */
function delegationHops(items: DelegationData["items"], id: string): number {
    const seen = new Set<string>();

    for (let each: string | undefined = id; each !== undefined && !seen.has(each);) {
        seen.add(each);
        each = items[each]?.parent;
    }

    return Math.max(seen.size, items[id]?.lineage?.length ?? 0);
}

async function wakeReceipt(tx: Tx, items: Receipts, id: ConversationId, sub: SubmissionRecord) {
    for (const [receipt, item] of Object.entries(items)) {
        if (
            item.route.target === id &&
            item.childWakes?.includes(sub.id) &&
            item.outcome === undefined &&
            !stopOf(items, receipt)
        ) {
            const { run } = await tx.doc(LiveDoc, id);
            const current = Object.entries(items)
                .sort(([, a], [, b]) => Number(b.submission ?? 0) - Number(a.submission ?? 0))
                .find(
                    ([key, other]) =>
                        other.submission !== undefined &&
                        receiptInputs(other).some((input) => run?.inputs.includes(input)) &&
                        !other.outcome &&
                        !stopOf(items, key) &&
                        sameThread(item, other),
                );

            if (
                current &&
                current[0] !== receipt &&
                (await hasOwnerDelegationRoot(tx, items, receipt, item.owner))
            ) {
                return { receipt: current[0], item: current[1], result: false };
            }

            return { receipt, item, result: false };
        }
    }
}

const lookupEntry = (tx: Tx, id?: EntryId) => (id === undefined ? undefined : tx.entry(id));

/** The receipt whose brief or result `sub` is, or continues. */
export async function inputReceipt(
    tx: Tx,
    items: DelegationData["items"],
    id: ConversationId,
    sub: SubmissionRecord,
    first: EntryId | undefined,
) {
    const wake = await wakeReceipt(tx, items, id, sub);

    if (wake) {
        return wake;
    }

    const entryId = sub.type === "continue" ? first : sub.entry;
    const entry = await lookupEntry(tx, entryId);
    const result = isResultEntry(entry);

    if (!result && !isDelegationEntry(entry)) {
        return undefined;
    }

    for (const [receipt, item] of Object.entries(items)) {
        const input = result ? item.write : item.submission;

        if (input === undefined || (result ? item.source : item.route.target) !== id) {
            continue;
        }

        if (
            sub.type === "continue"
                ? (await tx.submission(input))?.entry === entryId
                : input === sub.id &&
                  (result
                      ? sub.requestId?.startsWith(RESULT_PREFIX) === true
                      : sub.requestId === keyOf(item, receipt))
        ) {
            return { receipt, item, result };
        }
    }

    return undefined;
}

/**
 * The tracked hand-off a live input belongs to: the brief itself, or a result coming back to the bot that asked.
 * `verified` needs the owner's own message at the root, every chat on the way still private, and at most
 * `MAX_AUTHORITY_HOPS` bots; the receipt walk itself goes further, through earlier results.
 */
export async function delegatedInput(
    app: NadiApp,
    tx: Tx,
    id: ConversationId,
    sub: SubmissionRecord,
    first: EntryId | undefined,
    owner: User,
) {
    const { items } = await tx.doc(DelegationsDoc);
    const found = await inputReceipt(tx, items, id, sub, first);

    if (found === undefined) {
        return undefined;
    }

    const { receipt, item, result } = found;
    const hops = delegationHops(items, receipt) - (result ? 1 : 0);
    const root =
        hops <= MAX_AUTHORITY_HOPS && item.owner === owner.id
            ? await ownerDelegationRoot(tx, items, receipt, owner.id)
            : undefined;
    let verified = root !== undefined;

    for (let each: Receipt | undefined = item; verified && each !== undefined;) {
        verified = app.isOwnerPrivateSession(owner, each.source);
        each = each.parent === undefined ? undefined : items[each.parent];
    }

    return {
        receipt: result ? item.parent : receipt,
        hops,
        verified,
        ...delegationRoots(app, owner, item, result, verified ? root : undefined),
    };
}

function delegationRoots(
    app: NadiApp,
    owner: User,
    item: Receipt,
    result: boolean,
    root?: {
        source: ConversationId;
        input: SubmissionId;
    },
) {
    if (!root || !app.isOwnerPrivateSession(owner, root.source)) {
        return {};
    }

    return {
        ownerRoot: root,
        // Standing authority is for a brief sent by the main bot, not for a result that wakes it.
        mainRoot:
            !result &&
            app.bots.toolOrigin(item.source)?.bot?.main === true &&
            app.bots.toolOrigin(root.source)?.bot?.main === true
                ? root
                : undefined,
    };
}

export async function isOwnerProvenBatchInput(
    tx: Tx,
    items: DelegationData["items"],
    source: ConversationId,
    sub: SubmissionRecord | undefined,
    first: EntryId | undefined,
    ownerId: string,
): Promise<boolean> {
    if (sub === undefined || sub.status !== "placed" || sub.conversationId !== source) {
        return false;
    }

    if (
        isOwnerDelegationInput(sub, source, ownerId) ||
        (OWNER_WAKE.test(sub.requestId ?? "") && requestPerson(sub.requestId)?.userId === ownerId)
    ) {
        return true;
    }

    const found = await inputReceipt(tx, items, source, sub, first);

    return found !== undefined && hasOwnerDelegationRoot(tx, items, found.receipt, ownerId);
}

export const parentOfResult = (entry: EntryRecord | undefined) =>
    entry?.kind === NOTE_ENTRY
        ? (entry.data as { delegationParent?: string } | undefined)?.delegationParent
        : undefined;

export type Receipts = Readonly<Record<string, Receipt>>;
export type TaskInput = { chat: ConversationId; id: SubmissionId };

/** A task and everything handed on from it. */
export function taskTree(items: Receipts, id: string): string[] {
    const tree = items[id] === undefined ? [] : [id];

    for (const each of tree) {
        tree.push(
            ...Object.keys(items).filter(
                (child) => items[child]!.parent === each && !tree.includes(child),
            ),
        );
    }

    return tree;
}

/** Whether the owner stopped this task or one it was handed on from, and whether that stop still goes on. */
export function stopOf(
    items: Receipts,
    id: string | undefined,
): "stopping" | "stopped" | undefined {
    const seen = new Set<string>();
    let stopped: "stopped" | undefined;

    for (let each: string | undefined = id; each !== undefined && !seen.has(each);) {
        const item: Receipt | undefined = items[each];

        if (item?.stopping === true) {
            return "stopping";
        }

        if (item?.stoppedBy !== undefined) {
            stopped = "stopped";
        }

        seen.add(each);
        each = item?.parent;
    }

    return stopped;
}

async function teamTaskInputs(
    tx: Tx,
    chat: ConversationId,
    delegationId: string,
): Promise<{ chat: ConversationId; id: SubmissionId | undefined }[]> {
    const out: { chat: ConversationId; id: SubmissionId | undefined }[] = [];
    const teamOps = (await tx.doc(TeamWorkDoc, chat)).operations;

    for (const op of Object.values(teamOps)) {
        if (op.origin?.delegation !== delegationId) {
            continue;
        }

        if (op.worker !== undefined) {
            const subId =
                op.submission ?? (await tx.submissionByRequest(op.worker, op.requestId))?.id;

            out.push({ chat: op.worker, id: subId });
        }

        const wakeId =
            op.wakeSubmission ??
            (op.reportRequestId
                ? (await tx.submissionByRequest(chat, op.reportRequestId))?.id
                : undefined);

        out.push({ chat, id: wakeId });
    }

    return out;
}

/** Every native input of these tasks: briefs, results handed back to them, and their subagents' messages and reports. */
export async function taskInputs(tx: Tx, items: Receipts, tree: string[]): Promise<TaskInput[]> {
    const inputs: { chat: ConversationId; id: SubmissionId | undefined }[] = [];

    for (const each of tree) {
        const { submission, continuation, route } = items[each]!;
        const chat = route.target;
        const { work = {}, wakes = {} } = await tx.doc(SubagentsDoc, chat);

        inputs.push(
            { chat, id: submission },
            { chat, id: continuation },
            ...(items[each]!.childWakes ?? []).map((id) => ({ chat, id })),
        );

        for (const child of Object.values(items)) {
            if (child.parent === each && child.source === chat) {
                inputs.push({ chat, id: child.write });
            }
        }

        for (const { origin, child, submission: message } of Object.values(work)) {
            if (origin.delegation === each) {
                inputs.push({ chat: child, id: message });
            }
        }

        for (const [request, { origin }] of Object.entries(wakes)) {
            if (origin.delegation === each) {
                inputs.push({ chat, id: (await tx.submissionByRequest(chat, request))?.id });
            }
        }

        inputs.push(...(await teamTaskInputs(tx, chat, each)));
    }

    return [
        ...new Map(
            inputs
                .filter((input): input is TaskInput => input.id !== undefined)
                .map((input) => [input.id, input]),
        ).values(),
    ];
}

/**
 * The live runs that are this task's: started by its input, with no other task's or subagent message's input in them.
 * What the owner added to such a run stops with it.
 */
export async function ownRuns(tx: Tx, items: Receipts, id: string): Promise<TaskId[]> {
    const inputs = await taskInputs(tx, items, taskTree(items, id));
    const own = new Set(inputs.map((input) => input.id));
    const tracked = new Set(
        Object.values(items).flatMap((item) => [...receiptInputs(item), item.write]),
    );
    const runs: TaskId[] = [];

    for (const chat of new Set(inputs.map((input) => input.chat))) {
        const { run } = await tx.doc(LiveDoc, chat);
        let mine = run?.inputs[0] !== undefined && own.has(run.inputs[0]);

        for (const input of run?.inputs ?? []) {
            const request = own.has(input) ? "" : ((await tx.submission(input))?.requestId ?? "");

            mine &&= own.has(input) || !(tracked.has(input) || SUBAGENT_MESSAGE.test(request));
        }

        if (run !== undefined && mine) {
            runs.push(run.taskId);
        }
    }

    return runs;
}

export function sameThread(a: Receipt, b: Receipt) {
    return (
        !a.group &&
        !b.group &&
        !a.externalRelay &&
        !b.externalRelay &&
        !a.unverifiedBatch &&
        !b.unverifiedBatch &&
        a.owner === b.owner &&
        a.source === b.source &&
        a.route.target === b.route.target &&
        !!a.sender &&
        a.sender.id === b.sender?.id
    );
}

/** A human can continue clean private work; the certificate alone never grants a wake authority. */
export async function certifiedWake(
    tx: Tx,
    id: ConversationId,
    request: string | undefined,
    owner: string,
) {
    if (!request) {
        return false;
    }

    const origin = request.startsWith("subagent-reports:")
        ? (await tx.doc(SubagentsDoc, id)).wakes?.[request]?.origin
        : request.startsWith("team-report:")
          ? Object.values((await tx.doc(TeamWorkDoc, id)).operations).find(
                (op) => op.reportRequestId === request || `team-report:${op.id}` === request,
            )?.origin
          : undefined;

    if (origin?.cleanDelegationWake && origin.delegation) {
        const receipt = (await tx.doc(DelegationsDoc)).items[origin.delegation];

        return receipt?.owner === owner && receipt.route.target === id && !receipt.group;
    }

    const prefix = requestFor(owner, "background-batch-");

    if (!request.startsWith(prefix)) {
        return false;
    }

    const { items } = await tx.doc(BackgroundDoc, id);

    return request
        .slice(prefix.length)
        .split("+")
        .every((key) => items[key]?.cleanDelegationWake && items[key]?.requestedBy === owner);
}

const failures: Record<string, string> = {
    aborted: "The turn was aborted.",
    no_model: "The selected model was unavailable.",
    interrupted: "Generation was interrupted.",
    faulted: "The run failed unexpectedly.",
    model_error: "The model run failed.",
    run_failed: "The model run failed.",
};

function failure(reason: string, detail: unknown) {
    // Provider details can contain private text. Return only fixed categories.
    const info = JSON.stringify(detail) ?? "";

    if (/rate.limit|quota|429/i.test(info)) {
        return "Model quota or rate limit reached.";
    }

    if (/context.length|context.window/i.test(info)) {
        return "Model context limit reached.";
    }

    if (/timeout|timed.out/i.test(info)) {
        return "Model request timed out.";
    }

    return Object.hasOwn(failures, reason) ? failures[reason] : "The input went unanswered.";
}

export function receiptInputs(item: Receipt) {
    return [...new Set([item.submission, item.continuation, ...(item.childWakes ?? [])])]
        .filter((id): id is SubmissionId => id !== undefined)
        .sort((a, b) => Number(b) - Number(a));
}

/** Scan newest first but never overlook a failed brief behind a queued wake. */
export async function outcomeOf(
    tx: Tx,
    receipt: Receipt,
): Promise<
    { outcome: Outcome; answer?: EntryId; failureReason?: string } | { pending: SubmissionRecord }
> {
    let latest: Extract<SubmissionRecord, { type: "input"; status: "done" }> | undefined;
    let pending: SubmissionRecord | undefined;
    const own = new Set<EntryId>();

    for (const id of receiptInputs(receipt)) {
        const input = await tx.submission(id);

        if (input?.type !== "input") {
            return { outcome: REVIEW };
        }

        if (input.status === "unanswered") {
            if (input.reason === "merged") {
                continue;
            }

            return { outcome: "Failed", failureReason: failure(input.reason, input.detail) };
        }

        if (input.status !== "done") {
            pending ??= input;
        } else {
            latest ??= input;
            own.add(input.entry);
        }
    }

    if (receipt.failureReason) {
        return { outcome: "Failed" };
    }

    if (pending) {
        return { pending };
    }

    if (!latest || receipt.relayBlocked) {
        return { outcome: REVIEW };
    }

    return settledAnswer(tx, receipt, latest, own);
}

type AnswerInput = { id: SubmissionId; entry: EntryId; answer: EntryId };

async function includeThread(tx: Tx, receipt: Receipt, input: AnswerInput, own: Set<EntryId>) {
    for (const other of Object.values((await tx.doc(DelegationsDoc)).items)) {
        if (other.submission === receipt.submission || !sameThread(other, receipt)) {
            continue;
        }

        const ids = receipt.childWakes?.includes(input.id)
            ? receiptInputs(other)
            : (other.childWakes ?? []);

        for (const id of ids) {
            const sub = await tx.submission(id);

            if (sub?.entry !== undefined && sub.answer === input.answer) {
                own.add(sub.entry);
            }
        }
    }
}

async function settledAnswer(
    tx: Tx,
    receipt: Receipt,
    input: AnswerInput,
    own: Set<EntryId>,
): Promise<{ outcome: Outcome; answer?: EntryId }> {
    const target = receipt.route.target;

    await includeThread(tx, receipt, input, own);
    const { items, next } = await tx.scanEntries(
        { conversationId: target, maxEntryId: input.answer },
        128,
    );
    const [answer, ...prior] = items;
    const boundary = prior.findIndex(
        (entry) => Number(entry.id) < Number(input.entry) && answerText(entry) !== undefined,
    );
    const stopped = await stoppedEntries(tx, target);
    const users = (boundary < 0 ? prior : prior.slice(0, boundary)).filter(
        (entry) =>
            entry.model?.[0]?.role === "user" &&
            entry.kind !== COLD_RESUME_ENTRY &&
            !stopped.has(entry.id) &&
            (entry.data as { stoppedDelegation?: string } | undefined)?.stoppedDelegation ===
                undefined,
    );
    const parent = parentOfResult(
        users.find((entry) => own.has(entry.id) && parentOfResult(entry) !== undefined),
    );
    const exclusive =
        (boundary >= 0 || next === undefined) &&
        users.some((entry) => entry.id === input.entry) &&
        users.every(
            (entry) =>
                own.has(entry.id) || (parent !== undefined && parentOfResult(entry) === parent),
        );

    return exclusive && answer?.id === input.answer && answerText(answer)?.trim()
        ? { outcome: "Completed", answer: input.answer }
        : { outcome: REVIEW };
}

/** What stopped tasks left unanswered in a chat: the next task's answer is not for it. */
async function stoppedEntries(tx: Tx, target: ConversationId) {
    const { items } = await tx.doc(DelegationsDoc);
    const stopped = Object.keys(items).filter(
        (id) =>
            items[id]!.route.target === target &&
            (items[id]!.outcome === "Failed" || stopOf(items, id) !== undefined),
    );
    const entries = new Set<EntryId | undefined>();

    for (const { id } of await taskInputs(tx, items, stopped)) {
        const sub = await tx.submission(id);

        if (sub?.status === "unanswered") {
            entries.add(sub.entry);
        }
    }

    return entries;
}

export function answerText(entry: EntryRecord | undefined) {
    if (entry?.kind !== "pi.assistant") {
        return undefined;
    }

    const message = entry.model?.[0] as
        { stopReason?: string; content?: { type: string; text: string }[] } | undefined;

    return message?.stopReason === "stop"
        ? message.content
              ?.filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("\n")
        : undefined;
}

const ENTRY_SCAN_LIMIT = 8;

type NoteData = {
    name?: unknown;
    text?: unknown;
    syntheticProgress?: unknown;
    stallAlert?: unknown;
};

/** Synthetic watchdog/progress notes must never reset the inactivity timer. */
export function isSyntheticDelegationNote(entry: EntryRecord): boolean {
    if (entry.kind !== NOTE_ENTRY || entry.model !== undefined) {
        return false;
    }

    const data = entry.data as NoteData | undefined;

    if (data?.syntheticProgress === true || data?.stallAlert === true) {
        return true;
    }

    return (
        data?.name === "Requested work" &&
        typeof data.text === "string" &&
        data.text.endsWith(": Still waiting for child work.")
    );
}

function clampAt(value: number | undefined, now: number): number {
    if (value === undefined || !Number.isFinite(value) || value <= 0) {
        return 0;
    }

    return Math.min(now, value);
}

function entryTimestamp(entry: EntryRecord, now: number): number {
    const first = entry.model?.[0] as { timestamp?: unknown } | undefined;

    return typeof first?.timestamp === "number" ? clampAt(first.timestamp, now) : 0;
}

async function latestRealEntry(tx: Tx, chat: ConversationId, now: number, minEntryId?: EntryId) {
    const { items } = await tx.scanEntries({ conversationId: chat }, ENTRY_SCAN_LIMIT);
    const floor = minEntryId === undefined ? undefined : Number(minEntryId);
    const real = items.find(
        (entry) =>
            (floor === undefined || Number(entry.id) >= floor) && !isSyntheticDelegationNote(entry),
    );

    return real === undefined
        ? { id: "", at: 0 }
        : { id: String(real.id), at: entryTimestamp(real, now) };
}

function generationProgress(generation: {
    attempt: number;
    message?: { content?: unknown };
}): string {
    const content = generation.message?.content;
    const size = Array.isArray(content) ? JSON.stringify(content).length : 0;

    return `${generation.attempt}:${size}`;
}

type LiveDocValue =
    Awaited<ReturnType<Tx["doc"]>> extends never
        ? never
        : typeof LiveDoc extends { definition: { initial(): infer T } }
          ? T
          : never;

function liveProgress(live: LiveDocValue): string {
    const run = live.run
        ? `${live.run.taskId}:${live.run.turns}:${live.run.inputs.length}:${live.run.afterRun ? 1 : 0}:${live.run.yield?.answer ?? ""}`
        : "";
    const gen = live.generation ? generationProgress(live.generation) : "";
    const tools = (live.tools ?? [])
        .map(
            (slot) =>
                `${slot.callId}:${slot.status}:${slot.output?.length ?? 0}:${slot.droppedBytes ?? 0}:${slot.entry ?? ""}`,
        )
        .join(",");
    const nested = (live.nestedTools ?? [])
        .map(
            (slot) =>
                `${slot.callId}:${slot.status}:${slot.output?.length ?? 0}:${slot.droppedBytes ?? 0}:${slot.summary ? 1 : 0}`,
        )
        .join(",");
    const compactions = (live.compactions ?? [])
        .map((each) => `${each.taskId}:${each.attempt}`)
        .join(",");

    return `${run}|${gen}|${tools}|${nested}|${compactions}`;
}

/** Real background job progress only; explicitly ignores passive `processObservedAt`/`processAlive` polls. */
function backgroundActivity(jobs: readonly BackgroundTask[], now: number) {
    let at = 0;
    const parts: string[] = [];

    for (const job of jobs) {
        at = Math.max(
            at,
            clampAt(job.startedAt, now),
            clampAt(job.lastOutputAt, now),
            clampAt(job.endedAt, now),
            clampAt(job.toldAt, now),
        );
        parts.push(
            `${job.id}:${job.status}:${job.outputBytes ?? 0}:${job.lastOutputAt ?? 0}:${job.endedAt ?? 0}:${job.toldAt ?? 0}`,
        );
    }

    return { fp: parts.sort().join(","), at };
}

async function activeSubagentWork(
    tx: Tx,
    agents: Record<string, { askedAt?: number; answeredAt?: number; reported: readonly unknown[] }>,
    work: Record<
        string,
        {
            name: string;
            origin: { delegation?: string };
            child: ConversationId;
            submission?: SubmissionId;
        }
    >,
    delegationId: string,
    now: number,
) {
    let at = 0;
    const parts: string[] = [];

    for (const [taskId, active] of Object.entries(work)) {
        if (active.origin.delegation !== delegationId) {
            continue;
        }

        const agent = agents[active.name];
        const childLive = await tx.doc(LiveDoc, active.child);
        const childEntry = await latestRealEntry(tx, active.child, now);
        const childBg = backgroundActivity(
            Object.values((await tx.doc(BackgroundDoc, active.child)).items),
            now,
        );

        at = Math.max(
            at,
            clampAt(agent?.askedAt, now),
            clampAt(agent?.answeredAt, now),
            childEntry.at,
            childBg.at,
        );
        parts.push(
            `w:${taskId}:${active.name}:${active.submission ?? ""}:${agent?.reported.length ?? 0}:${childEntry.id}:${liveProgress(childLive)}:${childBg.fp}`,
        );
    }

    return { parts, at };
}

async function subagentActivity(tx: Tx, target: ConversationId, delegationId: string, now: number) {
    const {
        agents,
        work = {},
        outbox = [],
        sending,
        wakes = {},
    } = await tx.doc(SubagentsDoc, target);
    const { parts, at } = await activeSubagentWork(tx, agents, work, delegationId, now);
    const queued = outbox.filter((report) => report.origin?.delegation === delegationId);

    if (queued.length > 0) {
        parts.push(`o:${queued.length}:${queued.map((report) => report.name).join(",")}`);
    }

    if (sending?.reports.some((report) => report.origin?.delegation === delegationId)) {
        parts.push(`s:${sending.request}:${sending.reports.length}:${sending.discarded ? 1 : 0}`);
    }

    const wakeKeys = Object.entries(wakes)
        .filter(([, wake]) => wake.origin.delegation === delegationId)
        .map(([key]) => key)
        .sort();

    if (wakeKeys.length > 0) {
        parts.push(`k:${wakeKeys.join(",")}`);
    }

    return { fp: parts.sort().join(";"), at };
}

function activeTaskTree(items: Receipts, id: string): string[] {
    const tree = items[id] === undefined ? [] : [id];

    for (const each of tree) {
        tree.push(
            ...Object.keys(items).filter(
                (child) =>
                    items[child]!.parent === each &&
                    items[child]!.delivery === undefined &&
                    !tree.includes(child),
            ),
        );
    }

    return tree;
}

/** Scope target LiveDoc/entry observation to this receipt's own run, or the blocking run ahead while queued. */
async function targetRunActivity(tx: Tx, each: Receipt, now: number) {
    const target = each.route.target;
    const live = await tx.doc(LiveDoc, target);
    const run = live.run;

    if (run === undefined) {
        return { id: "", at: 0, liveFp: "" };
    }

    const own = new Set(receiptInputs(each));
    const runsMine = run.inputs.some((inputId) => own.has(inputId));

    if (!runsMine && each.queued !== true) {
        return { id: "", at: 0, liveFp: "" };
    }

    const entry = await latestRealEntry(tx, target, now, runsMine ? run.first : undefined);

    return { ...entry, liveFp: liveProgress(live) };
}

async function teamActivity(tx: Tx, target: ConversationId, delegationId: string, now: number) {
    const ops = Object.values((await tx.doc(TeamWorkDoc, target)).operations).filter(
        (op) =>
            op.engine === "session" &&
            op.origin?.delegation === delegationId &&
            isTeamOperationActive(op),
    );
    let at = 0;
    const parts: string[] = [];

    for (const op of ops) {
        at = Math.max(at, clampAt(op.updatedAt, now));

        if (op.worker === undefined) {
            parts.push(`t:${op.id}:${op.status}`);
            continue;
        }

        const workerLive = await tx.doc(LiveDoc, op.worker);
        const workerEntry = await latestRealEntry(tx, op.worker, now);
        const workerBg = backgroundActivity(
            Object.values((await tx.doc(BackgroundDoc, op.worker)).items),
            now,
        );

        at = Math.max(at, workerEntry.at, workerBg.at);
        parts.push(
            `t:${op.id}:${op.status}:${op.submission ?? ""}:${workerEntry.id}:${liveProgress(workerLive)}:${workerBg.fp}`,
        );
    }

    return { fp: parts.sort().join(";"), at };
}

async function receiptNodeActivity(
    tx: Tx,
    eachId: string,
    each: Receipt,
    isRoot: boolean,
    now: number,
) {
    const childAt = isRoot ? 0 : clampAt(each.lastActivityAt, now);

    if (each.outcome !== undefined) {
        return {
            at: childAt,
            fp: `${eachId}:${each.outcome}:${each.delivery ?? ""}:${each.write ?? ""}`,
        };
    }

    const target = each.route.target;
    const run = await targetRunActivity(tx, each, now);
    const jobs = Object.values((await tx.doc(BackgroundDoc, target)).items).filter(
        (job) => job.delegation === eachId,
    );
    const bg = backgroundActivity(jobs, now);
    const sub = await subagentActivity(tx, target, eachId, now);
    const team = await teamActivity(tx, target, eachId, now);

    return {
        at: Math.max(childAt, run.at, bg.at, sub.at, team.at),
        fp: [
            eachId,
            each.submission ?? "",
            each.continuation ?? "",
            each.childWakes?.length ?? 0,
            each.queued ? 1 : 0,
            run.id,
            run.liveFp,
            bg.fp,
            sub.fp,
            team.fp,
        ].join("#"),
    };
}

/**
 * Snapshot real progress across a delegation's active subtree (excluding delivered descendants, unrelated target work,
 * synthetic progress notes, and passive process poll ticks).
 */
export async function subtreeActivity(
    tx: Tx,
    items: Receipts,
    rootId: string,
    now: number,
): Promise<{ latestAt: number; fingerprint: string }> {
    let latestAt = 0;
    const parts: string[] = [];

    for (const eachId of activeTaskTree(items, rootId)) {
        const node = await receiptNodeActivity(tx, eachId, items[eachId]!, eachId === rootId, now);

        latestAt = Math.max(latestAt, node.at);
        parts.push(node.fp);
    }

    return { latestAt, fingerprint: parts.join("\n") };
}
