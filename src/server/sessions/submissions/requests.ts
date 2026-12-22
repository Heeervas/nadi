/**
 * Request ids of messages to Pi say whose each message is, and they are stored durably with Pi Durable's record of
 * the message. `u:<user id>:<key>` is a person's own message. `p:<user id>:<key>` is a message Nadi sends for a
 * person, such as a scheduled message Pi set up or a subagent's task. A request id is unique in its conversation, so
 * a message retried with the same one is not sent twice.
 */
import { randomUUID } from "node:crypto";
import {
    type ConversationId,
    LiveDoc,
    type SubmissionRecord,
    type TaskId,
    type Tx,
} from "@earendil-works/pi-durable";

import { IntercomDoc } from "../../storage/docs.ts";

export async function peerInfluence(
    tx: Tx,
    id: ConversationId,
    first: SubmissionRecord["id"] | undefined,
) {
    const peer = (await tx.doc(IntercomDoc)).influence[String(id)];

    return peer?.first === first ? peer : undefined;
}

/** The key a browser gave a request it may retry, made safe for an id; a new one when it gave none. */
export const clientKey = (key: string) =>
    key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || randomUUID();

/** A person's own message. */
export const ownRequest = (userId: string, key: string) => `u:${userId}:${key}`;

/** A message Nadi sends for a person: they did not write it, but Pi works for them on it. */
export const requestFor = (userId: string, key: string) => `p:${userId}:${key}`;

/** A delegation's brief in the chat it hands work to (`keyOf` in `delegation-provenance.ts`). */
export const DELEGATION_REQUEST = /^p:[^:]+:(?:hook-relay-)?delegation-\d+$/;

/** External webhook, watch, or multi-hop relay request IDs that never inherit internal owner authority. */
export const EXTERNAL_EVENT_REQUEST = /^(?:p:[^:]+:)?(?:hook-relay-|hook-|rwatch-|watch-)/;

/** True when the live run on `id` carries any external webhook, watch, or external-relay input. */
export async function hasExternalEventInput(tx: Tx, id: ConversationId): Promise<boolean> {
    const inputs = (await tx.doc(LiveDoc, id)).run?.inputs ?? [];

    if ((await peerInfluence(tx, id, inputs[0]))?.external) {
        return true;
    }

    for (const subId of inputs) {
        const sub = await tx.submission(subId);

        if (EXTERNAL_EVENT_REQUEST.test(sub?.requestId ?? "")) {
            return true;
        }
    }

    return false;
}

/** The task of the schedule a request id is a sending of; undefined for any other message. */
export function sendingTask(requestId: string | undefined): string | undefined {
    return /(?:^|:)(?:hook-relay-)?schedule[-:](\d+)-/.exec(requestId ?? "")?.[1];
}

/** Whose a message is, from its request id, and whether they wrote it. Undefined for messages that are nobody's. */
export function requestPerson(
    requestId: string | undefined,
): { userId: string; wrote: boolean } | undefined {
    const match = /^([up]):([^:]+):/.exec(requestId ?? "");

    return match === null ? undefined : { userId: match[2]!, wrote: match[1] === "u" };
}

/** All placed inputs of this live run when every single one was written by the owner. */
export async function allCurrentOwnerInputs(
    tx: Tx,
    id: ConversationId,
    actor: string,
    tool?: TaskId,
): Promise<SubmissionRecord[] | undefined> {
    const live = await tx.doc(LiveDoc, id);
    const inputs = live.run?.inputs;

    if (
        inputs === undefined ||
        inputs.length === 0 ||
        (tool !== undefined && !live.tools?.some((slot) => slot.taskId === tool))
    ) {
        return undefined;
    }

    const records: SubmissionRecord[] = [];

    for (const subId of inputs) {
        const input = await tx.submission(subId);
        const person = requestPerson(input?.requestId);

        if (
            input?.type !== "input" ||
            input.status !== "placed" ||
            input.conversationId !== id ||
            !person?.wrote ||
            person.userId !== actor
        ) {
            return undefined;
        }

        records.push(input);
    }

    return records;
}
