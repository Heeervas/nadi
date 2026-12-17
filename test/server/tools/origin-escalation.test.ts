// One owner decision per escalation (`nadi/tools/origin-escalation.ts`): a stored answer is reused after a restart, a
// pending card is asked once, and an answer given to another route (destination, audience, stopped work) is void.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import type {
    ApprovalAnswer,
    ApprovalRequest,
} from "../../../src/server/extension-runtime/host.ts";
import {
    escalate,
    type EscalationRoute,
    ROUTE_CHANGED,
} from "../../../src/server/nadi/tools/origin-escalation.ts";

const chat = 7 as unknown as ConversationId;
const owner = 3 as unknown as ConversationId;
const route: EscalationRoute = {
    execution: chat,
    provenance: "group",
    work: { kind: "delegation", receipt: "r1" },
    display: owner,
    audience: '[["a","b"],null]',
};

function fakes(stored?: ApprovalAnswer) {
    const memo = new Map<string, unknown>(stored === undefined ? [] : [["m", stored]]);
    const asked: ApprovalRequest[] = [];
    const api = {
        conversationId: chat,
        taskId: 11 as unknown as TaskId,
        callId: "c",
        memo: async <T>(key: string, value: unknown, ctx?: unknown) => {
            if (ctx !== undefined && !memo.has(key)) {
                memo.set(key, value);
            }

            return memo.get(key) as T | undefined;
        },
    };
    const host = {
        approvals: {
            request: async (request: ApprovalRequest) => {
                asked.push(request);

                return { allow: true, by: "owner", values: { decision: "For this task" } };
            },
            answer: () => true,
        },
    };

    return { api, host, asked, memo };
}

const card = { tool: "request_capability", subject: "s", reason: "r", ownerOnly: true as const };

test("an answered card is reused after a restart; an unanswered one is asked once, shown in the owner's chat", async () => {
    const answered = fakes({ allow: true, by: "owner" });
    const reused = await escalate(answered.host, answered.api, context, {
        id: "11:c:d",
        memoKey: "m",
        route,
        card,
        expires: false,
        recheck: async () => route,
    });

    assert.deepEqual(reused, { allow: true, by: "owner" });
    assert.equal(answered.asked.length, 0);

    const fresh = fakes();
    const answer = await escalate(fresh.host, fresh.api, context, {
        id: "11:c:d",
        memoKey: "m",
        route,
        card,
        expires: false,
        recheck: async () => route,
    });

    assert.equal(answer.allow, true);
    assert.equal(fresh.asked.length, 1);
    assert.equal(fresh.asked[0]!.bubbleTo, owner);
    assert.equal(fresh.asked[0]!.conversationId, chat);
    assert.deepEqual(fresh.memo.get("m"), answer, "one durable decision");
});

test("an approval given to another route is not used: stopped work, changed destination or Group audience", async () => {
    const changes: (EscalationRoute | undefined)[] = [
        undefined,
        { ...route, display: 99 as unknown as ConversationId },
        { ...route, audience: '[["a","b","c"],null]' },
        { ...route, beneficiary: "other-bot" },
    ];

    for (const now of changes) {
        const { host, api } = fakes({ allow: true, by: "owner" });
        const answer = await escalate(host, api, context, {
            id: "11:c:d",
            memoKey: "m",
            route,
            card,
            expires: false,
            recheck: async () => now,
        });

        assert.deepEqual(answer, { allow: false, by: ROUTE_CHANGED });
    }
});
