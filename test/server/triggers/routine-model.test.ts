import {
    cleanUp,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
    type App,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import {
    createAssistantMessageEventStream,
    createProvider,
    type Context,
    type Model,
    type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../src/server/http.ts";
import { effectiveProfileCwd } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import type { ProgramGrant } from "../../../src/server/storage/docs.ts";
import { programPath } from "../../../src/server/triggers/program-config.ts";
import { createRoutine } from "../../../src/server/triggers/routines.ts";

const faux = scriptedModel();
const provider = "routine-recording";
const modelId = "codex/gpt-5.4";
const choice = { model: `${provider}/${modelId}`, thinking: "high", speed: "fast" };
const requests: object[] = [];
let now = Date.UTC(2026, 11, 12, 8);
const startedAt = Date.now();

function record(model: Model<"openai-responses">, input: Context, options?: SimpleStreamOptions) {
    const stream = createAssistantMessageEventStream();
    const raw = { model: model.id, input: lastText(input).text };

    void Promise.resolve(options?.onPayload?.(raw, model)).then((shaped) => {
        requests.push({
            provider: model.provider,
            model: model.id,
            thinking: options?.reasoning,
            tier: ((shaped ?? raw) as { service_tier?: string }).service_tier,
        });
        const message = {
            ...fauxAssistantMessage("Done"),
            provider: model.provider,
            model: model.id,
            api: model.api,
        };

        stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
    });

    return stream;
}

const open = (label: string) =>
    openApp(faux, join(root, label), () => now + (Date.now() - startedAt), {
        configureModels: (models) =>
            models.registerNativeProvider(
                createProvider({
                    id: provider,
                    name: "Synthetic recorder",
                    auth: { apiKey: { name: "Synthetic", resolve: async () => ({ auth: {} }) } },
                    models: [
                        {
                            ...faux.getModel("faux-1")!,
                            id: modelId,
                            provider,
                            api: "openai-responses",
                            reasoning: true,
                        },
                    ],
                    api: { "openai-responses": { stream: record, streamSimple: record } },
                }),
            ),
    });

after(cleanUp);

async function api(app: App) {
    const listen = { host: "127.0.0.1", port: 0 };
    const server = createServer(createHandler({ app, listen, restart: () => {} }));

    server.listen(0, listen.host);
    await once(server, "listening");
    const address = server.address();

    assert.ok(address && typeof address !== "string");

    const send = async (path: string, method = "GET", body?: unknown) => {
        const res = await fetch(`http://${listen.host}:${address.port}${path}`, {
            method,
            body: body === undefined ? undefined : JSON.stringify(body),
            headers: {
                authorization: `Bearer ${app.config.ownerToken}`,
                "X-Pocket": "1",
                connection: "close",
                "content-type": "application/json",
            },
        });

        return { status: res.status, data: await res.json() };
    };

    return { send, close: () => server.close() };
}

const expected = (tier?: string) => ({ provider, model: modelId, thinking: "high", tier });

async function programFixture(app: App, anchor: ConversationId, trigger?: "webhook") {
    const source = trigger
        ? "const kind = event.payload.includes('priority') ? 'wake' : 'report'; return {kind, reason: 'fixture', text: 'summary'};"
        : "return {kind:'wake', reason: event.manual ? 'manual' : 'scheduled', text:'check', state:{a:1}, quietState:{b:1}};";
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    const grant: ProgramGrant = {
        bot: app.sessionMeta(anchor)!.bot!.id,
        ...(trigger ? { trigger } : {}),
        placement: "host",
        cwd: await effectiveProfileCwd(app, anchor),
        anchorCwd: app.cwdOf(anchor),
        revision: 1,
        sourceHash: hash(source),
        reads: [],
    };
    const spec = {
        anchor,
        id: "rp-model-fixture",
        revision: 1,
        version: "fixture-one",
        sourceHash: grant.sourceHash,
        grantHash: hash(JSON.stringify(grant)),
        ...(trigger ? { trigger } : {}),
    };
    const file = join(app.home, ...programPath(spec));

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source, { mode: 0o600 });

    return { spec, grant };
}

async function fixture(label: string) {
    requests.length = 0;
    const app = await open(label);

    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const bot = await app.bots.create(owner(app), {
        name: "Fixture bot",
        instructions: "Work.",
        kind: "host",
        folder: work,
    });
    const body = {
        bot: bot.id,
        when: "every day 9:00",
        text: "Scheduled fixture",
        zone: "UTC",
        attemptId: label,
    };

    return { app, bot, body, http: await api(app) };
}

test("legacy retained routine switches atomically, records manual and due choices, and resets", async () => {
    const label = "legacy-choice";
    let { app, http, body, bot } = await fixture(label);

    try {
        const created = await http.send("/api/routines", "POST", { ...body, keepHome: true });

        assert.equal(created.status, 200);
        const { sessionId: home, schedule } = created.data;
        const path = `/api/c/${home}/schedules/${schedule.id}`;
        const read = async () =>
            (await http.send("/api/routines")).data.cron.find(
                (row: { sessionId: number }) => row.sessionId === home,
            );
        const save = (modelChoice: object | null, perRun?: true) =>
            http.send(path, "PATCH", { modelChoice, perRun });
        const old = await app.agentState(home as ConversationId);
        const retainedDefaults = await interactiveDefaults(app, bot.id, "normal");

        assert.equal((await read()).retainedModel, "faux/faux-1");
        assert.equal(
            (await save({ model: "faux/faux-1", thinking: "off", speed: "fast" }, true)).status,
            400,
        );
        assert.equal(
            (await save({ ...choice, model: `${provider}/unavailable` }, true)).status,
            409,
        );
        assert.equal((await read()).perRun, undefined);
        assert.equal((await read()).modelChoice, undefined);
        assert.equal((await save(choice, true)).status, 200);
        assert.deepEqual((await read()).modelChoice, choice);
        assert.equal((await read()).perRun, true);
        assert.deepEqual(await app.agentState(home as ConversationId), old);
        assert.equal((await http.send(path + "/run", "POST", {})).status, 200);
        await until(() => requests.length === 1, "manual provider request");
        assert.deepEqual(requests[0], expected("priority"));
        assert.equal((await read()).next, schedule.next);
        assert.equal((await save({ ...choice, speed: "normal" })).status, 200);
        http.close();
        await app.close();
        now = schedule.next + 1_000;
        app = await open(label);
        http = await api(app);
        await until(() => requests.length === 2, "due provider request after reopen");
        assert.deepEqual(requests[1], expected());
        app.models.unregisterProvider(provider);
        const refused = await http.send(path + "/run", "POST", {});

        assert.equal(refused.status, 409);
        assert.match(JSON.stringify(refused.data), /unavailable/);
        assert.equal(faux.state.callCount, 0);
        assert.equal((await save(null)).status, 200);
        assert.equal((await http.send(path + "/run", "POST", {})).status, 200);
        await until(() => faux.state.callCount === 1, "original pin after reset");
        assert.equal((await read()).modelChoice, undefined);
        assert.equal(requests.length, 2);
        assert.deepEqual(await app.agentState(home as ConversationId), old);
        retainedDefaults(app);
    } finally {
        http.close();
        await app.close();
    }
});

async function interactiveDefaults(app: App, anchor: ConversationId, botSpeed: "fast" | "normal") {
    const speed = botSpeed === "fast" ? "normal" : "fast";
    const global = { provider, modelId, thinkingLevel: "medium", speed };

    await app.setDefaultModel(owner(app), global);
    await app.bots.saveProfileSpeed(owner(app), anchor, botSpeed);

    return (live: App) => {
        assert.deepEqual(live.config.defaultModel, global);
        assert.equal(live.sessionMeta(anchor)?.bot?.defaultSpeed, botSpeed);
    };
}

test("unchosen and reset program wakes use the original pin without interactive Fast", async (t) => {
    const { app, bot, body, http } = await fixture("program-reset");
    const me = owner(app);

    try {
        const initial = { provider, modelId, thinkingLevel: "high", speed: "fast" };

        await app.setDefaultModel(me, initial);
        const program = await programFixture(app, bot.id);
        const { sessionId, schedule } = await createRoutine(app, me, body, { program });
        const path = `/api/c/${sessionId}/schedules/${schedule.id}`;
        const stored = async () => (await app.schedules.list(sessionId as ConversationId))[0]!;

        const wake = async (label: string, wire: object) => {
            const index = requests.length;

            assert.equal((await http.send(path + "/run", "POST", {})).status, 200);
            await until(() => requests.length === index + 1, label);
            await until(async () => !(await stored()).gatePending, "wake settled");
            assert.deepEqual(requests[index], wire);
            t.diagnostic(label + ": " + JSON.stringify(requests[index]));
        };

        await wake("unchosen", expected());
        assert.deepEqual(app.config.defaultModel, initial);
        assert.equal(app.sessionMeta(bot.id)?.bot?.defaultSpeed, undefined);
        const changed = {
            provider: "faux",
            modelId: "faux-2",
            thinkingLevel: "off",
            speed: "normal",
        };

        await app.setDefaultModel(me, changed);
        await app.bots.saveProfileSpeed(me, bot.id, "fast");
        const modelChoice = { ...choice, thinking: "medium" };

        assert.equal((await http.send(path, "PATCH", { modelChoice })).status, 200);
        await wake("override", { ...expected("priority"), thinking: "medium" });
        assert.equal((await http.send(path, "PATCH", { modelChoice: null })).status, 200);
        await wake("reset", expected());
        assert.deepEqual(app.config.defaultModel, changed);
        assert.equal(app.sessionMeta(bot.id)?.bot?.defaultSpeed, "fast");
    } finally {
        http.close();
        await app.close();
    }
});

test("timed program uses the selected route on manual and due wakes but not Test", async (t) => {
    const label = "timed-choice";
    let { app, bot, body, http } = await fixture(label);

    try {
        const program = await programFixture(app, bot.id);
        const { sessionId, schedule } = await createRoutine(app, owner(app), body, { program });
        const path = `/api/c/${sessionId}/schedules/${schedule.id}`;
        const stored = async () => (await app.schedules.list(sessionId as ConversationId))[0]!;
        const before = faux.state.callCount;
        const save = (speed: string) =>
            http.send(path, "PATCH", { modelChoice: { ...choice, speed } });

        const manualDefaults = await interactiveDefaults(app, bot.id, "fast");

        assert.equal((await save("normal")).status, 200);
        const pad = "x".repeat(80_000);
        const trial = await http.send(path + "/test", "POST", { revision: 1, fixtures: [], pad });

        assert.equal(trial.status, 200);
        assert.deepEqual(
            [trial.data.kind, trial.data.state, trial.data.quietState],
            ["wake", undefined, undefined],
        );
        assert.equal(requests.length, 0);
        assert.equal(faux.state.callCount, before);
        assert.equal((await http.send(path + "/run", "POST", {})).status, 200);
        await until(() => requests.length === 1, "manual program request");
        await until(async () => !(await stored()).gatePending, "manual wake settled");
        const manual = await stored();

        assert.equal(manual.history?.at(-1)?.program?.reason, "manual");
        assert.equal(manual.next, schedule.next);
        assert.deepEqual(requests[0], expected());
        t.diagnostic("manual: " + JSON.stringify(requests[0]));
        manualDefaults(app);
        const scheduledDefaults = await interactiveDefaults(app, bot.id, "normal");

        assert.equal((await save("fast")).status, 200);
        http.close();
        await app.close();
        now = schedule.next + 1_000;
        app = await open(label);
        http = await api(app);
        await until(() => requests.length === 2, "scheduled program request");
        await until(async () => !(await stored()).gatePending, "due wake settled");
        const due = await stored();

        assert.equal(due.history?.length, 2);
        assert.equal(due.history?.at(-1)?.program?.reason, "scheduled");
        assert.deepEqual(requests[1], expected("priority"));
        t.diagnostic("scheduled: " + JSON.stringify(requests[1]));
        scheduledDefaults(app);
        assert.equal(faux.state.callCount, before);
    } finally {
        http.close();
        await app.close();
    }
});

test("existing webhook program overrides only actual wakes, not a deterministic report", async (t) => {
    const { app, bot, body, http } = await fixture("program-choice");

    try {
        const hookDefaults = await interactiveDefaults(app, bot.id, "normal");
        const program = await programFixture(app, bot.id, "webhook");
        const wired = await createRoutine(app, owner(app), body, { program });
        const hook = (await app.hooks.list(owner(app))).find(
            (entry) => entry.target === wired.sessionId,
        )!;
        const patch = `/api/c/${wired.sessionId}/schedules/${wired.schedule.id}`;
        const before = faux.state.callCount;

        assert.equal(
            (
                await http.send(patch, "PATCH", {
                    modelChoice: choice,
                    text: "Must not change program",
                })
            ).status,
            400,
        );
        assert.equal((await http.send(patch, "PATCH", { modelChoice: choice })).status, 200);
        assert.equal((await http.send(hook.path, "POST", { kind: "short report" })).status, 202);
        const stored = async () =>
            (await app.schedules.list(wired.sessionId as ConversationId))[0]!;

        await until(
            async () => (await stored()).history?.at(-1)?.program?.delivery === "delivered",
            "deterministic report",
        );
        assert.equal(requests.length, 0);
        assert.equal(faux.state.callCount, before);
        assert.equal((await http.send(hook.path, "POST", { kind: "priority wake" })).status, 202);
        await until(() => requests.length === 1, "webhook provider request");
        assert.deepEqual(requests[0], expected("priority"));
        t.diagnostic("webhook: " + JSON.stringify(requests[0]));
        hookDefaults(app);
        assert.equal((await stored()).history?.at(-1)?.provider, provider);
        await until(async () => !(await stored()).gatePending, "wake settles");
        app.models.unregisterProvider(provider);
        assert.equal((await http.send(hook.path, "POST", { kind: "another report" })).status, 202);
        await until(
            async () => (await stored()).history?.length === 3,
            "report under unavailable pin",
        );
        assert.equal((await stored()).history?.at(-1)?.program?.delivery, "delivered");
        assert.equal(requests.length, 1);
        assert.equal(faux.state.callCount, before);
    } finally {
        http.close();
        await app.close();
    }
});
