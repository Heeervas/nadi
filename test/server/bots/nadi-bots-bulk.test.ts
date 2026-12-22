import {
    type App,
    cleanUp,
    context,
    openApp,
    owner,
    root,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { submitProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { TurnsDoc } from "../../../src/server/storage/docs.ts";
import { home } from "../../env.ts";

const model = scriptedModel();

Object.assign(model.getModel("faux-2")!, { reasoning: true });
after(cleanUp);

// Agent-file saves check the file's security attributes.
const needsGetfattr = {
    skip: spawnSync("getfattr", ["--version"]).status !== 0 && "file saves need getfattr",
};

const agents = join(home, ".agents", "agents");
const omFile = join(agents, "om.md");

mkdirSync(agents, { recursive: true });

type Call = (path: string, body?: unknown, token?: string) => Promise<Response>;

async function withApp(name: string, run: (app: App, call: Call) => Promise<void>) {
    const data = join(root, name);

    // Om moves onto its own agent file, as every install has it now.
    await (await openApp(model, data, undefined, { mainBot: true })).close();
    writeFileSync(omFile, `---\nname: Om\nmain: true\nnadiFolder: ${work}\n---\nMain.\n`);
    const app = await openApp(model, data, undefined, {
        mainBot: true,
        hostCutoverUntil: new Date(Date.now() + 60_000).toISOString(),
    });

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/`;
    const call: Call = (path, body, token = app.config.ownerToken) =>
        fetch(base + path, {
            headers: {
                authorization: `Bearer ${token}`,
                "X-Pocket": "1",
                "Content-Type": "application/json",
                connection: "close",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });

    try {
        await run(app, call);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();
        rmSync(omFile);
    }
}

const files: string[] = [];

after(() => files.forEach((path) => rmSync(path, { force: true })));

async function fileBot(app: App, name: string, fields: string) {
    const path = join(agents, `${name}.md`);

    writeFileSync(path, `---\nname: ${name}\nnoidFolder: ${work}\n${fields}\n---\nFixture.\n`);
    files.push(path);
    await app.bots.syncAgentFiles();

    return { path, id: app.bots.list().find(({ bot }) => bot.file === path)!.conversationId };
}

async function save(call: Call, changes: { id: ConversationId; patch: unknown }[]) {
    const response = await call("bots/settings", { changes });
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body));

    return body.outcomes as any[];
}

async function rows(call: Call) {
    const response = await call("bots/settings");

    assert.equal(response.status, 200);

    return (await response.json()).bots as Record<string, any>[];
}

async function pick(app: App, id: ConversationId) {
    const state = await app.agentState(id);

    return [state?.model?.modelId, state?.thinkingLevel, app.sessionMeta(id)?.modelSource];
}

async function freshChat(call: Call, id: ConversationId, requestId: string) {
    const response = await call(`profile-sessions/${id}`, { requestId });
    const body = await response.json();

    assert.equal(response.status, 200, JSON.stringify(body));

    return body.id as ConversationId;
}

test(
    "a Model + Thinking pair moves the file and the main chat; a bad model fails that bot only",
    needsGetfattr,
    async () => {
        await withApp("bulk-pair", async (app, call) => {
            const a = await fileBot(app, "bulk-a", "model: faux/faux-1");
            const b = await fileBot(app, "bulk-b", "model: faux/faux-1");

            // A model picked in the chat is replaced by a Model change.
            await app.commands.configure(a.id, owner(app), {
                model: { provider: "faux", modelId: "faux-1" },
            });
            const bFile = readFileSync(b.path, "utf8");
            // The failing bot comes first: the next one still applies.
            const outcomes = await save(call, [
                { id: b.id, patch: { model: "faux/missing" } },
                { id: a.id, patch: { model: "faux/faux-2", thinking: "high" } },
            ]);
            const [bad, model, thinking] = outcomes;

            assert.deepEqual(
                [model.field, model.status, model.chat, thinking.field, thinking.status],
                ["model", "applied", "followed", "thinking", "applied"],
            );
            assert.deepEqual(model.before, {
                value: "faux/faux-1",
                chat: { model: "faux/faux-1", thinking: "off", source: "override" },
            });
            assert.deepEqual(model.after, {
                value: "faux/faux-2",
                chat: { model: "faux/faux-2", thinking: "high", source: "file" },
            });
            assert.match(
                readFileSync(a.path, "utf8"),
                /^nadi: \{ model: faux\/faux-2, thinking: high \}$/m,
            );
            assert.deepEqual(await pick(app, a.id), ["faux-2", "high", "file"]);
            assert.deepEqual(await pick(app, await freshChat(call, a.id, "pair-fresh")), [
                "faux-2",
                "high",
                "file",
            ]);
            assert.deepEqual([bad.id, bad.status], [Number(b.id), "failed"]);
            assert.match(String(bad.reason), /faux\/missing/);
            assert.equal(readFileSync(b.path, "utf8"), bFile);

            const row = (await rows(call)).find(({ id }) => id === Number(a.id))!;

            assert.deepEqual(row.model, {
                value: "faux/faux-2",
                effective: "faux/faux-2",
                source: "nadi",
            });
            assert.deepEqual(row.thinking.value, "high");
            assert.ok(row.thinking.levels.includes("high"));
            assert.deepEqual(row.locked, {});
        });
    },
);

test(
    "Thinking alone keeps a model picked in the main chat, and follows a chat on the file",
    needsGetfattr,
    async () => {
        await withApp("bulk-thinking", async (app, call) => {
            const own = await fileBot(app, "bulk-own", "model: faux/faux-2");
            const follows = await fileBot(app, "bulk-follows", "model: faux/faux-2");

            await app.commands.configure(own.id, owner(app), {
                model: { provider: "faux", modelId: "faux-1" },
            });
            const [kept, followed] = await save(call, [
                { id: own.id, patch: { thinking: "high" } },
                { id: follows.id, patch: { thinking: "high" } },
            ]);

            assert.deepEqual([kept.status, kept.chat], ["applied", "kept"]);
            assert.deepEqual((await pick(app, own.id)).slice(0, 1), ["faux-1"]);
            assert.equal(app.sessionMeta(own.id)?.modelSource, "override");
            assert.deepEqual([followed.status, followed.chat], ["applied", "followed"]);
            assert.deepEqual(await pick(app, follows.id), ["faux-2", "high", "file"]);
        });
    },
);

test("Om's pick lives in its chat, leaves the global last pick, and seeds Om's new chats", async () => {
    await withApp("bulk-om", async (app, call) => {
        const om = app.sessionTools.mainBotSession()!;
        // A global default that differs from Om's pick.
        const lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

        assert.deepEqual((await pick(app, await freshChat(call, om, "om-before"))).slice(0, 2), [
            "faux-1",
            "off",
        ]);
        const [model, , refused] = await save(call, [
            { id: om, patch: { model: "faux/faux-2", thinking: "high" } },
            { id: om, patch: { model: null } },
        ]);

        assert.deepEqual([model.status, model.chat], ["applied", undefined]);
        assert.deepEqual((model.after as { value: string }).value, "faux/faux-2");
        assert.equal(refused.status, "failed");
        assert.deepEqual(app.config.lastModel, lastModel);
        assert.deepEqual((await pick(app, om)).slice(0, 2), ["faux-2", "high"]);
        const preview = await (await call(`profile-sessions/${om}/preview`)).json();

        assert.deepEqual([preview.model.modelId, preview.thinkingLevel], ["faux-2", "high"]);
        assert.deepEqual(await pick(app, await freshChat(call, om, "om-after")), [
            "faux-2",
            "high",
            "file",
        ]);
        const { id: sent } = await submitProfileSession(app, owner(app), om, {
            attempt: "om-first-send",
            text: "hello",
        });

        assert.deepEqual((await pick(app, sent)).slice(0, 2), ["faux-2", "high"]);
        const row = (await rows(call)).find(({ main }) => main)!;

        assert.deepEqual(row.model, {
            value: "faux/faux-2",
            effective: "faux/faux-2",
            source: "chat",
        });
    });
});

test(
    "delegates All and Nobody keep the previous names; a legacy bot locks its model",
    needsGetfattr,
    async () => {
        await withApp("bulk-delegates", async (app, call) => {
            const bot = await fileBot(app, "bulk-sender", "delegates: [Om]");
            const { id: legacy } = await app.bots.create(owner(app), {
                name: "Legacy",
                kind: "host",
                folder: work,
            });
            const [nobody] = await save(call, [{ id: bot.id, patch: { delegates: "nobody" } }]);

            assert.deepEqual(nobody.before, { mode: "selected", names: ["om"] });
            assert.deepEqual(
                [nobody.status, nobody.after],
                ["applied", { mode: "nobody", names: [] }],
            );
            const [samskara, all] = await save(call, [
                { id: bot.id, patch: { delegates: "all", samskara: false } },
            ]);

            assert.deepEqual([all.status, all.after], ["applied", { mode: "all", names: [] }]);
            assert.match(readFileSync(bot.path, "utf8"), /delegates: all/);
            assert.deepEqual(
                [samskara.field, samskara.status, samskara.after],
                ["samskara", "applied", false],
            );

            // A list goes to two bots through the policy owner; the same set in another order is unchanged.
            const other = await fileBot(app, "bulk-other", "delegates: [om]");
            const list = await save(call, [
                { id: bot.id, patch: { delegates: ["om", "bulk-other"] } },
                { id: other.id, patch: { delegates: ["om", "bulk-sender"] } },
            ]);

            assert.deepEqual(
                list.map((outcome) => [outcome.status, outcome.before.mode, outcome.after.names]),
                [
                    ["applied", "all", ["om", "bulk-other"]],
                    ["applied", "selected", ["om", "bulk-sender"]],
                ],
            );
            assert.match(
                readFileSync(other.path, "utf8"),
                /delegates:\n {2}- om\n {2}- bulk-sender/,
            );
            const [same] = await save(call, [
                { id: other.id, patch: { delegates: ["bulk-sender", "om"] } },
            ]);

            assert.equal(same.status, "unchanged");
            const [twice] = await save(call, [
                { id: other.id, patch: { delegates: ["om", "om", "bulk-sender"] } },
            ]);

            assert.equal(twice.status, "unchanged");

            for (const delegates of ["some", 3, ["om", 3]]) {
                const change = { id: bot.id, patch: { delegates } };

                assert.equal((await call("bots/settings", { changes: [change] })).status, 400);
            }

            const row = (await rows(call)).find(({ id }) => id === Number(legacy))!;

            assert.deepEqual(Object.keys(row.locked), ["model", "thinking"]);
            const [model, speed] = await save(call, [
                { id: legacy, patch: { model: "faux/faux-2", speed: "fast" } },
            ]);

            assert.deepEqual(
                [model.status, speed.status, speed.after],
                ["failed", "applied", "fast"],
            );
        });
    },
);

test("only the unscoped owner, driving the main chat, changes bots", async () => {
    await withApp("bulk-owner", async (app, call) => {
        const om = app.sessionTools.mainBotSession()!;
        const guest = app.config.addUser("Guest", "guest");

        assert.equal((await call("bots/settings", undefined, guest.token)).status, 403);
        assert.equal((await call("bots/settings", { changes: [] }, guest.token)).status, 403);
        assert.equal(
            (await call("bots/settings", { changes: [{ id: om, patch: { nope: 1 } }] })).status,
            400,
        );
        await app.harness.commit(async (tx) => {
            Object.assign(await tx.doc(TurnsDoc, om), {
                on: true,
                driver: guest.user.id,
                asks: [],
            });
        }, context);
        const [refused, proactivity] = await save(call, [
            { id: om, patch: { thinking: "high", proactivity: { pulse: true } } },
        ]);

        assert.deepEqual([refused.status, proactivity.status], ["failed", "failed"]);
        assert.match(String(refused.reason), /Guest is driving/);
        assert.equal(app.sessionMeta(om)?.bot?.proactivity, undefined);
        const [on, nobody] = await save(call, [
            { id: om, patch: { proactivity: { pulse: true }, delegates: "nobody" } },
        ]);

        assert.deepEqual([on.status, on.after], ["applied", { trust: "balanced", pulse: true }]);
        assert.deepEqual(
            [nobody.status, nobody.before, nobody.after],
            ["applied", { mode: "all", names: [] }, { mode: "nobody", names: [] }],
        );
    });
});

test(
    "bulk proactivity.model supports level-only, model-only, combined, unchanged, Om clear, and partial failure",
    needsGetfattr,
    async () => {
        await withApp("bulk-proactivity-model", async (app, call) => {
            const om = app.sessionTools.mainBotSession()!;
            const bot = await fileBot(app, "bulk-pro", "model: faux/faux-1");

            // Combined level + model: one atomic outcome.
            const [combined] = await save(call, [
                {
                    id: bot.id,
                    patch: {
                        proactivity: { pulse: true, trust: "cautious", model: "faux/faux-2" },
                    },
                },
            ]);

            assert.deepEqual(
                [combined.field, combined.status, combined.after],
                [
                    "proactivity",
                    "applied",
                    { trust: "cautious", pulse: true, model: "faux/faux-2" },
                ],
            );

            // Level-only preserves model; model-only preserves level; repeat is unchanged.
            const [levelOnly] = await save(call, [
                { id: bot.id, patch: { proactivity: { pulse: true, trust: "autonomous" } } },
            ]);

            assert.deepEqual(levelOnly.after, {
                trust: "autonomous",
                pulse: true,
                model: "faux/faux-2",
            });
            const [modelOnly] = await save(call, [
                { id: bot.id, patch: { proactivity: { model: "faux/faux-native" } } },
            ]);

            assert.deepEqual(modelOnly.after, {
                trust: "autonomous",
                pulse: true,
                model: "faux/faux-native",
            });
            const [same] = await save(call, [
                { id: bot.id, patch: { proactivity: { model: "faux/faux-native" } } },
            ]);

            assert.equal(same.status, "unchanged");

            // Mixed with Om: set and clear proactivity.model works on both Om and file bot.
            const setBoth = await save(call, [
                { id: om, patch: { proactivity: { model: "faux/faux-2" } } },
                { id: bot.id, patch: { proactivity: { model: "faux/faux-2" } } },
            ]);

            assert.deepEqual(
                setBoth.map((o) => [o.status, o.after.model]),
                [
                    ["applied", "faux/faux-2"],
                    ["applied", "faux/faux-2"],
                ],
            );
            const clearedBoth = await save(call, [
                { id: om, patch: { proactivity: { model: null } } },
                { id: bot.id, patch: { proactivity: { model: null } } },
            ]);

            assert.deepEqual(
                clearedBoth.map((o) => [o.status, "model" in o.after]),
                [
                    ["applied", false],
                    ["applied", false],
                ],
            );
        });
    },
);

test(
    "bulk proactivity thinking and speed support Om clears, explicit normal, and atomic partial failure",
    needsGetfattr,
    async () => {
        await withApp("bulk-proactivity-controls", async (app, call) => {
            const om = app.sessionTools.mainBotSession()!;
            const bot = await fileBot(app, "bulk-ctrl", "model: faux/faux-1");

            const setBoth = await save(call, [
                { id: om, patch: { proactivity: { thinking: "high", speed: "fast" } } },
                { id: bot.id, patch: { proactivity: { thinking: "high", speed: "normal" } } },
            ]);

            assert.deepEqual(
                setBoth.map((o) => [o.status, o.after.thinking, o.after.speed]),
                [
                    ["applied", "high", "fast"],
                    ["applied", "high", "normal"],
                ],
            );
            const cleared = await save(call, [
                { id: om, patch: { proactivity: { thinking: null, speed: null } } },
                { id: bot.id, patch: { proactivity: { thinking: null, speed: null } } },
            ]);

            assert.deepEqual(
                cleared.map((o) => [o.status, "thinking" in o.after, "speed" in o.after]),
                [
                    ["applied", false, false],
                    ["applied", false, false],
                ],
            );

            // Partial atomic failure: valid model + invalid thinking fails only that bot with zero mutation.
            const [bad, ok] = await save(call, [
                {
                    id: bot.id,
                    patch: { proactivity: { model: "faux/faux-2", thinking: "bogus" as never } },
                },
                { id: om, patch: { proactivity: { model: "faux/faux-native", speed: "fast" } } },
            ]);

            assert.deepEqual(
                [
                    bad.status,
                    "model" in (app.sessionMeta(bot.id)?.bot?.proactivity ?? {}),
                    ok.status,
                    ok.after.model,
                    ok.after.speed,
                ],
                ["failed", false, "applied", "faux/faux-native", "fast"],
            );
        });
    },
);
