// Subagents' reports: they reach a working parent at its next pause, all those waiting together as one message, each
// once, without a turn of the parent's per report; a restart, a stopped courier, or a withdrawn queue loses none. Who
// sees a subagent's peek and the board. Past a spend limit, reports wait, and go once it is raised.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    home,
    lastText,
    newSession,
    openApp,
    owner,
    quickTimers,
    recordCost,
    root,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, InboxDoc } from "@earendil-works/pi-durable";
import { dealtWith } from "../../../../src/server/sessions/submissions/commands.ts";
import { SubagentsDoc, TeamWorkDoc } from "../../../../src/server/storage/docs.ts";

/** What the parent does: the subagents it starts, then how many rounds of `sleep` it works through. */
let plan = { spawn: [] as string[], rounds: 0, sleep: 0.2 };
/** Subagents that run a `sleep` of so many seconds before they answer. */
let slow: Record<string, number> = {};
/** Subagents gated on an explicit deferred promise before answering. */
let gates: Record<string, Promise<void>> = {};
/** Subagents whose model fails once their tool round comes back, so their run ends in error mid-flight. */
let lateFail = new Set<string>();
let parentCalls = 0;
let rounds = 0;

const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxToolCall(name, args);

async function routeSubagent(subagent: string, role: string) {
    if (gates[subagent] !== undefined) {
        await gates[subagent];
    }

    if (lateFail.has(subagent) && role === "toolResult") {
        return fauxAssistantMessage([], { stopReason: "error", errorMessage: "Bad request" });
    }

    if (slow[subagent] !== undefined && role !== "toolResult") {
        return fauxAssistantMessage([call("bash", { command: `sleep ${slow[subagent]}` })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(`result of ${subagent}`)]);
}

const route: FauxResponseStep = async (request) => {
    const all = JSON.stringify((request as { messages: unknown[] }).messages);
    const { role, text: said } = lastText(request as never);
    // With more than one person on the server, a message starts with who sent it.
    const text = said.replace(/^\[from: [^\]]+\] /, "");
    const subagent = /You are the subagent \\"([^\\]+)\\"/.exec(all)?.[1];

    if (subagent !== undefined) {
        return routeSubagent(subagent, role);
    }

    parentCalls++;

    if (text === "spawn callable") {
        return fauxAssistantMessage(
            [
                call("team", {
                    action: "start",
                    mode: "quick",
                    name: "reader",
                    message: "Review.",
                    tools: ["read"],
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (text === "orchestrate") {
        return fauxAssistantMessage(
            plan.spawn.map((name) =>
                call("team", {
                    action: "start",
                    mode: "quick",
                    name,
                    message: `Check ${name}, please.`,
                }),
            ),
            { stopReason: "toolUse" },
        );
    }

    const subCall = /^subcall (\{.*\})$/.exec(text);

    if (subCall !== null) {
        return fauxAssistantMessage([call("team", JSON.parse(subCall[1]!))], {
            stopReason: "toolUse",
        });
    }

    const nudge = /^nudge (\S+)$/.exec(text);

    if (nudge !== null) {
        return fauxAssistantMessage(
            [
                call("team", {
                    action: "send",
                    to: nudge[1]!,
                    message: "One more thing.",
                    steer: false,
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (rounds < plan.rounds) {
        rounds++;

        return fauxAssistantMessage([call("bash", { command: `sleep ${plan.sleep}` })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText(role === "toolResult" ? "done working" : "noted")]);
};

let app: App;

// The courier gathers reports for GATHER_MS (2 s) and the reporter looks again after FOLLOW_MS (3 s), in
// extensions/subagents.ts: these tests wait for what they lead to, not for them.
quickTimers({ "extensions/subagents.ts": [2000, 3000] });
/** What the courier's gathering takes now: the wait that a held report must outlast. */
const QUICK_GATHER_MS = 20;

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "subagents-data"));
});

// What the scripted model does starts plain in every test, however the one before ended.
beforeEach(() => {
    slow = {};
    gates = {};
    lateFail = new Set();
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Start a session whose parent follows `next`. */
async function orchestrate(next: typeof plan, on = app): Promise<ConversationId> {
    plan = next;
    rounds = 0;
    parentCalls = 0;
    const id = await newSession(on);

    await on.commands.submit(id, owner(on), { text: "orchestrate", requestId: `go-${id}` });

    return id;
}

/** How many times the parent's context has each subagent's answer, in the messages it got (not its prompt's guide). */
async function delivered(id: ConversationId, on = app): Promise<Record<string, number>> {
    const text = JSON.stringify(
        (await (await on.harness.conversation(id, context))!.context(context)).messages.filter(
            (message) => message.role === "user",
        ),
    );
    const counts: Record<string, number> = {};

    for (const match of text.matchAll(/\[subagent (\S+) (?:answered|failed)/g)) {
        counts[match[1]!] = (counts[match[1]!] ?? 0) + 1;
    }

    return counts;
}

/** The messages the parent got, as one text. */
const parentText = async (id: ConversationId, on = app) =>
    JSON.stringify(
        (await (await on.harness.conversation(id, context))!.context(context)).messages.filter(
            (message) => message.role === "user",
        ),
    );

const queued = async (id: ConversationId, on = app) =>
    (await on.harness.snapshot(InboxDoc, id, context))?.items.length ?? 0;

const names = (count: number, prefix = "a") =>
    Array.from({ length: count }, (_, index) => `${prefix}${index}`);

test("spawn accepts a tool callable by Codemode but hidden from the parent's model", async () => {
    const id = await newSession(app);
    const parent = await app.conversation(id);

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).modelTools = { remove: ["read"] };
    }, context);
    const agent = await parent.agent(context);

    assert.ok(agent.callable.some(({ name }) => name === "read"));
    assert.ok(!agent.tools.some(({ name }) => name === "read"));
    const submission = await parent.submit({ type: "input", content: "spawn callable" }, context);

    await submission.wait(context);
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.reader;

    assert.ok(child, "the parent could spawn with read");
    assert.deepEqual((await app.agentState(child.conversationId))?.tools, ["read", "chat_search"]);
    await until(async () => (await delivered(id)).reader === 1 && !app.isBusy(id), "the report");
});

test("reports reach a working parent at its next pause, together, each once, at one extra turn at most", async () => {
    const spawned = names(12);
    const id = await orchestrate({ spawn: spawned, rounds: 8, sleep: 0.2 });
    let most = 0;

    await until(
        async () => {
            most = Math.max(most, await queued(id));

            return (
                !app.isBusy(id) &&
                Object.keys(await delivered(id)).length === spawned.length &&
                (await queued(id)) === 0
            );
        },
        "every report",
        20_000,
    );
    assert.deepEqual(
        await delivered(id),
        Object.fromEntries(spawned.map((name) => [name, 1])),
        "each once",
    );
    assert.ok(most <= 1, `the parent's queue held ${most} of them at once`);
    // The work is 10 requests: the first, one after the spawns, 8 rounds. One report a turn would make it 22.
    assert.ok(parentCalls <= 11, `the parent was asked ${parentCalls} times`);
    const doc = await app.harness.snapshot(SubagentsDoc, id, context);

    assert.equal(doc?.courier, undefined, "the courier is done");
    assert.deepEqual(doc?.outbox ?? [], []);
    assert.equal(doc?.sending, undefined);
});

test("a report reaches an idle parent at once, and the parent answers it", async () => {
    const id = await orchestrate({ spawn: ["solo"], rounds: 0, sleep: 0 });

    await until(async () => (await delivered(id)).solo === 1 && !app.isBusy(id), "the report");
    const messages = (await (await app.harness.conversation(id, context))!.context(context))
        .messages;

    assert.match(JSON.stringify(messages.at(-1)), /noted/);
});

test("reports waiting in the parent's queue across a restart arrive once, and team still reaches workers it did not start", async () => {
    const data = join(root, "subagents-restart");
    let first: App | undefined = await openApp(scriptedModel(route), data);
    const id = await orchestrate({ spawn: names(3, "r"), rounds: 1, sleep: 1 }, first);

    try {
        await until(async () => (await queued(id, first)) === 1, "the reports waiting");
        // As workers the retired `subagent` tool started: in SubagentsDoc only, with no team record.
        await first.harness.commit(async (tx) => {
            Object.assign(await tx.doc(TeamWorkDoc, id), { operations: {}, calls: {} });
        }, context);
        await first.close();
        first = undefined;
        // The parent's `sleep` was cut off: it does not run again, and the parent goes on from there. The shared
        // app steps aside meanwhile: one app per data folder in the process.
        await app.close();
        app = await openApp(scriptedModel(route), data);
        await until(
            async () => Object.keys(await delivered(id)).length === 3 && !app.isBusy(id),
            "the reports after the restart",
            20_000,
        );
        assert.deepEqual(await delivered(id), { r0: 1, r1: 1, r2: 1 });

        for (const args of [
            { action: "status", to: "r0" },
            { action: "send", to: "r0", steer: false, message: "Once more." },
            { action: "stop", to: "r0" },
        ]) {
            const result = await sendSubagentCall(id, args, `legacy-${args.action}`);

            assert.equal(result?.isError, false, JSON.stringify(result));
        }
    } finally {
        await first?.close();
        // Closed already if the test failed after it stepped aside.
        await app.close().catch(() => {});
        app = await openApp(scriptedModel(route), join(root, "subagents-data"));
    }
});

test("a tab gets a subagent's peek, as for a session's tile; someone who cannot see the session does not", async () => {
    slow = { peeked: 1 };
    const id = await orchestrate({ spawn: ["peeked"], rounds: 0, sleep: 0 });
    const tab = fakeTab(id, owner(app));
    const guest = app.config.addUser("Scoped", "guest", ["999999"]);
    const outsider = fakeTab(undefined, guest.user);

    try {
        await until(
            async () =>
                (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.peeked !==
                undefined,
            "the subagent",
        );
        const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.peeked!
            .conversationId;

        await app.attach(tab.client);
        await app.attach(outsider.client);
        app.setPeeks(owner(app), tab.client.connection, [child]);
        app.setPeeks(guest.user, outsider.client.connection, [child]);
        await until(
            () =>
                tab.events.some(
                    (each) =>
                        each.event === "peek" &&
                        each.data.conversationId === child &&
                        JSON.stringify(each.data.lines).includes("sleep 1"),
                ),
            "the subagent's call in its peek",
        );
        assert.equal(outsider.events.filter((each) => each.event === "peek").length, 0);
    } finally {
        app.setPeeks(owner(app), tab.client.connection, []);
        app.detach(tab.client);
        app.detach(outsider.client);
        app.config.removeUser(guest.user.id);
        slow = {};
    }
});

/** A batch a courier took and then stopped with (faulted, or aborted): left in `sending`, the courier gone. */
async function stranded(id: ConversationId, request: string, text: string): Promise<void> {
    await app.harness.commit(async (tx) => {
        const state = await tx.doc(SubagentsDoc, id);

        state.sending = { request, reports: [{ name: "lost", text }] };
        state.courier = 999_998 as never;
    }, context);
}

test("a batch a stopped courier left behind is delivered once, by the next one", async () => {
    const id = await newSession(app);

    await stranded(
        id,
        "subagent-reports:999998:1",
        "[subagent lost answered, no reply needed] found",
    );
    // The next use of the subagent tool starts a courier, which sends the batch left behind first.
    plan = { spawn: ["next"], rounds: 0, sleep: 0 };
    rounds = 0;
    await app.commands.submit(id, owner(app), { text: "orchestrate", requestId: "stranded" });
    await until(async () => {
        const got = await delivered(id);

        return got.lost === 1 && got.next === 1 && !app.isBusy(id);
    }, "the batch left behind, then the new report");
    assert.equal((await app.harness.snapshot(SubagentsDoc, id, context))?.sending, undefined);
});

test("a batch a stopped courier had sent already is not sent again", async () => {
    const id = await newSession(app);
    const request = "subagent-reports:999998:7";
    const text = "[subagent lost answered, no reply needed] found once";

    // It went out before the courier stopped: the parent has it.
    await (await app.harness.conversation(id, context))!.submit(
        { type: "input", content: text, whenBusy: "steer", requestId: request },
        context,
    );
    await until(async () => (await delivered(id)).lost === 1 && !app.isBusy(id), "the batch");
    await stranded(id, request, text);
    plan = { spawn: ["after"], rounds: 0, sleep: 0 };
    rounds = 0;
    await app.commands.submit(id, owner(app), { text: "orchestrate", requestId: "sent" });
    await until(async () => (await delivered(id)).after === 1 && !app.isBusy(id), "the new report");
    assert.equal((await delivered(id)).lost, 1, "under its request id, it went once");
    assert.equal((await app.harness.snapshot(SubagentsDoc, id, context))?.sending, undefined);
});

test("withdrawing a queued report batch intentionally drops it without adding a not-delivered note", async () => {
    const id = await orchestrate({ spawn: ["dropme"], rounds: 1, sleep: 1 });

    await until(async () => (await queued(id)) === 1, "report batch queued");
    const subId = (await app.harness.snapshot(InboxDoc, id, context))!.items[0]!.id;

    await app.commands.withdraw(id, owner(app), Number(subId));
    await until(() => !app.isBusy(id), "parent finished");
    const entries = (await (await app.conversation(id)).entries({}, 128, undefined, context)).items;

    assert.equal(
        entries.some(
            (entry) =>
                entry.kind === "pocket.note" &&
                (entry.data as { name?: string } | undefined)?.name ===
                    "Child work (not delivered)",
        ),
        false,
    );
});

test("a subagent whose run fails while a follow-up waits reports it, instead of waiting for an answer none brings", async () => {
    slow = { strand: 1 };
    lateFail = new Set(["strand"]);
    const id = await orchestrate({ spawn: ["strand"], rounds: 0, sleep: 0 });

    try {
        await until(async () => {
            const child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.strand;

            return child !== undefined && app.isBusy(child.conversationId);
        }, "the subagent at work");
        const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.strand!
            .conversationId;

        // A follow-up while it works waits in its inbox for the run that would place it. Its run ends in error
        // instead, and Pi Durable leaves that inbox alone: nothing places it, and nothing ends the wait.
        await app.commands.submit(id, owner(app), {
            text: "nudge strand",
            requestId: `nudge-${id}`,
        });
        await until(async () => (await queued(child)) === 1, "the follow-up queued");

        await until(
            async () => (await delivered(id)).strand === 2 && !app.isBusy(id),
            "both reports",
            25_000,
        );
        assert.match(await parentText(id), /\[subagent strand failed: [^\]]*Bad request[^\]]*\]/);
        assert.match(
            await parentText(id),
            /\[subagent strand failed: went idle without taking the message/,
        );
        assert.equal(await queued(child), 0);

        await until(async () => {
            const graph = await app.harness.watchTaskGraph(context);

            try {
                return !Object.values(graph.value.tasks).some(
                    (node) =>
                        node.kind === "pocket.subagent-reporter" && node.conversationId === id,
                );
            } finally {
                await graph.stop();
            }
        }, "no reporter left waiting");
    } finally {
        slow = {};
        lateFail = new Set();
    }
});

test("an open board loses the subagents of a session no longer shared, at once", async () => {
    const shared = await orchestrate({ spawn: ["kept"], rounds: 0, sleep: 0 });

    // The plan is read when the model answers: the first one's, before the next session's.
    await until(() => app.subagents().some((each) => each.name === "kept"), "the first subagent");
    const unshared = await orchestrate({ spawn: ["hidden"], rounds: 0, sleep: 0 });
    const guest = app.config.addUser("Narrowed", "guest");
    const tab = fakeTab(undefined, guest.user);
    const names = () =>
        ((tab.last("subagents") ?? []) as unknown as { name: string }[])
            .map((entry) => entry.name)
            .filter((name) => name === "kept" || name === "hidden")
            .sort();

    // Both answered, their reports delivered, and the parents idle: nothing more would send the board on its own.
    try {
        await until(
            async () =>
                app
                    .subagents()
                    .filter((each) => ["kept", "hidden"].includes(each.name) && !each.busy)
                    .length === 2 &&
                !app.isBusy(shared) &&
                !app.isBusy(unshared) &&
                (await delivered(shared)).kept === 1 &&
                (await delivered(unshared)).hidden === 1,
            "both subagents done",
            15_000,
        );
        await app.attach(tab.client);
        app.setBoard(guest.user, tab.client.connection, true);
        assert.deepEqual(names(), ["hidden", "kept"]);
        app.setAccess(owner(app), guest.user.id, { sessions: [String(shared)] });
        // Nothing else changes on the server: the change of access alone sends the board again.
        await until(
            () => isDeepStrictEqual(names(), ["kept"]),
            "the board without the other session",
            2000,
        );
        assert.ok(unshared !== shared);
    } finally {
        // One person again, as the tests after expect: with more, messages say who sent them.
        app.config.removeUser(guest.user.id);
    }
});

test("a subagent's view names its session, whose bot its approval cards ask as", async () => {
    const parent = await orchestrate({ spawn: ["rooted"], rounds: 0, sleep: 0 });

    await until(() => app.subagents().some((each) => each.name === "rooted"), "the subagent");

    const sub = app.subagents().find((each) => each.name === "rooted")!.conversationId;
    const tab = fakeTab(sub as never, owner(app));

    await app.attach(tab.client);

    try {
        await until(() => tab.last("view") !== undefined, "the subagent's view");
        const conversation = (tab.last("view") as { conversation: { kind: string; root?: number } })
            .conversation;

        assert.equal(conversation.kind, "subagent");
        assert.equal(conversation.root, Number(parent));
    } finally {
        app.detach(tab.client);
    }
});

test("only a finished subagent at the activity time seen can be hidden", async () => {
    slow = { worker: 0.2 };
    lateFail.add("worker");
    const parent = await orchestrate({ spawn: ["worker"], rounds: 0, sleep: 0 });
    const agent = async () =>
        (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents.worker;

    await until(async () => (await delivered(parent)).worker === 1, "the failure report");
    const failed = (await agent())!;
    const child = failed.conversationId;
    const at = failed.answeredAt!;
    const viewer = app.config.addUser("Reader", "viewer").user;

    try {
        await assert.rejects(app.commands.hideSubagent(child, viewer, true, at), /not steer/);
    } finally {
        app.config.removeUser(viewer.id);
    }

    assert.deepEqual(await app.commands.hideSubagent(child, owner(app), true, at - 1), {
        hidden: false,
        newer: true,
    });
    assert.equal((await agent())?.hiddenAt, undefined);
    assert.deepEqual(await app.commands.hideSubagent(child, owner(app), true, at), {
        hidden: true,
    });
    assert.equal((await agent())?.hiddenAt, at);
    assert.equal((await agent())?.dealtAt, at);

    lateFail.clear();
    await app.commands.submit(parent, owner(app), {
        text: "nudge worker",
        requestId: "nudge-hidden",
    });
    await until(() => {
        const row = app.subagents().find((each) => each.conversationId === child);

        return (
            row?.answeredAt !== undefined && row.answeredAt > at && row.hidden !== true && !row.busy
        );
    }, "new activity makes the subagent visible");
});

test("a subagent's name cannot close its quotes in the activity line", () => {
    const line = (shown: string) => `dealt with the failure of subagent “\u2068${shown}\u2069”`;

    // Quote marks, and controls that turn text around or hide.
    assert.equal(dealtWith(`a"b“c”d'e«f»g‹h›i＂j`), line("abcdefghij"));
    assert.equal(dealtWith("a\u202eb\u200bc\u2066d\u2069e\u0007f"), line("abcdef"));
});

/** The subagents document of `id`: why its reports wait, if they do, and what waits. */
const held = async (id: ConversationId) => {
    const doc = await app.harness.snapshot(SubagentsDoc, id, context);

    return {
        why: doc?.held,
        waiting: (doc?.outbox ?? []).length + (doc?.sending?.reports.length ?? 0),
    };
};

test("past its spend limit, an idle parent starts no turn for a report: it waits, says why, and goes once the limit is raised", async () => {
    slow = { paid: 1 };
    const id = await orchestrate({ spawn: ["paid"], rounds: 0, sleep: 0 });

    await until(
        async () =>
            (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.paid !== undefined &&
            !app.isBusy(id),
        "the subagent at work, the parent idle",
    );
    // Spent past a limit set now: nothing runs to be stopped, but nothing new may start.
    await recordCost(app, id, 2);
    await app.spend.setSessionBudget(owner(app), id, 1);
    await until(() => app.spend.heldBack(id) !== undefined, "the limit reached");
    await until(async () => (await held(id)).why !== undefined, "the report held back", 15_000);
    assert.match(String((await held(id)).why), /this session reached its \$1\.00 spend limit/);
    // Longer than a courier gathers for an idle parent: still nothing reached Pi, and Pi did not start.
    await new Promise((resolve) => setTimeout(resolve, 25 * QUICK_GATHER_MS));
    assert.deepEqual(await delivered(id), {});
    assert.equal(app.isBusy(id), false);
    assert.equal(await queued(id), 0);
    assert.equal((await held(id)).waiting, 1);
    const paid = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.paid!;

    assert.deepEqual(
        await app.commands.hideSubagent(paid.conversationId, owner(app), true, paid.answeredAt),
        {
            hidden: false,
        },
    );

    // Raised: it goes at once, once, and Pi answers it.
    await app.spend.setSessionBudget(owner(app), id, null);
    await until(
        async () => (await delivered(id)).paid === 1 && !app.isBusy(id),
        "the report, after the raise",
        10_000,
    );
    assert.deepEqual(await held(id), { why: undefined, waiting: 0 });
    slow = {};
});

test("reports taken out of the queue by something other than a person go again, and reach Pi once", async () => {
    const id = await orchestrate({ spawn: ["again-a", "again-b"], rounds: 1, sleep: 2 });

    // Both in the one message queued: a report that came after the run ended would wake the parent itself.
    await until(
        async () => (await queued(id)) === 1 && (await held(id)).waiting === 2,
        "both reports in the busy parent's queue",
        15_000,
    );
    // Not Stop: the run ends as Pi Durable ends it, which withdraws what waits. The courier sends them again; as
    // anything queued while a run ends, they go to Pi with the next message.
    await (await app.harness.conversation(id, context))!.abort(context);
    await until(
        async () => !app.isBusy(id) && (await queued(id)) === 1 && (await held(id)).waiting === 2,
        "sent again, waiting",
        15_000,
    );
    await app.commands.submit(id, owner(app), { text: "and then?", requestId: `next-${id}` });
    await until(
        async () => {
            const got = await delivered(id);

            return got["again-a"] === 1 && got["again-b"] === 1 && !app.isBusy(id);
        },
        "both reports, once",
        15_000,
    );
    assert.deepEqual(await delivered(id), { "again-a": 1, "again-b": 1 });
});

test("a subagent's conversation shows what it cost itself, not its session's spend or limit (pi-pocket 56553718)", async () => {
    slow = { thrifty: 1 };
    const id = await orchestrate({ spawn: ["thrifty"], rounds: 0, sleep: 0 });

    await until(
        async () =>
            (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.thrifty !== undefined,
        "the subagent",
    );
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.thrifty!
        .conversationId;

    await recordCost(app, id, 2);
    await recordCost(app, child, 0.5);
    await app.spend.setSessionBudget(owner(app), id, 10);
    await until(() => app.spend.conversationSpent(child) === 0.5, "the subagent's cost");

    assert.deepEqual(app.conversationInfo(await app.room(child)).spend, { spent: 0.5 });
    assert.equal(app.conversationInfo(await app.room(id)).spend.budget, 10);
    slow = {};
});

async function sendSubagentCall(id: ConversationId, args: Record<string, unknown>, req: string) {
    await app.commands.submit(id, owner(app), {
        text: `subcall ${JSON.stringify(args)}`,
        requestId: req,
    });
    await until(() => !app.isBusy(id), `parent idle after ${req}`, 10_000);
    const entries = (await (await app.conversation(id)).entries({}, 20, undefined, context)).items;
    const result = entries.find((entry) => entry.kind === "pi.tool-result");

    return result?.model?.[0] as
        { isError?: boolean; content?: { type: string; text?: string }[] } | undefined;
}

function spawnGuarded(
    id: ConversationId,
    name: string,
    extra: Record<string, unknown>,
    step: number,
) {
    return sendSubagentCall(
        id,
        { action: "start", mode: "quick", name, message: `Task ${name}`, ...extra },
        `guard-${step}-${id}`,
    );
}

test("team quick start enforces (resourceKey, role) soft-guard, preserves same-worker send, and allows replace: true", async () => {
    const holdA = Promise.withResolvers<void>();

    gates = { "rev-a": holdA.promise };
    const id = await newSession(app);
    const key = "worktree:/tmp/demo/.worktrees/p1";

    try {
        assert.equal(
            (await spawnGuarded(id, "rev-a", { resourceKey: key, role: "review" }, 1))?.isError,
            false,
        );

        const blocked = await spawnGuarded(id, "rev-b", { resourceKey: key, role: "review" }, 2);
        const blockedText = blocked?.content?.map((part) => part.text ?? "").join("") ?? "";

        assert.equal(blocked?.isError, true);
        assert.match(blockedText, /Active review subagent .*rev-a/);
        assert.match(blockedText, /replace: true.*does not stop or prove/i);

        assert.equal(
            (await spawnGuarded(id, "helper-c", { resourceKey: "  ", role: "" }, 3))?.isError,
            false,
        );
        assert.equal(
            (
                await sendSubagentCall(
                    id,
                    { action: "send", to: "rev-a", message: "One more check", steer: false },
                    `guard-4-${id}`,
                )
            )?.isError,
            false,
        );

        const replaced = await spawnGuarded(
            id,
            "rev-b",
            { resourceKey: key, role: "review", replace: true },
            5,
        );

        assert.equal(replaced?.isError, false);
        await until(
            async () => (await delivered(id))["rev-b"] === 1 && !app.isBusy(id),
            "replaced worker rev-b ran and reported",
            10_000,
        );
    } finally {
        holdA.resolve();
        await until(
            async () =>
                Object.keys((await app.harness.snapshot(SubagentsDoc, id, context))?.work ?? {})
                    .length === 0 && !app.isBusy(id),
            "gated subagent settled",
            10_000,
        );
        gates = {};
    }
});

test("team status shows delivery states and reads only record.reported.at(-1) on single-name idle queries", async () => {
    const id = await orchestrate({ spawn: ["alpha", "beta"], rounds: 0, sleep: 0 });
    const textOfResult = (res: Awaited<ReturnType<typeof sendSubagentCall>>) =>
        res?.content?.map((part) => part.text ?? "").join("") ?? "";

    await until(
        async () =>
            (await delivered(id)).alpha === 1 &&
            (await delivered(id)).beta === 1 &&
            !app.isBusy(id),
        "both subagents answered",
        10_000,
    );

    // A later unrelated direct-chat turn to alpha must NEVER leak into parent's status readback.
    const alphaId = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.alpha!
        .conversationId;

    await app.commands.submit(alphaId, owner(app), {
        text: "private direct chat turn",
        requestId: "direct-chat-after-report",
    });
    await until(() => !app.isBusy(alphaId), "direct chat finished", 10_000);

    const allOut = textOfResult(
        await sendSubagentCall(id, { action: "status", to: "all" }, `status-all-${id}`),
    );

    assert.match(allOut, /alpha: idle · answered/);
    assert.match(allOut, /beta: idle · answered/);
    assert.doesNotMatch(allOut, /result of alpha/, '"all" stays compact without verdict bodies');

    const singleOut = textOfResult(
        await sendSubagentCall(id, { action: "status", to: "alpha" }, `status-one-${id}`),
    );

    assert.match(singleOut, /^alpha: idle · answered\nresult of alpha$/);

    // Mark beta as held and verify held status suppresses verdict readback; mark alpha failed and verify failed suppresses verdict readback.
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SubagentsDoc, id);

        doc.agents.beta!.held = true;
        doc.agents.alpha!.failed = true;
        doc.agents.alpha!.error = "rate limit";
    }, context);

    const heldOut = textOfResult(
        await sendSubagentCall(id, { action: "status", to: "beta" }, `status-held-${id}`),
    );

    assert.equal(heldOut, "beta: idle · report held");
    const failedOut = textOfResult(
        await sendSubagentCall(id, { action: "status", to: "alpha" }, `status-failed-${id}`),
    );

    assert.equal(failedOut, "alpha: idle · failed (rate limit)");
});

test("team quick start supports UI-bot self-delegation via unnamed derivation and rejects non-bot self", async () => {
    const textOfResult = (res: Awaited<ReturnType<typeof sendSubagentCall>>) =>
        res?.content?.map((part) => part.text ?? "").join("") ?? "";
    const activeFolder = join(work, "self-deleg-active");

    mkdirSync(activeFolder, { recursive: true });
    const { id: uiBot } = await app.bots.create(owner(app), {
        name: "Ops Helper",
        kind: "host",
        folder: activeFolder,
        instructions: "OPS_HELPER_SELF_RULE",
    });

    await app.commands.configure(uiBot, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await app.toolPolicies.save(owner(app), uiBot, { tools: ["read", "team"] });

    const selfRes = await sendSubagentCall(
        uiBot,
        { action: "start", mode: "quick", name: "ops-self", agent: "self", message: "Check self" },
        `self-1-${uiBot}`,
    );

    assert.equal(selfRes?.isError, false);
    assert.match(
        textOfResult(selfRes),
        new RegExp(
            `Started ops-self.*Environment: Host \\(${activeFolder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)\\.`,
        ),
    );
    assert.equal(
        (
            await sendSubagentCall(
                uiBot,
                {
                    action: "start",
                    mode: "quick",
                    name: "ops-own",
                    agent: "ops helper",
                    message: "Check own",
                },
                `self-2-${uiBot}`,
            )
        )?.isError,
        false,
    );

    const self = (await app.harness.snapshot(SubagentsDoc, uiBot, context))!.agents["ops-self"]!;

    assert.equal(self.agent, "Ops Helper");
    const tree = await app.sessionLineage(uiBot, owner(app));
    const quick = tree.root.children.find((node) => node.id === Number(self.conversationId))!;

    assert.equal(quick.workerName, "ops-self");
    assert.equal(quick.botName, self.agent);
    assert.equal(quick.botId, app.sessionMeta(uiBot)?.bot?.id);
    assert.equal(quick.memory, "read");
    const childId = self.conversationId;
    const childDoc = await app.harness.snapshot(AgentDoc, childId, context);

    assert.equal(childDoc?.cwd, activeFolder, "self-delegation keeps active cwd");
    assert.match(childDoc?.instructions ?? "", /OPS_HELPER_SELF_RULE/);
    const childTools = (await (await app.conversation(childId)).agent(context)).tools.map(
        (t) => t.name,
    );

    assert.ok(childTools.includes("read"));
    assert.ok(!childTools.includes("team"), "depth-1 omit strips team");
    assert.ok(!childTools.includes("write"), "self-delegation respects parent tool ceiling");

    const plain = await newSession(app);
    const plainSelf = await sendSubagentCall(
        plain,
        { action: "start", mode: "quick", name: "nope", agent: "self", message: "No bot" },
        `plain-self-${plain}`,
    );

    assert.equal(plainSelf?.isError, true);
    assert.match(textOfResult(plainSelf), /only available in a bot session/);
    await until(() => !app.isBusy(uiBot) && !app.isBusy(childId) && !app.isBusy(plain), "settled");
});

test("an explicit tools: [] gives a quick worker no tools, and a session worker it cannot narrow is refused", async () => {
    const textOfResult = (res: Awaited<ReturnType<typeof sendSubagentCall>>) =>
        res?.content?.map((part) => part.text ?? "").join("") ?? "";
    const id = await newSession(app);
    const none = await sendSubagentCall(
        id,
        { action: "start", mode: "quick", name: "bare", message: "Task bare", tools: [] },
        `no-tools-${id}`,
    );

    assert.equal(none?.isError, false, textOfResult(none));
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.bare!
        .conversationId;

    // Only what every real conversation has: its own history's search.
    const own = ["chat_search"];

    assert.deepEqual((await app.harness.snapshot(AgentDoc, child, context))?.tools, own);
    assert.deepEqual(
        (await (await app.conversation(child)).agent(context)).tools
            .map(({ name }) => name)
            .filter((name) => !own.includes(name)),
        [],
    );

    const session = await sendSubagentCall(
        id,
        { action: "start", mode: "session", message: "Task session", tools: [] },
        `no-tools-session-${id}`,
    );

    assert.equal(session?.isError, true);
    assert.match(textOfResult(session), /tools narrows quick workers and named agents only/);

    // A named agent's session keeps the empty ceiling too.
    mkdirSync(join(home, ".agents", "agents"), { recursive: true });
    writeFileSync(
        join(home, ".agents", "agents", "empty-ceiling.md"),
        `---\nname: Empty Ceiling\nnoidFolder: ${work}\ntools: [read, write]\n---\nHi.\n`,
    );
    await app.bots.syncAgentFiles();
    const named = { mode: "session", agent: "Empty Ceiling", tools: [] };
    const ran = await sendSubagentCall(
        id,
        { action: "start", ...named, message: "Task named" },
        `no-tools-named-${id}`,
    );
    const worker = app.sessions().find(({ linkedFrom }) => linkedFrom?.id === Number(id))!;
    const tools = (await app.agentState(worker.id as never))?.tools;

    assert.equal(ran?.isError, false, textOfResult(ran));
    assert.deepEqual(
        (tools as string[]).filter((name) => ["read", "write"].includes(name)),
        [],
    );
    await until(() => !app.isBusy(id) && !app.isBusy(child), "settled");
});

test("team quick start resolves unambiguous Markdown file stems alongside display names", async () => {
    const activeFolder = join(work, "stem-deleg-active");
    const agentDir = join(home, ".agents", "agents");
    const stemFile = join(agentDir, "dev-coordinator.md");

    mkdirSync(activeFolder, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
        stemFile,
        `---\nname: Dev Coordinator\ndescription: Coordinates dev work\nnoidFolder: ${activeFolder}\ntools: [read]\n---\nCOORD_STEM_RULE\n`,
    );
    await app.bots.syncAgentFiles();

    try {
        const caller = await newSession(app);
        const stemRes = await sendSubagentCall(
            caller,
            {
                action: "start",
                mode: "quick",
                name: "stem-coord",
                agent: "dev-coordinator",
                message: "Check",
            },
            `stem-1-${caller}`,
        );

        assert.equal(stemRes?.isError, false);
        const record = (await app.harness.snapshot(SubagentsDoc, caller, context))!.agents[
            "stem-coord"
        ]!;
        const stemChild = record.conversationId;

        assert.equal(record.agent, "Dev Coordinator");
        const room = await app.room(caller);
        const guest = app.config.addUser("Reader", "guest", [String(caller)]).user;

        const view = (user: typeof guest) => {
            const tab = fakeTab(caller, user);

            room.push(tab.client, true);

            return (tab.field("subagents") as Record<string, unknown>[])[0]!;
        };

        const mine = view(owner(app));
        const shared = view(guest);

        app.config.removeUser(guest.id);
        assert.equal(mine.botId, app.workerBindings().namedChildren![String(stemChild)]!.bot);
        assert.equal(mine.botName, "Dev Coordinator");
        assert.equal(mine.agent, mine.botName);
        assert.equal(mine.memory, "read");
        assert.equal(shared.name, "stem-coord");
        assert.equal(shared.agent ?? shared.botId ?? shared.botName ?? shared.memory, undefined);
        const board = app.subagents().find((row) => row.conversationId === stemChild)!;

        assert.equal(board.name, "stem-coord");
        assert.doesNotMatch(JSON.stringify(board), /Dev Coordinator|botId|memory/);

        assert.match(
            (await app.harness.snapshot(AgentDoc, stemChild, context))?.instructions ?? "",
            /COORD_STEM_RULE/,
        );
        await until(() => !app.isBusy(caller) && !app.isBusy(stemChild), "stem settled");
    } finally {
        rmSync(stemFile, { force: true });
    }
});
