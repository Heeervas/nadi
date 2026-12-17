import {
    type App,
    context,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { type ConversationId, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { DelegationsDoc } from "../../../../src/server/nadi/bots/coordination/delegations.ts";
import { HeldDoc, IntercomDoc } from "../../../../src/server/storage/docs.ts";
import { BotMailRelayDoc } from "../../../../src/server/nadi/bots/coordination/intercom.ts";
import { turnFacts } from "../../../../src/server/nadi/tools/turn-origin.ts";
import { requestFor } from "../../../../src/server/sessions/submissions/requests.ts";

const done = () => fauxAssistantMessage([fauxText("Finished.")]);
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
const delegate = (action: string, args = {}) => call("bot_delegate", { action, ...args });
const PEERS = "Your live tasks and teammates (peer IDs):\n";
const handoff = (profile: string) => ({
    profile,
    chat: "new",
    brief: `task-for-${profile}`,
    reason: "Check the sample.",
});

// Only the provider is scripted: each step below drives the next real generation in a worker's chat.
class Worker {
    current?: { text: string; answer: (message: ReturnType<typeof done>) => void };
    receive(text: string) {
        return new Promise<ReturnType<typeof done>>((answer) => {
            this.current = { text, answer };
        });
    }
    answer(message: ReturnType<typeof done>) {
        assert.ok(this.current, "worker is generating");
        this.current.answer(message);
        this.current = undefined;
    }
    async next() {
        await until(() => !!this.current, "worker's next model request");

        return this.current!.text;
    }
}

function workerModel(alice: Worker, bob: Worker, closed: () => boolean) {
    return scriptedModel(
        (request) => {
            const { text } = lastText(request as never);

            if (text.includes("Start two workers") && !text.startsWith("Result of request")) {
                return fauxAssistantMessage(
                    ["Alice", "Bob"].map((name) => fauxToolCall("bot_delegate", handoff(name))),
                    { stopReason: "toolUse" },
                );
            }

            if (text.startsWith("[delegation]")) {
                return delegate("list");
            }

            const owned = /OWNER_CALL (\{.*\}) END/.exec(text)?.[1];

            if (owned !== undefined) {
                return call("bot_delegate", JSON.parse(owned));
            }

            const delegated = /OWNER_DELEGATE (\{.*\}) END/.exec(text)?.[1];

            if (delegated !== undefined) {
                return call("bot_delegate", JSON.parse(delegated));
            }

            const inputs = request.messages.filter((m) => m.role === "user");
            const first = JSON.stringify(inputs[0]);

            if (!closed() && first.includes("delegated-task")) {
                if (first.includes("task-for-Alice")) {
                    return alice.receive(text);
                }

                if (first.includes("task-for-Bob")) {
                    return bob.receive(text);
                }
            }

            return done();
        },
        { pace: false },
    );
}

async function team(t: TestContext, group?: "member" | "outsider") {
    let closed = false;
    let offset = 0;
    const alice = new Worker();
    const bob = new Worker();
    const model = workerModel(alice, bob, () => closed);
    const app = await openApp(model, join(root, t.name), () => Date.now() + offset, {
        mainBot: true,
    });

    t.after(async () => {
        closed = true;

        for (const worker of [alice, bob]) {
            if (worker.current) {
                worker.answer(done());
            }
        }

        await app.close();
    });
    const pick = { provider: "faux", modelId: "faux-1" };

    app.config.lastModel = { ...pick, thinkingLevel: "off" };
    const main = app.sessionTools.mainBotSession()!;

    await app.commands.configure(main, owner(app), { model: pick });

    for (const name of ["Alice", "Bob", "Leaf"]) {
        const { id } = await app.bots.create(owner(app), { name, kind: "host", folder: work });

        if (name === "Alice") {
            await app.toolPolicies.save(owner(app), id, { delegates: ["Leaf"] });
        }
    }

    if (group !== undefined) {
        const members = app.bots
            .list()
            .filter(
                ({ bot }) =>
                    bot.main || bot.name === "Alice" || (group === "member" && bot.name === "Bob"),
            );
        const room = await app.groups.create(owner(app), {
            name: "Peers",
            members: members.map(({ bot }) => bot.id),
        });

        await app.groups.send(owner(app), room.id, {
            text: `@${app.bots.of(main)!.name} Start two workers`,
        });
    } else {
        await app.commands.submit(main, owner(app), {
            text: "Start two workers",
            requestId: "start",
        });
    }

    await Promise.all([alice.next(), bob.next()]);
    const receipts = async () => (await app.harness.snapshot(DelegationsDoc, context))!.items;
    const admitted = Object.entries(await receipts());
    const [self, source] = admitted.find(([, r]) => r.route.name === "Alice")!;
    const [peer, target] = admitted.find(([, r]) => r.route.name === "Bob")!;
    const facts = (id: ConversationId) =>
        app.harness.commit(async (tx) => {
            const run = (await tx.doc(LiveDoc, id)).run!;

            return turnFacts(app, tx, id, run.taskId, "generation");
        }, context);

    function passDeadline() {
        offset += 120_001;
        app.harness.resume();
    }

    return { app, alice, bob, self, source, peer, target, facts, receipts, passDeadline };
}

type Team = Awaited<ReturnType<typeof team>>;

async function launchGroup(app: App) {
    const me = owner(app);
    const pick = { provider: "faux", modelId: "faux-1" };
    const main = app.sessionTools.mainBotSession()!;

    app.config.lastModel = { ...pick, thinkingLevel: "off" };
    await app.commands.configure(main, me, { model: pick });
    const lead = app.bots.of(main)!.id;
    const other = await app.bots.create(me, { name: "Other", kind: "host", folder: work });
    const third = await app.bots.create(me, { name: "Third", kind: "host", folder: work });
    const members = [lead, other.bot.id, third.bot.id];
    const group = await app.groups.create(me, { name: "Launch", members });

    await app.bots.create(me, { name: "Builder", kind: "host", folder: work }, undefined, {
        tools: ["read", "request_capability"],
    });

    return { me, main, lead, members, group };
}

// One coordinator, one non-member. Keep the worker in flight while the Group finishes a round.
async function groupJob(t: TestContext) {
    const worker = new Worker();
    const returns: string[] = [];
    let replies: ReturnType<typeof done>[] = [];
    let result = "";
    let finished = false;
    const model = scriptedModel(
        (request) => {
            const { role, text } = lastText(request as never);
            const first = request.messages.find((m) => m.role === "user");

            if (!finished && JSON.stringify(first)?.includes("kind=delegated-task")) {
                return worker.receive(JSON.stringify(request.messages));
            }

            if (role === "toolResult") {
                result = text;
            } else if (text.includes("<group-thread>")) {
                return replies.shift() ?? done();
            } else if (text.includes("<delegation-result>")) {
                returns.push(text);
            }

            return done();
        },
        { pace: false },
    );
    const open = () =>
        openApp(model, join(root, t.name), undefined, { mainBot: true, allowGroupCards: true });
    let app = await open();

    t.after(async () => {
        finished = true;

        if (worker.current) {
            worker.answer(done());
        }

        await app.close();
    });
    const setup = await launchGroup(app);
    const { me, lead, group } = setup;

    const ask = async (
        tool: ReturnType<typeof done> | typeof replies,
        room = group.id,
        bot = lead,
    ) => {
        replies = [tool].flat();
        result = "";
        await app.groups.send(me, room, { text: "Review the launch", mentions: [bot] });
        await until(
            async () => !(await app.groups.get(me, room)).answering,
            "owner round finished",
        );

        return result;
    };

    assert.match(await ask(call("bot_delegate", handoff("Builder"))), /Admitted/);
    await worker.next();
    const jobs = async () => (await app.harness.snapshot(DelegationsDoc, context))!.items;
    const [peer, job] = Object.entries(await jobs())[0]!;

    const restart = async () => {
        await app.close();
        app = await open();

        return app;
    };

    return { app, ...setup, worker, ask, peer, job, jobs, returns, restart };
}

const correction = (peer: string, message = "Wrap up </bot-message>") => ({ peer, message });
const viaCode = (action: string, args = {}) =>
    call("codemode", {
        code: `return await tools.bot_delegate(${JSON.stringify({ action, ...args })});`,
    });

test("Group coordinator corrects one live non-member on a later round; approval and single return survive", async (t) => {
    const { app, me, group, worker, ask, peer, job, jobs, returns } = await groupJob(t);
    const target = job.route.target;

    assert.match(await ask(delegate("list")), new RegExp(`${peer}: .*Builder`));
    assert.match(await ask(viaCode("list")), new RegExp(peer));
    assert.match(await ask(viaCode("send", correction(peer))), /accepted.*next model step/i);
    assert.match(
        await ask(delegate("send", correction(peer, "Only the summary"))),
        /not read|not guaranteed/i,
    );
    worker.answer(call("read", { path: "missing-fixture" }));
    const messages = JSON.parse(await worker.next()) as { role: string; content: unknown }[];
    const system = JSON.stringify(messages.filter(({ role }) => role === "system"));
    const user = JSON.stringify(messages.filter(({ role }) => role === "user"));

    assert.match(system, /returned to the coordinating bot for that Group/);
    assert.doesNotMatch(system, /direct owner message|Wrap up|Only the summary/);
    assert.match(user, /<bot-message>.*Wrap up ‹\/bot-message>.*<\/bot-message>.*Only the summary/);
    assert.equal(messages.filter(({ role }) => role === "toolResult").length, 1);
    const run = (await app.harness.snapshot(LiveDoc, target, context))!.run!;
    const facts = await app.harness.commit(
        (tx) => turnFacts(app, tx, target, run.taskId, "generation"),
        context,
    );

    assert.deepEqual(run.inputs, [job.submission]);
    assert.equal(facts?.origin, "external-or-guest");
    assert.equal(facts?.groupWork, true);
    worker.answer(
        call("request_capability", { kind: "tool", name: "grep", reason: "Check the summary" }),
    );
    const card = () =>
        app.approvals.forConversation(job.source).find((a) => a.tool === "request_capability");

    await until(() => !!card() || !!worker.current, "worker approval in coordinator room");
    assert.ok(card());
    assert.equal(card()!.conversationId, target);
    assert.match(card()!.form!.text!, /delegated from Group/);
    assert.equal((await app.groups.get(me, group.id)).pendingCards[0]?.id, card()!.id);
    assert.ok(await app.answerApproval(card()!.id, false, me, false));
    await worker.next();
    worker.answer(done());
    await until(() => returns.length > 0, "single result returned to coordinator");
    assert.match(returns[0]!, /Completed.*<delegation-result>\s+Finished\./s);
    assert.equal(await ask(delegate("list")), `${PEERS}No live teammates.`);
    assert.equal(returns.length, 1);
    assert.deepEqual(Object.keys(await jobs()), [peer]);
});

test("Group correction checks the sending room, actor, receipt and join history", async (t) => {
    const { app, me, group, worker, members, ask, peer, job } = await groupJob(t);
    const another = await app.groups.create(me, { name: "Another", members });
    const send = () => delegate("send", correction(peer));

    assert.match(await ask(delegate("list")), /Builder/);
    assert.match(await ask(send(), another.id), /Not a live Group task/);
    assert.match(await ask(send(), group.id, members[1]), /Not a live Group task/);
    const hop = fauxAssistantMessage([fauxText("@Om please relay this")]);

    assert.match(await ask([hop, send()], group.id, members[1]), /Not a live Group task/);
    const outward = fauxAssistantMessage([fauxText("@Other please check")]);

    assert.equal(await ask([outward, hop, delegate("list")]), `${PEERS}No live teammates.`);
    assert.match(await ask([outward, hop, send()]), /Not a live Group task/);
    assert.match(
        await ask([outward, hop, viaCode("send", correction(peer))]),
        /Not a live Group task/,
    );
    assert.match(await ask(delegate("send", correction("Builder"))), /Not a live Group task/);
    assert.match(await ask(delegate("ask", correction(peer))), /Not a live teammate/);
    assert.match(
        await ask(viaCode("send", { to: "Builder", message: "Wrap up" })),
        /leave this group/,
    );
    assert.match(await ask(send()), /accepted/);
    const other = members[2]!;

    await app.groups.removeMember(me, group.id, other);
    await app.groups.addMember(me, group.id, { botId: other, history: "from_here" });
    assert.equal(await ask(delegate("list")), `${PEERS}No live teammates.`);
    assert.match(await ask(send()), /Not a live Group task/);
    worker.answer(call("read", { path: "missing-fixture" }));
    assert.doesNotMatch(await worker.next(), /Wrap up/);
    assert.equal(
        (await app.harness.snapshot(InboxDoc, job.route.target, context))!.items.length,
        0,
    );
});

test("A Group result wake cannot see the coordinator's other running task", async (t) => {
    const { app, alice, source } = await team(t, "outsider");

    alice.answer(done());
    const lookup = async () =>
        (await app.transcripts.allEntries(source.source, true)).find(
            (entry) =>
                entry.kind === "toolResult" &&
                entry.name === "bot_delegate" &&
                entry.text.includes("peer IDs"),
        );

    await until(async () => !!(await lookup()), "list on the result wake");
    const result = await lookup();

    assert.equal(result?.kind === "toolResult" && result.text, `${PEERS}No live teammates.`);
});

test("Replay counts once; a mail revocation between dispatch and admission stops a correction", async (t) => {
    const { app, me, main, worker, ask, peer } = await groupJob(t);
    const tool = app.bots.delegations.extension.tools!.find(
        (tool) => tool.name === "bot_delegate",
    )!;
    const execute = tool.execute.bind(tool);

    assert.match(
        await ask(delegate("send", correction(peer, "x".repeat(8001)))),
        /8000 characters total/,
    );
    const replay = t.mock.method(tool, "execute", async (...args: Parameters<typeof execute>) => {
        await execute(...args);

        return execute(...args);
    });

    assert.match(await ask(delegate("send", correction(peer))), /already accepted/);
    replay.mock.restore();
    const pairs = (await app.harness.snapshot(BotMailRelayDoc, context))!.pairs;

    assert.deepEqual(Object.values(pairs), [1]);
    worker.answer(call("read", { path: "missing-fixture" }));
    assert.equal((await worker.next()).match(/Wrap up/g)?.length, 1);
    t.mock.method(tool, "execute", async (...args: Parameters<typeof execute>) => {
        await app.toolPolicies.save(me, main, { system: { mail: false } });

        return execute(...args);
    });
    assert.match(await ask(delegate("send", correction(peer, "Revoked"))), /Not a live Group task/);
    worker.answer(call("read", { path: "another-fixture" }));
    assert.doesNotMatch(await worker.next(), /Wrap up|Revoked/);
});

test("An outside input mixed into the worker run cannot receive a Group correction", async (t) => {
    const { app, me, worker, ask, peer, job } = await groupJob(t);

    assert.match(await ask(delegate("send", correction(peer))), /accepted/);
    await app.commands.submit(
        job.route.target,
        me,
        { text: "Webhook data", requestId: "hook-intercom-mixed", mode: "steer" },
        "webhook Sample",
    );
    worker.answer(call("read", { path: "missing-fixture" }));
    const request = await worker.next();

    assert.match(request, /Webhook data/);
    assert.doesNotMatch(request, /Wrap up/);
    assert.equal(await ask(delegate("list")), `${PEERS}No live teammates.`);
});

for (const end of ["Stop", "failure", "final answer"]) {
    test(`Group correction without another step: ${end} leaves no follow-up after restart`, async (t) => {
        const { app, me, worker, ask, peer, job, restart } = await groupJob(t);
        const target = job.route.target;

        assert.match(await ask(delegate("send", correction(peer))), /accepted/);

        if (end === "Stop") {
            await app.commands.abort(target, me);
        }

        worker.answer(
            end === "failure"
                ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "worker failed" })
                : done(),
        );
        await until(() => !app.isBusy(target), "worker ended without another step");
        const status = await (await app.harness.submission(job.submission!, context))!.status(
            context,
        );

        assert.equal(status.status, end === "final answer" ? "done" : "unanswered");
        assert.equal((await app.harness.snapshot(InboxDoc, target, context))!.items.length, 0);
        assert.deepEqual((await app.harness.snapshot(HeldDoc, target, context))?.items ?? [], []);
        assert.match(await ask(delegate("send", correction(peer))), /Not a live Group task/);
        const reopened = await restart();

        await reopened.commands.submit(target, owner(reopened), {
            text: "Unrelated task",
            requestId: "next",
        });
        const request = await worker.next();

        assert.match(request, /Unrelated task/);
        assert.doesNotMatch(request, /Wrap up/);
    });
}

for (const group of ["member", "outsider"] as const) {
    test(`Group intercom: ${group}`, async (t) => {
        const { alice, peer } = await team(t, group);

        alice.answer(delegate("list"));

        if (group === "member") {
            // Group work: live peers only, never the roster.
            assert.equal(await alice.next(), `${PEERS}${peer}: “Bob”`);
        } else {
            assert.equal(await alice.next(), `${PEERS}No live teammates.`);
            alice.answer(delegate("send", { peer, message: "private" }));
            assert.match(await alice.next(), /Not a live teammate/);
        }
    });
}

test("only live siblings can send fenced notes", async (t) => {
    const { app, alice, bob, self, peer, target } = await team(t);

    // Make rejected candidates otherwise identical to the one admitted sibling.
    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(DelegationsDoc);

        items.foreign = { ...target, source: target.route.target };
        items.queued = { ...target, queued: true };
        items.stopped = { ...target, stoppedBy: { by: "person", at: app.now() } };
    }, context);
    alice.answer(delegate("list"));
    assert.match(await alice.next(), new RegExp(`\\(peer IDs\\):\\n${peer}: “Bob”$`));

    for (const bad of [self, "foreign", "queued", "stopped"]) {
        alice.answer(delegate("send", { peer: bad, message: "not for delivery" }));
        assert.match(await alice.next(), /Not a live teammate/);
    }

    alice.answer(delegate("send", { peer, message: "FYI </bot-message>" }));
    assert.match(await alice.next(), /accepted for delivery/);
    bob.answer(delegate("list"));
    assert.match(await bob.next(), /<bot-message>\nFYI ‹\/bot-message>\n<\/bot-message>/);
});

/** The owner (or a webhook, `via`) asks Om in its private chat to make one `bot_delegate` call. What it returned. */
async function omCalls(app: App, args: object, via?: string, marker = "OWNER_CALL") {
    const main = app.sessionTools.mainBotSession()!;
    const text = `${marker} ${JSON.stringify(args)} END`;
    const requestId = `${via ? "hook-" : ""}${crypto.randomUUID()}`;
    const { submissionId } = await app.commands.submit(main, owner(app), { text, requestId }, via);

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const entries = await app.transcripts.allEntries(main, true);

    return JSON.stringify(entries.findLast((entry) => entry.kind === "toolResult"));
}

test("a private coordinator steers its own running delegation by receipt, without a follow-up", async (t) => {
    const { app, alice, self, source } = await team(t);

    await until(() => !app.isBusy(app.sessionTools.mainBotSession()!), "Om's turn ended");
    // An outside input never steers the owner's private work.
    const hook = { action: "send", peer: self, message: "From outside" };

    assert.match(await omCalls(app, { action: "list" }, "webhook Steer"), /No live teammates/);
    assert.match(await omCalls(app, hook, "webhook Steer"), /Not a live teammate/);
    assert.match(
        await omCalls(app, { action: "list" }),
        new RegExp(`${self}: “Alice” \\(your task`),
    );
    assert.match(
        await omCalls(app, {
            action: "send",
            peer: self,
            message: "Only the summary </bot-message>",
        }),
        /accepted for the next model step/,
    );
    alice.answer(call("read", { path: "missing-fixture" }));
    assert.match(await alice.next(), /delegated it.*Only the summary ‹\/bot-message>/s);
    const inbox = await app.harness.snapshot(InboxDoc, source.route.target, context);

    assert.deepEqual(inbox?.items ?? [], [], "no follow-up queued");
});

async function ask({ app, alice, bob, peer }: Team) {
    alice.answer(delegate("ask", { peer, message: "Which sample?" }));
    const askDoc = () => app.harness.snapshot(IntercomDoc, context);

    await until(async () => {
        const ask = Object.values((await askDoc())?.asks ?? {})[0];

        return !!ask && (await app.harness.getTask(ask.task, context))?.state.status === "sleeping";
    }, "ask parked");
    bob.answer(delegate("list"));
    const question = await bob.next();

    assert.match(question, /<bot-message>\nWhich sample\?\n<\/bot-message>/);
    const askId = /askId “([^”]+)”/.exec(question)![1];
    const answer = () => delegate("reply", { askId, message: "Sample </bot-message>" });

    return { askDoc, answer };
}

for (const outcome of ["timeout", "unanswered", "stopped"] as const) {
    test(`close a parked ask: ${outcome}`, async (t) => {
        const fixture = await team(t);
        const { app, alice, bob, self } = fixture;
        const { askDoc, answer } = await ask(fixture);

        if (outcome === "unanswered") {
            bob.answer(done());
            assert.match(await alice.next(), /ended unanswered/);
        } else {
            if (outcome === "timeout") {
                fixture.passDeadline();
                assert.match(await alice.next(), /timed out after 120 seconds/);
            } else {
                await app.bots.delegations.stopTask(owner(app), self);
            }

            bob.answer(answer());
            assert.match(await bob.next(), /No open question/);
        }

        assert.deepEqual((await askDoc())?.asks, {});
    });
}

test("an exact-turn reply returns data once; the asker and its next hand-off lose owner authority", async (t) => {
    const fixture = await team(t);
    const { app, alice, bob, source, target, receipts, facts } = fixture;

    assert.equal((await facts(source.route.target))?.origin, "owner-delegated");
    const { askDoc, answer } = await ask(fixture);

    // Bob receives an external steer before answering. His tool result must carry that ceiling back.
    await app.commands.submit(
        target.route.target,
        owner(app),
        { text: "Sample data", requestId: "hook-intercom-sample", mode: "steer" },
        "webhook Sample",
    );
    bob.answer(delegate("list"));
    assert.match(await bob.next(), /Sample data/);
    bob.answer(answer());
    assert.match(await bob.next(), /Reply accepted/);
    assert.match(await alice.next(), /<bot-message>\nSample ‹\/bot-message>\n<\/bot-message>/);
    const afterReply = await facts(source.route.target);

    assert.equal(afterReply?.origin, "external-or-guest");
    assert.equal(afterReply?.automation, false);
    alice.answer(call("bot_delegate", handoff("Leaf")));
    await until(
        async () =>
            Object.values(await receipts()).some(
                (r) => r.route.name === "Leaf" && r.unverifiedBatch && r.externalRelay,
            ),
        "next delegation keeps its reduced trust",
    );
    bob.answer(answer());
    assert.match(await bob.next(), /No open question|already answered/);
    assert.deepEqual((await askDoc())?.asks, {});
});

test("a mail-only teammate asks with peer-only bot_delegate and gets the reply", async (t) => {
    const { alice, bob, self } = await team(t);

    bob.answer(delegate("ask", { peer: self, message: "Which folder?" }));
    alice.answer(delegate("list"));
    const askId = /askId “([^”]+)”/.exec(await alice.next())![1];

    alice.answer(delegate("reply", { askId, message: "The work folder" }));
    assert.match(await alice.next(), /Reply accepted/);
    assert.match(await bob.next(), /Peer reply \(data only\):\n<bot-message>\nThe work folder/);
});

test("a mail-only teammate answers with peer-only bot_delegate; GPT blanks are absent", async (t) => {
    const fixture = await team(t);
    const { app, alice, bob, self, peer, source, target } = fixture;

    const offered = async (id: ConversationId) => {
        const { taskId } = (await app.harness.snapshot(LiveDoc, id, context))!.run!;
        const turn = await app.toolPolicies.inspectTurnTools(
            id,
            taskId,
            "generation",
            ["bot_delegate"],
            context,
        );

        return turn.allowed("bot_delegate");
    };

    // Alice delegates; Bob has bot mail only, and is offered bot_delegate inside his hand-off alone.
    assert.deepEqual(
        await Promise.all([offered(source.route.target), offered(target.route.target)]),
        [true, true],
    );
    assert.equal(
        await app.bots.delegations.offeredIn(
            target.route.target,
            "other-turn" as never,
            "generation",
        ),
        false,
    );
    const blanks = { brief: "", mode: null, refs: [], askId: null, to: "", id: {}, query: "" };

    // Peer-only: live peers, never the roster; nothing that starts, reads or stops work; no direct mail.
    bob.answer(delegate("list", blanks));
    const peers = await bob.next();

    assert.match(
        peers,
        new RegExp(`^Your live tasks and teammates \\(peer IDs\\):\\n${self}: “Alice”$`),
    );

    for (const refused of [
        delegate("start", handoff("Leaf")),
        delegate("status", { id: peer }),
        delegate("read", { id: peer }),
        delegate("stop", { id: peer }),
        delegate("list", { profile: "Leaf" }),
        delegate("list", { query: "sample" }),
    ]) {
        bob.answer(refused);
        assert.match(await bob.next(), /With bot mail only/);
    }

    for (const legacy of [
        call("bot_delegate", handoff("Leaf")),
        call("bot_delegate", { id: peer }),
    ]) {
        bob.answer(legacy);
        assert.match(await bob.next(), /Delegation is off/);
    }

    bob.answer(delegate("send", { to: "Alice", message: "hi" }));
    assert.match(await bob.next(), /Direct intercom is off/);

    alice.answer(delegate("list", blanks));
    // Alice's roster is her Can delegate to list (Leaf); Bob is a live peer, not a direct-mail recipient.
    assert.match(
        await alice.next(),
        new RegExp(`^Bots:\\n- Leaf:[^\\n]*\\n\\n.*peer IDs\\):\\n${peer}: “Bob”$`, "s"),
    );
    alice.answer(delegate("ask", { ...blanks, peer, message: "Which sample?" }));
    bob.answer(delegate("list"));
    const question = await bob.next();

    assert.match(question, /Answer with action reply, askId “[^”]+” \(bot_delegate\)/);
    const askId = /askId “([^”]+)”/.exec(question)![1];

    bob.answer(delegate("reply", { askId, message: "Sample B" }));
    assert.match(await bob.next(), /Reply accepted/);
    assert.match(await alice.next(), /Peer reply \(data only\):\n<bot-message>\nSample B/);
});

test("a mail-only teammate lists and replies through Codemode; start, titles and direct mail stay refused", async (t) => {
    const { alice, bob, self, peer } = await team(t);

    bob.answer(viaCode("list"));
    assert.match(await bob.next(), new RegExp(`${self}: “Alice”`));

    for (const [refused, why] of [
        [viaCode("start", handoff("Leaf")), /With bot mail only/],
        [viaCode("list", { profile: "Leaf" }), /With bot mail only/],
        [viaCode("send", { to: "Alice", message: "hi" }), /Direct intercom is off/],
    ] as const) {
        bob.answer(refused);
        assert.match(await bob.next(), why);
    }

    alice.answer(delegate("ask", { peer, message: "Which sample?" }));
    bob.answer(delegate("list"));
    const askId = /askId “([^”]+)”/.exec(await bob.next())![1];

    bob.answer(viaCode("reply", { askId, message: "Sample C" }));
    assert.match(await bob.next(), /Reply accepted/);
    assert.match(await alice.next(), /Peer reply \(data only\):\n<bot-message>\nSample C/);
});

test("Om's bot_brief stays in private chats: a Group room or Group work gets no roster or private reply", async (t) => {
    const SECRET = "PRIVATE-SENTINEL-7Q";
    const results: string[] = [];
    const model = scriptedModel(
        (request) => {
            const { role, text } = lastText(request as never);

            if (role === "toolResult") {
                results.push(text);
            } else if (text.includes("PLANT")) {
                return fauxAssistantMessage([fauxText(SECRET)]);
            } else if (text.includes("BRIEF") || text.includes("<group-thread>")) {
                return call("bot_brief", {});
            }

            return done();
        },
        { pace: false },
    );
    const app = await openApp(model, join(root, t.name), undefined, { mainBot: true });

    t.after(() => app.close());
    const { me, main, lead, members, group } = await launchGroup(app);
    const other = app.bots.list().find(({ bot }) => bot.name === "Other")!.conversationId;
    let turns = 0;

    const turn = async (id: ConversationId, text: string, requestId = `turn-${++turns}`) => {
        await app.commands.submit(id, me, { text, requestId });
        await until(() => !app.isBusy(id), "turn ended");

        return results.at(-1) ?? "";
    };

    await turn(other, "PLANT");
    // Positive control: in Om's private chat, the brief carries Other's private reply.
    assert.match(await turn(main, "BRIEF"), new RegExp(SECRET));
    results.length = 0;
    await app.groups.send(me, group.id, { text: "Review the launch", mentions: [lead] });
    await until(async () => !(await app.groups.get(me, group.id)).answering, "room answered");
    assert.match(results.join("\n"), /bot_brief works only in a private chat/);
    assert.doesNotMatch(results.join("\n"), new RegExp(`${SECRET}|Other \\(`));

    // Group work seeded on Om's chat, run by a routine: an owner's own message there would make it private again.
    await app.harness.commit(async (tx) => {
        const data = await tx.doc(DelegationsDoc);

        data.chats = {
            ...data.chats,
            [String(main)]: {
                source: Number(main),
                group: { groupId: group.id, messageId: "m1", originRoom: 1, members },
            },
        };
    }, context);
    results.length = 0;
    const work = await turn(main, "BRIEF", "schedule-1-brief");

    assert.match(work, /bot_brief works only in a private chat/);
    assert.doesNotMatch(work, new RegExp(SECRET));
});

test("bot mail switched off mid-task refuses a teammate's send at once", async (t) => {
    const { app, bob, self } = await team(t);
    const bobBot = app.bots.list().find(({ bot }) => bot.name === "Bob")!.conversationId;

    await app.toolPolicies.save(owner(app), bobBot, { system: { mail: false } });
    bob.answer(delegate("send", { peer: self, message: "still there?" }));
    assert.match(await bob.next(), /blocked: bot_delegate is off in this bot's tool list/);
});

test("bot_delegate in a Group: own tasks by receipt only, no direct mail, no private chat titles", async (t) => {
    const { ask, peer } = await groupJob(t);

    assert.match(await ask(delegate("list")), new RegExp(`${peer}: .*Builder.*your task`));
    assert.match(await ask(delegate("list", { profile: "Builder" })), /starts in a new chat/);
    assert.match(
        await ask(delegate("send", { to: "Builder", message: "Wrap up" })),
        /leave this group/,
    );
    assert.match(await ask(delegate("send", correction(peer))), /accepted.*next model step/i);
});

test("bot_delegate stop ends this chat's own task only when the owner asks for it now", async (t) => {
    const { app, self, receipts } = await team(t);
    const stop = (id: string, via?: string) =>
        omCalls(app, { action: "stop", id }, via, "OWNER_DELEGATE");

    await until(() => !app.isBusy(app.sessionTools.mainBotSession()!), "Om's turn ended");
    assert.match(await stop(self, "webhook Stop"), /Only the owner stops a task/);
    // An automatic wake in the owner's name (a team report) carries no message they wrote now.
    const main = app.sessionTools.mainBotSession()!;
    const conversation = await app.conversation(main);
    const wake = await app.harness.commit(
        (tx) =>
            conversation.admit(tx, {
                type: "input",
                content: `OWNER_DELEGATE ${JSON.stringify({ action: "stop", id: self })} END`,
                requestId: requestFor(owner(app).id, "owner-team-report:wake-stop"),
            }),
        context,
    );

    await (await app.harness.submission(wake, context))!.wait(context);
    const woke = (await app.transcripts.allEntries(main, true)).findLast(
        (entry) => entry.kind === "toolResult",
    );

    assert.match(JSON.stringify(woke), /Only the owner stops a task/);
    assert.equal((await receipts())[self]?.stoppedBy, undefined);
    assert.match(await stop("delegation-99"), /No such request/);
    assert.match(await stop(self), /stopped, with any work it handed on/);
    assert.equal((await receipts())[self]?.stoppedBy?.by, "person");
});
