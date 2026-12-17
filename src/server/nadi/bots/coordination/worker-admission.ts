/**
 * The parts of a worker's memory admission read inside one commit (`samskara-context.ts` decides the turn): its bound
 * profile as it stands, and whether the run that spawned it, and each run that sent it work, carried only its owner's
 * own input.
 */
import type { ConversationId, SubmissionId, TaskId, Tx } from "@earendil-works/pi-durable";
import type { NadiApp } from "../../../app.ts";
import { EXTERNAL_EVENT_REQUEST, requestPerson } from "../../../sessions/submissions/requests.ts";
import { BotPoliciesDoc, type SessionMeta, SessionsDoc } from "../../../storage/docs.ts";
import { workerIn, workerMayWrite } from "./worker-context.ts";

/** A bot by id while its original chat stands, never a retired one. */
export function liveBot(items: Readonly<Record<string, SessionMeta>>, botId: string) {
    return Object.values(items).find((meta) => meta.bot?.id === botId && meta.archived !== true)
        ?.bot;
}

/**
 * A message a parent's `subagent` call sent (`extensions/subagents.ts`), held and sent again or not (`heldRequest`):
 * its reporter task's id. Any other id in that form is refused; a parent's report from its own helper is not one.
 */
const REPORTER_REQUEST = /^(?:p:[^:]+:subagent-|subagent:)(\d+)(?:~\d+)*$/;
const SENT_FORM = /^(?:p:[^:]+:)?subagent(?:-|:)(?!reports:)/;
/** How far up a chain of workers sending work to workers provenance is followed: deeper is refused. */
const MAX_DISPATCH_HOPS = 8;

/**
 * None of these inputs is outside input (a webhook, watch or relay) or another person's, nor was sent by a `subagent`
 * call of a run that had any: each such message is followed to the run that sent it (its reporter's `dispatch`).
 * Unknown provenance (a message from before this, a pruned reporter, too deep a chain) is refused.
 */
export async function inputsEligible(
    tx: Tx,
    inputs: readonly SubmissionId[],
    ownerId: string,
    hops = 0,
): Promise<boolean> {
    for (const inputId of inputs) {
        const requestId = (await tx.submission(inputId))?.requestId;
        const person = requestPerson(requestId);

        if (
            requestId === undefined ||
            EXTERNAL_EVENT_REQUEST.test(requestId) ||
            (person !== undefined && person.userId !== ownerId)
        ) {
            return false;
        }

        const reporter = REPORTER_REQUEST.exec(requestId)?.[1];
        const eligible =
            reporter === undefined
                ? !SENT_FORM.test(requestId)
                : await dispatchEligible(tx, reporter, ownerId, hops);

        if (!eligible) {
            return false;
        }
    }

    return true;
}

async function dispatchEligible(tx: Tx, reporter: string, ownerId: string, hops: number) {
    const task = await tx.task(Number(reporter) as unknown as TaskId);
    const input = task?.input as { dispatch?: unknown; dispatchExternal?: true } | undefined;
    const dispatch = input?.dispatch;

    return (
        hops < MAX_DISPATCH_HOPS &&
        input?.dispatchExternal !== true &&
        Array.isArray(dispatch) &&
        dispatch.length > 0 &&
        (await inputsEligible(tx, dispatch as SubmissionId[], ownerId, hops + 1))
    );
}

/**
 * The run that spawned a worker (recorded on its binding) was eligible (`inputsEligible`): checked at every turn, so
 * a webhook's worker never reads private memory, even after that run ends. Unknown: no.
 */
export async function spawnRunEligible(
    tx: Tx,
    inputs: readonly SubmissionId[] | undefined,
    ownerId: string,
): Promise<boolean> {
    return inputs !== undefined && inputs.length > 0 && inputsEligible(tx, inputs, ownerId);
}

/** A worker's bound profile as it stands in this commit, unless its memory is off. */
export async function workerTurnProfile(app: NadiApp, tx: Tx, id: ConversationId) {
    const worker = workerIn(await tx.doc(BotPoliciesDoc), app, id);

    if (worker === undefined || worker.child.memory === "none") {
        return undefined;
    }

    const bot = liveBot((await tx.doc(SessionsDoc)).items, worker.child.bot);

    return bot === undefined
        ? undefined
        : { bot, writes: workerMayWrite(worker.child), spawnInputs: worker.child.spawnInputs };
}
