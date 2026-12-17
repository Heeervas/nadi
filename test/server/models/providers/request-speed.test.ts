import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import {
    type Api,
    type AssistantMessageEventStream,
    type Context,
    type Model,
    type SimpleStreamOptions,
    createAssistantMessageEventStream,
    createProvider,
    getSystemMessageText,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { createHandler } from "../../../../src/server/http.ts";
import { GroupsDoc } from "../../../../src/server/nadi/bots/coordination/groups.ts";
import { createRoutine, moveRoutine } from "../../../../src/server/triggers/routines.ts";
import { RequestSpeedDoc, SubagentsDoc } from "../../../../src/server/storage/docs.ts";

after(cleanUp);

const sol = { provider: "custom-route", modelId: "codex/gpt-6.2-sol-412kcontext" };
const native = { provider: "openai-codex", modelId: "gpt-6.2-sol" };
const incompatible = { provider: "custom-route", modelId: "gpt-6.2-sol" };
const anthropic = { provider: "anthropic", modelId: "claude-sonnet-4-5" };

/** `team` start for a quick worker. */
const QUICK = { action: "start", mode: "quick" } as const;

function recordingFixture() {
    const calls: { text: string; payload: Record<string, unknown> }[] = [];
    let interrupted = false;

    function run(model: Model<Api>, input: Context, options?: SimpleStreamOptions) {
        const events = createAssistantMessageEventStream();
        const { role, text } = lastText(input);
        const developer = input.messages.find((entry) => entry.role === "system");
        const raw = {
            model: text.endsWith("MISMATCH") ? "unrelated-model" : model.id,
            input: [
                ...(developer === undefined
                    ? []
                    : [{ role: "developer", content: getSystemMessageText(developer) }]),
                { role, content: text },
            ],
            reasoning: { effort: options?.reasoning, summary: "auto" },
            prompt_cache_key: options?.sessionId,
            prompt_cache_retention: "in-memory",
        };

        void Promise.resolve(options?.onPayload?.(raw, model)).then((shaped) => {
            const payload = (shaped ?? raw) as Record<string, unknown>;

            calls.push({ text, payload });

            if (text.endsWith("INTERRUPTED") && !interrupted) {
                interrupted = true;
                const abort = () => events.end(fauxAssistantMessage([], { stopReason: "aborted" }));

                options!.signal!.addEventListener("abort", abort, { once: true });

                return;
            }

            if (text.endsWith("REJECT") && payload.service_tier === "priority") {
                const error = fauxAssistantMessage([], {
                    stopReason: "error",
                    errorMessage: "400 priority service tier not supported",
                });

                events.push({ type: "error", reason: "error", error });
                events.end(error);

                return;
            }

            const launch = text.endsWith("LAUNCH");
            const message = launch
                ? fauxAssistantMessage(
                      [
                          fauxToolCall("team", {
                              ...QUICK,
                              name: "speed-probe",
                              message: "SUB-FAST",
                              thinking: "high",
                              speed: "fast",
                          }),
                          fauxToolCall("team", {
                              action: "start",
                              message: "TEAM-FAST",
                              thinking: "high",
                              speed: "fast",
                          }),
                      ],
                      { stopReason: "toolUse" },
                  )
                : fauxAssistantMessage("🟢 Recorded a provider request");

            events.push({ type: "done", reason: launch ? "toolUse" : "stop", message });
            events.end(message);
        });

        return events;
    }

    const dataDir = join(root, crypto.randomUUID());

    const open = async () => {
        const app = await openApp(scriptedModel(), dataDir, undefined, {
            mainBot: true,
            configureModels: (models) =>
                registerRecordingProvider(models, run, sol, "openai-responses"),
        });

        // The app registers built-in image adapters during open; replace the native adapters afterwards.
        registerRecordingProvider(app.models, run, native, "openai-codex-responses");
        registerRecordingProvider(app.models, run, anthropic, "anthropic-messages");
        await app.models.refresh({ allowNetwork: false });

        return app;
    };

    const recorded = (label: string) =>
        calls.findLast(
            ({ text }) =>
                text.includes(label) &&
                (label.includes("Name the main task") || !text.includes("Name the main task")),
        )?.payload;

    return { calls, open, recorded };
}

function registerRecordingProvider(
    models: App["models"],
    run: (
        model: Model<Api>,
        context: Context,
        options?: SimpleStreamOptions,
    ) => AssistantMessageEventStream,
    ref: typeof sol,
    api: "openai-responses" | "openai-codex-responses" | "anthropic-messages",
) {
    const ids = ref === sol ? [sol.modelId, incompatible.modelId] : [ref.modelId];

    models.registerNativeProvider(
        createProvider({
            id: ref.provider,
            name: ref.provider,
            auth: { apiKey: { name: "Recording only", resolve: async () => ({ auth: {} }) } },
            models: ids.map((id) => ({
                id,
                api,
                provider: ref.provider,
                name: id,
                reasoning: true,
                input: ["text"],
                baseUrl: "http://127.0.0.1:0",
                contextWindow: 128_000,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
            api: { [api]: { stream: run, streamSimple: run } },
        }),
    );
}

async function solChat(app: App) {
    const me = owner(app);
    const { id } = await app.commands.createSession(me, { cwd: work });

    await app.commands.configure(id, me, { model: sol, thinkingLevel: "high" });

    return id;
}

async function configureApi(t: TestContext, app: App, id: ConversationId) {
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        }),
    );

    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
    t.after(() => new Promise<void>((closed) => server.close(() => closed())));
    const { port } = server.address() as { port: number };

    return (body: unknown, path = `c/${id}/configure`, token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "X-Nadi": "1",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
}

const choice = { ...sol, thinkingLevel: "high" };

test("owner defaults snapshot only on interactive creation, even across legacy writes", async (t) => {
    const { open, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const me = owner(app);
    const prior = await solChat(app);
    const post = await configureApi(t, app, prior);
    const guest = app.config.addUser("Guest", "guest");
    const create = async (token?: string) =>
        (await (await post({ cwd: work }, "sessions", token)).json()).id as ConversationId;

    await app.setDefaultModel(me, choice);
    assert.equal(
        (await post({ defaultModel: { speed: "fast" } }, "settings", guest.token)).status,
        403,
    );
    assert.equal(
        (await post({ defaultModel: { ...choice, speed: true } }, "settings")).status,
        400,
    );
    assert.equal((await post({ defaultModel: { speed: "fast" } }, "settings")).status, 200);
    await app.updateSettings(me, { defaultModel: choice, approvalRule: "others" });
    assert.deepEqual((await app.hello(me)).server.defaultModel, { ...choice, speed: "fast" });
    const fresh = await create();
    const other = await create(guest.token);
    const tool = await app.sessionTools.start(app.sessionTools.mainBotSession()!, {});

    await app.setDefaultModel(me, { ...choice, speed: "normal" });

    for (const [id, label, fast] of [
        [prior, "PRIOR", false],
        [fresh, "NEW", true],
        [other, "GUEST", false],
        [tool, "TOOL", false],
        [await create(), "NORMAL", false],
    ] as const) {
        await say(app, id, label);
        expectWire(recorded(label)!, sol.modelId, fast ? "priority" : undefined);
    }
});

test("bot speed is independent of the anchor and routine starts, and draft Normal wins", async (t) => {
    const { open, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const me = owner(app);
    const create = (name: string) => app.bots.create(me, { name, kind: "host", folder: work });
    const { id } = await create("Default speed");
    const post = await configureApi(t, app, id);
    const path = `bots/${id}/model/speed`;
    const guest = app.config.addUser("Guest", "guest");

    await app.setDefaultModel(me, { ...choice, speed: "fast" });
    const before = app.sessionMeta(id);
    const last = app.config.lastModel;

    assert.equal((await post({ speed: "normal" }, path, guest.token)).status, 403);
    assert.equal((await post({ speed: 1 }, path)).status, 400);
    assert.equal((await post({ speed: "normal" }, path)).status, 200);
    assert.deepEqual(app.sessionMeta(id), {
        ...before,
        bot: { ...before!.bot, defaultSpeed: "normal" },
    });

    assert.deepEqual(app.config.lastModel, last);

    const chat = async (label: string, overrides: object = {}, fast = false) => {
        const response = await post(
            { attempt: label, text: label, ...overrides },
            `profile-sessions/${id}/submit`,
        );

        assert.equal(response.status, 200);
        await until(() => !!recorded(label), label);
        expectWire(
            recorded(label)!,
            "model" in overrides ? incompatible.modelId : sol.modelId,
            fast ? "priority" : undefined,
        );
    };

    await chat("BOTNORMAL");
    await chat("DRAFTFAST", { speed: "fast" }, true);
    assert.equal((await post({ speed: null }, path)).status, 200);
    await chat("INHERIT", {}, true);
    await chat("UNSUPPORTED", { model: incompatible, thinkingLevel: "high" });
    await app.setDefaultModel(me, { ...choice, speed: "normal" });
    assert.equal((await post({ speed: "fast" }, path)).status, 200);
    await chat("DRAFTNORMAL", { speed: "normal" });
    const started = await post({ requestId: "upgrade" }, `profile-sessions/${id}`);

    await say(app, (await started.json()).id, "UPGRADE");
    expectWire(recorded("UPGRADE")!, sol.modelId, "priority");
    await app.setDefaultModel(me, { ...choice, speed: "fast" });
    const other = await create("Moved");
    const routine = await createRoutine(app, me, {
        attemptId: "speed",
        bot: id,
        title: "Check",
        text: "Check",
        when: "every day 9:00",
        zone: "Europe/Madrid",
    });
    const home = routine.sessionId as unknown as ConversationId;

    await say(app, home, "ROUTINECREATED");
    expectWire(recorded("ROUTINECREATED")!, sol.modelId);
    const moved = await moveRoutine(app, me, home, routine.schedule.id, other.id);

    await say(app, moved.sessionId as unknown as ConversationId, "ROUTINEMOVED");
    expectWire(recorded("ROUTINEMOVED")!, sol.modelId);

    for (const room of [home, moved.sessionId as unknown as ConversationId]) {
        assert.equal(
            (await app.harness.snapshot(RequestSpeedDoc, room, context))?.speed,
            undefined,
        );
    }
});

function expectWire(payload: Record<string, unknown>, model: string, speed?: "priority") {
    assert.equal(payload.model, model);
    assert.equal(payload.service_tier, speed);
    assert.deepEqual(payload.reasoning, { effort: "high", summary: "auto" });
    assert.equal(payload.prompt_cache_retention, "in-memory");
    assert.ok(typeof payload.prompt_cache_key === "string" && payload.prompt_cache_key !== "");
    assert.ok(Array.isArray(payload.input) && payload.input.length >= 2);
}

test("Om and another Sol conversation stay Normal while both real worker tools launch Fast", async (t) => {
    const { open, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const me = owner(app);
    const om = app.sessionTools.mainBotSession()!;
    const other = await solChat(app);
    const naming = await solChat(app);

    await app.setExtensionEnabled(me, "agent-teams.ts", true);
    await app.toolPolicies.save(me, om, { tools: ["team"] });
    await app.commands.configure(om, me, { model: sol, thinkingLevel: "high" });
    await app.commands.configure(naming, me, { speed: "fast" });
    await app.setTitleModel(me, `${sol.provider}/${sol.modelId}`);
    app.setSharedPromptCache(me, true);
    await Promise.all([
        say(app, om, "OM-LAUNCH"),
        say(app, other, "OTHER-NORMAL"),
        app.titles.name(naming),
    ]);
    await until(() => !!recorded("SUB-FAST") && !!recorded("TEAM-FAST"), "both worker requests");

    for (const label of ["OM-LAUNCH", "OTHER-NORMAL", "SUB-FAST", "TEAM-FAST"]) {
        expectWire(recorded(label)!, sol.modelId, label.endsWith("FAST") ? "priority" : undefined);
    }

    assert.equal(recorded("Name the main task")?.model, sol.modelId);
    assert.equal(recorded("Name the main task")!.service_tier, undefined);

    const sub = (await app.harness.snapshot(SubagentsDoc, om, context))!.agents["speed-probe"]!
        .conversationId;
    const linked = app.sessions().find(({ linkedFrom }) => linkedFrom?.id === Number(om))!;
    const inherited = await app.linkedSessions.start(
        other,
        { message: "NORMAL-SNAPSHOT" },
        "normal-snapshot",
    );

    await app.commands.configure(other, me, { speed: "fast" });
    const normal = await app.linkedSessions.start(
        other,
        { message: "NORMAL-OVERRIDE", speed: "normal" },
        "normal-override",
    );
    const fast = await app.linkedSessions.start(
        other,
        { message: "FAST-SNAPSHOT" },
        "fast-snapshot",
    );

    await app.commands.configure(other, me, { speed: "normal" });
    await Promise.all([
        say(app, sub, "SUB-STAYS"),
        say(app, linked.id as unknown as ConversationId, "TEAM-STAYS"),
        say(app, inherited.session, "SNAPSHOT-STAYS"),
        say(app, normal.session, "NORMAL-STAYS"),
        say(app, fast.session, "FAST-STAYS"),
    ]);
    assert.equal(recorded("SUB-STAYS")!.service_tier, "priority");
    assert.equal(recorded("TEAM-STAYS")!.service_tier, "priority");
    assert.equal(recorded("SNAPSHOT-STAYS")!.service_tier, undefined);
    assert.equal(recorded("NORMAL-STAYS")!.service_tier, undefined);
    assert.equal(recorded("FAST-STAYS")!.service_tier, "priority");
});

test("a guest in a Normal chat cannot change Fast or allocate Fast workers through either tool", async (t) => {
    const { open, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const guest = app.config.addUser("Guest", "guest").user;

    await app.setExtensionEnabled(owner(app), "agent-teams.ts", true);
    const id = (await app.commands.createSession(guest, { cwd: work })).id;

    await app.commands.configure(id, guest, { model: sol });
    await assert.rejects(
        () => app.commands.configure(id, guest, { speed: "fast" }),
        /Only the owner can change Fast/,
    );
    await assert.rejects(
        () => app.commands.configure(id, guest, { speed: "normal" }),
        /Only the owner can change Fast/,
    );
    const { submissionId } = await app.commands.submit(id, guest, {
        text: "GUEST-LAUNCH",
        requestId: "guest-launch",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.ok(recorded("GUEST-LAUNCH"));
    const transcript = JSON.stringify(await app.transcripts.allEntries(id, true));

    assert.equal(transcript.match(/Only the owner can start Fast workers/g)?.length, 2);
    assert.equal(
        app.sessions().some(({ linkedFrom }) => linkedFrom?.id === Number(id)),
        false,
    );
    assert.deepEqual((await app.harness.snapshot(SubagentsDoc, id, context))?.agents ?? {}, {});
});

test("configure is independent; native, incompatible, wrong wire model, and rejection behave distinctly", async (t) => {
    const { open, recorded, calls } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const id = await solChat(app);
    const me = owner(app);
    const view = fakeTab(id, me);
    const configure = await configureApi(t, app, id);

    await app.attach(view.client);
    const agent = await app.agentState(id);

    app.config.lastModel = { ...native, thinkingLevel: "medium" };
    const source = app.sessionMeta(id)?.modelSource;
    const defaultModel = app.config.defaultModel;

    assert.equal((await configure({ speed: "ultrafast" })).status, 400);
    assert.equal((await configure({ speed: "fast" })).status, 200);
    assert.deepEqual(await app.agentState(id), agent);
    assert.equal(app.sessionMeta(id)?.modelSource, source);
    assert.deepEqual(app.config.lastModel, { ...native, thinkingLevel: "medium" });
    assert.deepEqual(app.config.defaultModel, defaultModel);
    await until(
        () => (view.field("agent") as { effectiveSpeed?: string }).effectiveSpeed === "fast",
        "live Fast projection",
    );

    await app.commands.configure(id, me, { model: native });
    await say(app, id, "NATIVE");
    expectWire(recorded("NATIVE")!, native.modelId, "priority");
    await say(app, id, "MISMATCH");
    expectWire(recorded("MISMATCH")!, "unrelated-model");
    await say(app, id, "REJECT");
    assert.equal(calls.filter(({ text }) => text.endsWith("REJECT")).length, 1);
    assert.match(
        JSON.stringify(await app.transcripts.allEntries(id, true)),
        /priority service tier not supported/,
    );

    await app.commands.configure(id, me, { model: incompatible, thinkingLevel: "medium" });
    await say(app, id, "UNSUPPORTED");
    await until(
        () => (view.field("agent") as { fastSupported: boolean }).fastSupported === false,
        "live unsupported projection",
    );
    const projected = view.field("agent") as {
        speed: string;
        effectiveSpeed: string;
        fastSupported: boolean;
        thinkingLevel: string;
    };

    assert.deepEqual(
        [
            projected.speed,
            projected.effectiveSpeed,
            projected.fastSupported,
            projected.thinkingLevel,
        ],
        ["fast", "normal", false, "medium"],
    );
    assert.equal(recorded("UNSUPPORTED")!.service_tier, undefined);
    assert.deepEqual(recorded("UNSUPPORTED")!.reasoning, { effort: "medium", summary: "auto" });

    await app.commands.configure(id, me, { model: anthropic, thinkingLevel: "medium" });
    await say(app, id, "ANTHROPIC");
    assert.equal(recorded("ANTHROPIC")!.service_tier, undefined);
    assert.equal((view.field("agent") as { fastSupported: boolean }).fastSupported, false);
    assert.equal((await configure({ speed: "normal" })).status, 200);
});

test("Group speed is room-bound before the first turn and on the wire", async (t) => {
    const { open, recorded, calls } = recordingFixture();
    const app = await open();
    const me = owner(app);

    t.after(() => app.close());
    const a = await app.bots.create(me, { name: "Fast Probe", kind: "host", folder: work });
    const b = await app.bots.create(me, { name: "Normal Probe", kind: "host", folder: work });
    const botId = app.sessionMeta(a.id)!.bot!.id;
    const members = [botId, app.sessionMeta(b.id)!.bot!.id];
    const one = (await app.groups.create(me, { name: "One", members })).id;
    const two = (await app.groups.create(me, { name: "Two", members })).id;
    const detail = (group: string) => app.groups.get(me, group);

    await app.commands.configure(a.id, me, { model: incompatible, speed: "fast" });
    await app.commands.configure(b.id, me, { model: sol });
    assert.equal((await detail(one)).memberModels[botId]!.speed, "normal", "ignore private Fast");
    await app.groups.setMemberModel(me, one, botId, { speed: "fast" });
    await app.groups.setMemberModel(me, one, botId, { thinkingLevel: "high" });
    await app.commands.configure(a.id, me, { model: sol, speed: "normal" });
    await app.groups.send(me, one, { text: "GROUP-FIRST-TIER" });
    await until(async () => !(await detail(one)).answering, "both first turns finish");
    assert.deepEqual(
        calls
            .filter(
                ({ text }) =>
                    text.includes("GROUP-FIRST-TIER") && !text.includes("Name the main task"),
            )
            .map(({ payload }) => [payload.model, payload.service_tier, payload.reasoning]),
        [
            [sol.modelId, "priority", { effort: "high", summary: "auto" }],
            [sol.modelId, undefined, { effort: undefined, summary: "auto" }],
        ],
    );
    await app.groups.send(me, two, { text: "@Fast Probe GROUP-OTHER-TIER" });
    await until(async () => !(await detail(two)).answering, "other Group finishes");
    assert.equal(recorded("GROUP-OTHER-TIER")!.service_tier, undefined);
    await say(app, a.id, "PRIVATE-AFTER-GROUP");
    assert.equal(recorded("PRIVATE-AFTER-GROUP")!.service_tier, undefined);

    const changed = await app.groups.setMemberModel(me, one, botId, { model: incompatible });

    assert.equal(changed.speed, "fast", "omitted speed retains the requested choice");
    assert.equal(changed.effectiveSpeed, "normal");
    await app.groups.send(me, one, { text: "@Fast Probe GROUP-INCOMPATIBLE-TIER" });
    await until(async () => !(await detail(one)).answering, "unsupported turn finishes");
    assert.equal(recorded("GROUP-INCOMPATIBLE-TIER")!.service_tier, undefined);

    const group = (await app.harness.snapshot(GroupsDoc, context))!.groups[two]!;
    const room = group.rooms![botId] as ConversationId;

    await checkRoomResend(t, app, room);
    await until(() => !!recorded("ROOM-RESEND"), "resent room message");
});

async function checkRoomResend(t: TestContext, app: App, id: ConversationId) {
    const me = owner(app);
    const post = await configureApi(t, app, id);
    const direct = await post({ text: "Original", requestId: "direct" }, `c/${id}/submit`);

    assert.equal(direct.status, 200);
    await (await app.conversation(id)).waitForIdle(context);
    const rows = await app.transcripts.allEntries(id, false);
    const entryId = rows.findLast((e) => e.kind === "user")!.id;
    const preview = await app.commands.resendPreview(id, me, entryId);

    assert.equal(preview.speed, undefined);
    const request = {
        entryId,
        text: "ROOM-RESEND",
        model: preview.model,
        thinkingLevel: preview.thinkingLevel,
    };

    await assert.rejects(app.commands.resend(id, me, { ...request, speed: "fast" }), {
        status: 403,
    });
    const guest = app.config.addUser("Guest", "guest").user;

    await assert.rejects(app.commands.resendPreview(id, guest, entryId), { status: 404 });
    const fork = await app.commands.resend(id, me, request);

    assert.equal(app.canSee(guest, fork.id), false);
}

test("resend preview reads each message, not the current chat or the previous reply", async (t) => {
    const app = await recordingFixture().open();

    t.after(() => app.close());
    const id = await solChat(app);
    const me = owner(app);
    const post = await configureApi(t, app, id);

    await say(app, id, "FIRST");
    await say(app, id, "SECOND");
    await app.commands.configure(id, me, { model: native, speed: "fast", thinkingLevel: "low" });
    await say(app, id, "THIRD");
    await app.commands.configure(id, me, { speed: "normal" });
    await say(app, id, "FOURTH");
    await app.commands.configure(id, me, { speed: "fast", thinkingLevel: "medium" });
    const inputs = (await app.transcripts.allEntries(id, false)).filter((e) => e.kind === "user");
    const count = app.sessions().length;

    const preview = async (index: number) => {
        const res = await post({ entryId: inputs[index]!.id }, `c/${id}/resend-preview`);

        assert.equal(res.status, 200);

        return res.json();
    };

    const earlier = { model: sol, thinkingLevel: "high" };
    const later = { model: native, thinkingLevel: "low", fallback: [] };

    assert.deepEqual(await preview(0), {
        ...earlier,
        speed: "fast",
        fallback: ["Current Fast setting: Fast"],
    });
    assert.deepEqual(await preview(1), {
        ...earlier,
        speed: "normal",
        fallback: ["Fork-point Fast setting: Normal"],
    });
    assert.deepEqual(await preview(2), { ...later, speed: "fast" });
    assert.deepEqual(await preview(3), { ...later, speed: "normal" });
    assert.equal(app.sessions().length, count);
});

test("resend binds a single fork and provider request to the sender's choices", async (t) => {
    const { open, calls, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const id = await solChat(app);
    const me = owner(app);
    const post = await configureApi(t, app, id);
    const path = `c/${id}/resend`;

    await app.commands.configure(id, me, { speed: "fast" });
    await say(app, id, "ONE");
    await say(app, id, "TWO");
    const [one, two] = (await app.transcripts.allEntries(id, false)).filter(
        (e) => e.kind === "user",
    );
    const count = app.sessions().length;
    const first = {
        attempt: "first",
        entryId: one!.id,
        model: native,
        thinkingLevel: "low",
        speed: "normal",
        text: "EDIT",
    };
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await post(first, path, guest.token)).status, 403);

    for (const change of [
        { speed: true },
        { thinkingLevel: "unknown" },
        { model: {} },
        { attempt: "" },
    ]) {
        assert.equal((await post({ ...first, ...change }, path)).status, 400);
    }

    assert.equal(app.sessions().length, count);

    const send = async (request: object) => {
        const res = await post(request, path);

        assert.equal(res.status, 200);

        return (await res.json()).id;
    };

    const [a, b] = await Promise.all([send(first), send(first)]);

    assert.equal(a, b);
    await until(() => !!recorded("EDIT"), "edited first request");
    assert.equal(recorded("EDIT")!.model, native.modelId);
    assert.deepEqual(recorded("EDIT")!.reasoning, { effort: "low", summary: "auto" });
    assert.equal(recorded("EDIT")!.service_tier, undefined);

    for (const change of [
        { text: "conflict" },
        { entryId: two!.id },
        { worktree: true },
        { model: sol },
        { speed: "fast" },
        { thinkingLevel: "high" },
    ]) {
        assert.equal((await post({ ...first, ...change }, path)).status, 409);
    }

    await app.commands.configure(id, me, { speed: "normal" });
    assert.equal(await send(first), a);
    assert.equal(calls.filter((c) => c.text.endsWith("EDIT")).length, 1);
    const second = { entryId: two!.id, thinkingLevel: "high", speed: "fast", model: sol };

    for (const [text, change, priority] of [
        ["LATER", { speed: "normal" }, undefined],
        ["PRIORITY", {}, "priority"],
        ["UNSUPPORTED", { model: incompatible }, undefined],
    ] as const) {
        const sendAgain = { ...second, ...change, attempt: text, text };

        await send(sendAgain);
        await until(() => !!recorded(text), text);
        expectWire(recorded(text)!, sendAgain.model.modelId, priority);
    }

    assert.equal(app.sessions().length, count + 4);
    assert.equal(
        (await post({ entryId: one!.id, attempt: "guest" }, path, guest.token)).status,
        200,
    );
    await say(app, id, "PARENT");
    expectWire(recorded("PARENT")!, sol.modelId);
});

test("speed rewinds at a historical fork, copies on first-message resend, and survives an interrupted run", async (t) => {
    const { open, recorded, calls } = recordingFixture();
    const previous = process.env.PI_CODEX_FAST_PARENT_MODE;

    process.env.PI_CODEX_FAST_PARENT_MODE = "fast";
    t.after(() => {
        if (previous === undefined) {
            delete process.env.PI_CODEX_FAST_PARENT_MODE;
        } else {
            process.env.PI_CODEX_FAST_PARENT_MODE = previous;
        }
    });
    let app = await open();

    t.after(() => app.close());
    const id = await solChat(app);
    const me = owner(app);

    await say(app, id, "BEFORE-FAST");
    assert.equal(recorded("BEFORE-FAST")!.service_tier, undefined);
    const entries = await app.transcripts.allEntries(id, false);
    const user = entries.find(({ kind }) => kind === "user")!;
    const reply = entries.find(({ kind }) => kind === "assistant")!;

    await app.commands.configure(id, me, { speed: "fast" });
    const fork = await app.commands.fork(id, me, { entryId: reply.id });
    const resend = await app.commands.resend(id, me, { entryId: user.id, text: "FIRST-RESEND" });

    await say(app, fork.id, "HISTORICAL");
    await until(() => !!recorded("FIRST-RESEND"), "first-message resend");
    assert.equal(recorded("HISTORICAL")!.service_tier, undefined);
    assert.equal(recorded("FIRST-RESEND")!.service_tier, "priority");
    await app.commands.submit(resend.id, me, { text: "INTERRUPTED", requestId: "interrupted" });
    await until(() => !!recorded("INTERRUPTED"), "first in-flight Fast request");
    await app.close();
    app = await open();
    await until(
        () => calls.filter(({ text }) => text.endsWith("INTERRUPTED")).length === 2,
        "the resumed Fast request",
    );
    assert.deepEqual(
        calls
            .filter(({ text }) => text.endsWith("INTERRUPTED"))
            .map(({ payload }) => payload.service_tier),
        ["priority", "priority"],
    );
});

test("refused default write or clear stays invisible and an identical retry persists", async (t) => {
    const app = await recordingFixture().open();

    t.after(() => app.close());
    const me = owner(app);
    const temp = `${app.config.file}.${process.pid}.tmp`;
    const stored = () => JSON.parse(readFileSync(app.config.file, "utf8")).defaultModel;

    await app.setDefaultModel(me, choice);

    for (const change of [{ speed: "fast" }, null]) {
        const before = stored();

        mkdirSync(temp);

        try {
            await assert.rejects(app.setDefaultModel(me, change), { code: "EISDIR" });
        } finally {
            rmdirSync(temp);
        }

        assert.deepEqual(app.config.defaultModel, before);
        assert.deepEqual(stored(), before);
        await app.setDefaultModel(me, change);
        assert.deepEqual(stored(), change ? { ...choice, ...change } : undefined);
    }
});

test("Back from Phone after installing Skills reseeds unused Om, never a used chat", async (t) => {
    const { open, recorded } = recordingFixture();
    const app = await open();

    t.after(() => app.close());
    const om = app.sessionTools.mainBotSession()!;
    const post = await configureApi(t, app, om);

    const save = async (path: string, body: object) => {
        const res = await post(body, path);

        assert.equal(res.status, 200, path);

        return res.json();
    };

    const step = (step: string, action = "continue") =>
        save("onboarding", { step, action, useDefault: step === "model" });

    await save("onboarding/start", {});
    await save("settings", { defaultModel: { ...choice, speed: "fast" } });
    await step("model");
    const speed = async () => (await app.harness.snapshot(RequestSpeedDoc, om, context))?.speed;

    assert.equal(await speed(), "fast");

    for (const id of ["where", "browser", "memory"]) {
        await step(id, "skip");
    }

    const receipt = await save("bot-packs", {
        packs: ["skills"],
        placement: "host",
        setupOm: true,
    });

    assert.ok(receipt.installed.includes("Skill Curator"));
    assert.ok(receipt.installed.includes("Assistant"));
    assert.equal((await step("om")).state.step, "phone");

    for (const id of ["phone", "om", "memory", "browser", "where"]) {
        await step(id, "back");
    }

    await save("settings", { defaultModel: { speed: "normal" } });
    await step("model");
    assert.deepEqual(app.config.defaultModel, { ...choice, speed: "normal" });
    assert.equal(await speed(), undefined);
    await say(app, om, "FIRST-AFTER-PACK");
    expectWire(recorded("FIRST-AFTER-PACK")!, sol.modelId);
    await step("where", "back");
    await save("settings", { defaultModel: { speed: "fast" } });
    await step("model");
    assert.equal(await speed(), undefined);
});
