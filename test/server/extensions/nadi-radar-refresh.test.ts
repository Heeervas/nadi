import * as fx from "../../helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { RadarDoc } from "../../../src/server/extensions/nadi-radar.ts";
import { upsertCard } from "../../../src/server/extensions/nadi-radar/cards.ts";
import { refreshTarget, updateCards } from "../../../src/server/extensions/nadi-radar/refresh.ts";
import { createHandler } from "../../../src/server/http.ts";
import { ChatDoc } from "../../../src/server/storage/docs.ts";
import { AttentionDoc } from "../../../src/server/triggers/attention-doc.ts";
import { parseDecision } from "../../../src/server/triggers/routine-program.ts";

after(fx.cleanUp);

const blocks = [
    { type: "checklist" as const, items: [{ id: "ship", label: "Ship", done: false }] },
];
const card = {
    title: "Updated",
    data: { rows: 2 },
    blocks: [{ type: "header", title: "Ready" }, ...blocks],
};
const skip = { kind: "skip", reason: "checked", card };

test("skip.card only accepts bounded Radar content and never an action plan", () => {
    assert.deepEqual(parseDecision(JSON.stringify(skip)), skip);

    for (const change of [
        { card: { ...card, pin: true } },
        { card: { blocks: [{ type: "checklist", items: [] }] } },
        { card: { data: { text: "ü".repeat(16_384) } } },
        { actions: ["save"], operation: "one" },
    ]) {
        assert.equal(parseDecision(JSON.stringify({ ...skip, ...change })).kind, "error");
    }
});

test("refresh keeps colons in the card id", () => {
    assert.equal(refreshTarget(`schedule-42-program-radar:rc:live:${"a".repeat(64)}`), "rc:live");
});

test("refresh matches repeated item ids by checklist ordinal and moved unique ids by id", () => {
    const item = (id: string, done: boolean) => ({ id, label: id, done });
    const checklist = (...items: ReturnType<typeof item>[]) => ({
        type: "checklist" as const,
        items,
    });
    const { card: before } = upsertCard(
        { cards: {} },
        {
            title: "Lists",
            blocks: [
                checklist(item("1", true), item("moved", true), item("split", true)),
                checklist(item("1", false)),
            ],
        },
        { sessionId: 1 },
        "lists",
        1,
    );

    updateCards(
        [before],
        {
            blocks: [
                { type: "header", title: "New" },
                checklist(item("1", false), item("split", false)),
                checklist(item("1", true), item("moved", false), item("split", false)),
            ],
        },
        2,
    );
    assert.deepEqual(before.blocks.slice(1), [
        checklist(item("1", true), item("split", true)),
        checklist(item("1", false), item("moved", true), item("split", false)),
    ]);
});

async function routes(t: TestContext, app: fx.App, cardId: string) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const { port } = server.address() as { port: number };

    return async (path: string, body: object, key: string = crypto.randomUUID()) => {
        const response = await fetch(
            `http://127.0.0.1:${port}/api/x/nadi-radar/cards/${encodeURIComponent(cardId)}/${path}`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${app.config.ownerToken}`,
                    "x-nadi": "1",
                    "content-type": "application/json",
                    "Idempotency-Key": key,
                    connection: "close",
                },
                body: JSON.stringify(path === "refresh" ? { ...body, idempotencyKey: key } : body),
            },
        );

        return {
            status: response.status,
            json: (await response.json()) as Record<string, unknown>,
        };
    };
}

async function configure(app: fx.App, hasActions: boolean) {
    const user = fx.owner(app);

    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const { id: anchor } = await app.bots.create(user, {
        name: "Radar fixture",
        kind: "host",
        folder: fx.work,
    });

    await app.toolPolicies.save(user, anchor, {
        tools: ["routine", "radar_card", "codemode", ...(hasActions ? ["write"] : [])],
    });
    await fx.loadTools(app, anchor, "routine", "radar_card");
    const submission = fx.say(app, anchor, "configure");

    await fx.until(() => app.approvals.all().length > 0, "program approval");
    await app.answerApproval(app.approvals.all()[0]!.id, true, user, false, { decision: "Allow" });
    await submission;
    const [key, meta] = Object.entries(app.sessionCatalogue()).find(
        ([, m]) => m.routine && !m.routineRun,
    )!;
    const home = Number(key) as ConversationId;
    const id = meta.routine!;

    return { anchor, home, id };
}

async function setup(t: TestContext, decision: object = skip) {
    const write = {
        id: "save",
        tool: "write",
        args: { path: "radar-effect.txt", content: "written" },
    };
    const program = {
        source: `return ${JSON.stringify(decision)};`,
        reads: [],
        ...("actions" in decision ? { actions: [write] } : {}),
    };
    let reply = "";
    const model = fx.scriptedModel((messages) => {
        const { role, text } = fx.lastText(messages);

        if (role === "toolResult") {
            reply = text;
        }

        if (text === "configure") {
            return fauxAssistantMessage(
                [
                    fauxToolCall("routine", {
                        action: "create",
                        bot: "Radar fixture",
                        title: "Refresh",
                        when: "every 1h",
                        program,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.startsWith("card ")) {
            return fauxAssistantMessage([fauxToolCall("radar_card", JSON.parse(text.slice(5)))], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage("Done.");
    });
    const dir = mkdtempSync(join(fx.root, "refresh-"));
    let offset = 0;
    const open = () => fx.openApp(model, dir, () => Date.now() + offset);
    let app = await open();

    t.after(() => app.close());
    const { anchor, home, id } = await configure(app, !!program.actions);

    const create = async (chat: ConversationId, refreshScheduleId = id) => {
        const args = {
            op: "upsert",
            title: "Before",
            blocks,
            data: { rows: 1 },
            refreshScheduleId,
        };

        reply = "";
        await fx.say(app, chat, `card ${JSON.stringify(args)}`);

        return reply;
    };

    const { cardId } = JSON.parse(await create(anchor));
    const read = async () => (await app.harness.snapshot(RadarDoc, fx.context))!.cards[cardId]!;

    return {
        app,
        anchor,
        home,
        id,
        create,
        read,
        post: await routes(t, app, cardId),
        current: async () => (await app.schedules.list(home))[0]!,
        tick: () => {
            offset += 61 * 60_000;
            app.harness.resume();
        },
        restart: async () => {
            await app.close();
            app = await open();

            return routes(t, app, cardId);
        },
    };
}

test("a bot links its setup chat to its own routine home, never another bot's", async (t) => {
    const { app, anchor, home, id, create, read, post, current } = await setup(t);
    const other = await app.bots.create(fx.owner(app), {
        name: "Other",
        kind: "host",
        folder: fx.work,
    });

    await app.toolPolicies.save(fx.owner(app), other.id, { tools: ["radar_card"] });
    assert.match(await create(other.id), /refreshScheduleId/);
    assert.match(await create(anchor, "missing"), /refreshScheduleId/);
    assert.equal(Object.keys((await app.harness.snapshot(RadarDoc, fx.context))!.cards).length, 1);
    assert.notEqual(home, anchor);
    assert.equal((await read()).sessionId, Number(anchor));
    assert.deepEqual((await read()).refreshRef, { home: Number(home), scheduleId: id });
    assert.equal((await post("refresh", {})).json.status, "queued");
    await fx.until(
        async () => (await current()).history?.[0]?.program?.delivery === "silent",
        "refresh",
    );
    assert.equal((await read()).title, card.title);
    assert.equal((await post("action", { action: "mute" })).status, 200);
    assert.deepEqual(Object.keys((await app.harness.snapshot(AttentionDoc, fx.context))!.muted), [
        `${home}:${id}`,
    ]);
});

test("a private botless owner chat can refresh a visible routine", async (t) => {
    const { app, create, current } = await setup(t);
    const chat = await fx.newSession(app);

    await fx.loadTools(app, chat, "radar_card");
    const { cardId } = JSON.parse(await create(chat));
    const post = await routes(t, app, cardId);

    assert.equal((await post("refresh", {})).json.status, "queued");
    await fx.until(async () => !!(await current()).history?.length, "owner refresh");
    assert.equal(
        (await app.harness.snapshot(RadarDoc, fx.context))!.cards[cardId]!.title,
        card.title,
    );
});

test("legacy routine-chat cards mute the routine, not their sourceKey", async (t) => {
    const { app, home, id } = await setup(t);
    const legacy = "rc:legacy";

    await app.harness.commit(async (tx) => {
        upsertCard(
            await tx.doc(RadarDoc),
            { title: "Legacy", sourceKey: "old" },
            { sessionId: Number(home) },
            legacy,
            Date.now(),
        );
    }, fx.context);
    const post = await routes(t, app, legacy);

    assert.equal((await post("action", { action: "mute" })).status, 200);
    assert.deepEqual(Object.keys((await app.harness.snapshot(AttentionDoc, fx.context))!.muted), [
        `${home}:${id}`,
    ]);
});

test("scheduled skip without a remaining card still commits state and tick", async (t) => {
    const state = { cursor: 9 };
    const { app, read, tick, current } = await setup(t, { ...skip, state });
    const { id } = await read();

    await app.harness.commit(async (tx) => {
        delete (await tx.doc(RadarDoc)).cards[id];
    }, fx.context);
    tick();
    await fx.until(async () => !!(await current()).history?.length, "scheduled skip");
    const item = await current();

    assert.equal(item.history![0]!.program?.delivery, "silent");
    assert.deepEqual(item.gateState, state);
    assert.equal(item.gateTicks, 1);
});

test("refresh queues once, settles silently and preserves owner checks across restart and replay", async (t) => {
    const { app, home, post, current, read, restart } = await setup(t);

    const before = await read();
    const chat = await app.harness.snapshot(ChatDoc, home, fx.context);
    const push = t.mock.method(app.alerts, "pushScriptOutput");
    const tab = fx.fakeTab(undefined, fx.owner(app));

    await app.attach(tab.client);
    const release = Promise.withResolvers<void>();
    const wait = app.harness.waitForTask.bind(app.harness);

    t.mock.method(app.harness, "waitForTask", async (...args: Parameters<typeof wait>) => {
        await release.promise;

        return wait(...args);
    });

    try {
        assert.deepEqual((await post("refresh", {}, "first")).json, {
            status: "queued",
            label: "actualizando…",
        });
        assert.deepEqual((await post("refresh", {})).json, {
            status: "running",
            label: "actualizando…",
        });
        assert.deepEqual(await read(), before);
        await post("action", { action: "toggle-check", blockIndex: 0, itemId: "ship" });
        tab.events.length = 0;
    } finally {
        release.resolve();
    }

    await fx.until(() => tab.last("ext")?.event === "card", "card SSE");
    app.detach(tab.client);
    const updated = await read();

    assert.deepEqual(tab.last("ext")?.data, { card: updated });
    assert.equal(updated.rev, before.rev + 2);
    assert.equal(updated.contentUpdatedAt, updated.sourceUpdatedAt);
    assert.ok(updated.contentUpdatedAt! > before.contentUpdatedAt!);
    assert.deepEqual(updated.data, card.data);
    assert.deepEqual(updated.blocks[1], {
        type: "checklist",
        items: [{ id: "ship", label: "Ship", done: true }],
    });
    assert.equal((await current()).history![0]!.program?.delivery, "silent");
    assert.equal((await current()).history![0]!.chat, undefined);
    assert.deepEqual(await app.harness.snapshot(ChatDoc, home, fx.context), chat);
    assert.equal(app.endedAt(home), undefined);
    assert.equal(push.mock.callCount(), 0);
    const replay = await restart();

    assert.equal((await replay("refresh", {}, "first")).json.status, "queued");
    assert.equal((await current()).programAttempt, undefined);
    assert.equal((await current()).history?.length, 1);
    assert.deepEqual(await read(), updated);
});

test("the routine's own due time publishes skip.card without a manual tap", async (t) => {
    const { tick, current, read } = await setup(t);
    const before = await read();

    tick();
    await fx.until(async () => !!(await current()).history?.length, "scheduled card");
    const updated = await read();

    assert.equal(updated.rev, before.rev + 1);
    assert.equal(updated.title, card.title);
    assert.equal((await current()).history![0]!.program?.delivery, "silent");
});

test("paused or unavailable refresh keeps content; only the stored reference drives Core Attention", async (t) => {
    const { app, home, id, post, read, current } = await setup(t);
    const before = await read();

    await app.schedules.setPaused(home, id, true);
    assert.deepEqual((await post("refresh", {})).json, { status: "paused", label: "pausada" });
    assert.equal((await post("refresh", { scheduleId: "override" })).status, 400);
    assert.equal((await current()).programAttempt, undefined);
    assert.deepEqual(await read(), before);
    const source = `${home}:${id}`;
    const attention = () => app.harness.snapshot(AttentionDoc, fx.context);

    await post("action", { action: "mute" });
    assert.ok((await attention())?.muted[source]);
    await post("action", { action: "unmute" });
    assert.equal((await attention())?.muted[source], undefined);
    await post("action", { action: "dismiss" });
    assert.equal((await attention())?.dismissed[source], 1);
    await app.schedules.cancel(home, id);
    assert.equal((await post("refresh", {})).json.status, "unavailable");
    assert.deepEqual((await read()).data, before.data);
});

test("a refresh cannot execute an otherwise authorized write or report to chat", async (t) => {
    const path = join(fx.work, "radar-effect.txt");

    writeFileSync(path, "initial");
    const { app, home, id, post, current, read } = await setup(t, {
        kind: "report",
        reason: "loud",
        text: "No",
        actions: ["save"],
        operation: "one",
    });
    const before = await read();
    const chat = await app.harness.snapshot(ChatDoc, home, fx.context);

    assert.equal((await post("refresh", {})).json.status, "queued");
    await fx.until(async () => !!(await current()).history?.length, "failed refresh");
    assert.equal((await current()).history![0]!.program?.delivery, "failed");
    assert.equal(readFileSync(path, "utf8"), "initial");
    assert.deepEqual(await read(), before);
    assert.deepEqual(await app.harness.snapshot(ChatDoc, home, fx.context), chat);

    // Same grant, same program: a normal run really can perform the write and post a report.
    await app.schedules.runNow(home, id, { owner: true });
    await fx.until(
        async () => !(await current()).programAttempt || !!(await current()).programPlan?.hold,
        "ordinary report",
    );
    assert.equal((await current()).programPlan?.hold, undefined);
    assert.equal((await current()).history![1]!.program?.delivery, "delivered");
    assert.equal(readFileSync(path, "utf8"), "written");
    const reportChat = (await current()).history![1]!.chat as ConversationId;

    await fx.until(() => app.endedAt(reportChat) !== undefined, "ordinary report unread mark");
});
