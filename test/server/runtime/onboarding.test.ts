import { APP_ROOT } from "../../../src/server/runtime/config.ts";
import {
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createHandler } from "../../../src/server/http.ts";
import { Computer } from "../../../src/server/nadi/computer/computer.ts";
import { RequestSpeedDoc, SessionsDoc } from "../../../src/server/storage/docs.ts";
import { hostRealpath } from "../../../src/server/runtime/paths.ts";

const model = scriptedModel();
const setup = "onboarding";
const initial = { step: "model", done: [], skipped: [], finished: false };

after(cleanUp);

async function open(t: TestContext, dataDir = mkdtempSync(join(root, "setup-")), fixture = model) {
    const app = await openApp(fixture, dataDir, undefined, { mainBot: true });
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    let closed = false;

    const close = async () => {
        if (!closed) {
            closed = true;
            await new Promise<void>((resolve) => server.close(() => resolve()));
            await app.close();
        }
    };

    t.after(close);

    const { port } = server.address() as { port: number };
    const call = (path = setup, body?: unknown, token = app.config.ownerToken, header = "1") =>
        fetch(`http://127.0.0.1:${port}/api/${path}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "X-Nadi": header,
                "Content-Type": "application/json",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });

    const result = async (path = setup, body?: unknown) => {
        const res = await call(path, body);

        assert.equal(res.status, 200);

        return res.json();
    };

    const id = app.sessionTools.mainBotSession()!;

    return { app, close, call, result, id, port };
}

test("the owner starts, resumes after a server restart, goes back, skips and finishes", async (t) => {
    const dir = mkdtempSync(join(root, "resume-"));
    const first = await open(t, dir);
    const { id } = first;

    assert.deepEqual(await first.result(), {
        show: true,
        showReminder: false,
        state: null,
        omSessionId: id,
        omModel: null,
    });
    assert.deepEqual((await first.result(`${setup}/start`, {})).state, initial);
    assert.equal((await first.call(setup, { step: "model", action: "skip" })).status, 400);
    assert.equal((await first.call(setup, { step: "model", action: "continue" })).status, 409);
    await first.result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-2" } });
    await first.result(setup, { step: "model", action: "continue" });
    await first.result(setup, { step: "where", action: "skip" });
    await newSession(first.app); // A started run resumes even if the owner used Nadi in the meantime.
    await first.close();

    const { call, result } = await open(t, dir);
    const go = async (step: string, action: string) =>
        (await result(setup, { step, action })).state;

    assert.deepEqual(await result(), {
        show: true,
        showReminder: false,
        state: { step: "browser", done: ["model"], skipped: ["where"], finished: false },
        omSessionId: id,
        omModel: { provider: "faux", modelId: "faux-2" },
    });
    assert.equal((await call(setup, { step: "where", action: "skip" })).status, 409);
    assert.equal((await go("browser", "back")).step, "where");
    assert.deepEqual((await go("where", "continue")).skipped, []);
    await go("browser", "continue");
    await go("memory", "skip");
    assert.equal((await call(setup, { step: "om", action: "skip" })).status, 400);
    await go("om", "continue");
    assert.deepEqual(await go("phone", "skip"), {
        step: "phone",
        done: ["model", "where", "browser", "om"],
        skipped: ["memory", "phone"],
        finished: true,
    });
    assert.equal((await result()).show, false);
    assert.equal((await call(`${setup}/start`, {})).status, 409);
    assert.deepEqual((await result(`${setup}/restart`, {})).state, initial);
});

test("setup resumes after the default saved alone; Back and restart preserve explicit Om choices", async (t) => {
    const dir = mkdtempSync(join(root, "resume-model-"));
    const fixture = scriptedModel();

    Object.assign(fixture.getModel("faux-2")!, { reasoning: true });
    const first = await open(t, dir, fixture);
    const { id } = first;

    await first.result("onboarding/start", {});
    const choice = { provider: "faux", modelId: "faux-2", thinkingLevel: "high", speed: "fast" };

    await first.result("settings", { defaultModel: choice });
    await first.close();
    const { app, result } = await open(t, dir, fixture);
    const proceed = () => result(setup, { step: "model", action: "continue", useDefault: true });
    const speed = async () => (await app.harness.snapshot(RequestSpeedDoc, id, context))?.speed;

    await proceed();
    assert.deepEqual(app.config.defaultModel, choice);
    assert.equal((await app.agentState(id))?.model?.modelId, choice.modelId);
    assert.equal((await app.agentState(id))?.thinkingLevel, "high");
    assert.equal(await speed(), "fast");
    await result(setup, { step: "where", action: "back" });
    await result(`c/${id}/configure`, { speed: "normal" });
    await result("settings", { defaultModel: { ...choice, thinkingLevel: "low" } });
    await proceed();
    assert.equal(await speed(), undefined);
    assert.equal((await app.agentState(id))?.thinkingLevel, "low");
    await result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-1" } });
    await result("onboarding/restart", {});
    await proceed();
    assert.equal((await app.agentState(id))?.model?.modelId, "faux-1");
    assert.equal(await speed(), undefined);
});

test("Finish later survives restart, and dismissal keeps the saved step out of auto-open", async (t) => {
    const dir = mkdtempSync(join(root, "finish-later-"));
    const first = await open(t, dir);
    const { id } = first;

    await first.result(`${setup}/start`, {});
    await first.result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-2" } });
    await first.result(setup, { step: "model", action: "continue" });
    const paused = await first.result(`${setup}/finish-later`, {});

    assert.equal(paused.show, false);
    assert.equal(paused.showReminder, true);
    assert.equal(paused.state.step, "where");
    await first.close();

    const second = await open(t, dir);

    assert.equal((await second.result()).showReminder, true);
    const resumed = await second.result(setup, { step: "where", action: "skip" });

    assert.equal(resumed.show, false);
    assert.equal(resumed.showReminder, true);
    assert.equal(resumed.state.step, "browser");
    const dismissed = await second.result(`${setup}/dismiss-reminder`, {});

    assert.equal(dismissed.show, false);
    assert.equal(dismissed.showReminder, false);
    assert.equal(dismissed.state.step, "browser");
    await second.close();

    const third = await open(t, dir);
    const saved = await third.result();

    assert.equal(saved.show, false);
    assert.equal(saved.showReminder, false);
    assert.equal(saved.state.step, "browser");
    const restarted = await third.result(`${setup}/restart`, {});

    assert.equal(restarted.show, false);
    assert.equal(restarted.state.step, "model");
});

test("an upgrade does not auto-open setup even with an empty catalogue at first boot", async (t) => {
    const dir = mkdtempSync(join(root, "upgrade-"));
    const ownerToken = "synthetic-test-owner";

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
            version: 1,
            ownerToken,
            users: [
                {
                    id: "legacy-owner",
                    name: "Owner",
                    role: "owner",
                    createdAt: 0,
                    tokenHash: createHash("sha256").update(ownerToken).digest("hex"),
                },
            ],
        }),
    );
    const { call, result, id } = await open(t, dir);
    const { show, showReminder, state, omSessionId } = await result();

    assert.deepEqual(
        { show, showReminder, state, omSessionId },
        { show: false, showReminder: false, state: null, omSessionId: id },
    );
    assert.equal((await call(`${setup}/start`, {})).status, 409);
    assert.equal((await result(`${setup}/restart`, {})).show, true);
});

test("an unused offer disappears when the owner creates another chat or uses Om's people chat", async (t) => {
    for (const useOm of [false, true]) {
        const { app, call, result, id } = await open(t);

        assert.equal((await result()).show, true);

        if (useOm) {
            await result(`c/${id}/chat`, { text: "My first chat", requestId: "first-chat" });
        } else {
            await newSession(app);
        }

        assert.equal((await result()).show, false);
        assert.equal((await call(`${setup}/start`, {})).status, 409);
    }
});

test("setup and capability routes are owner-only; phone checks never return a URL", async (t) => {
    const { app, call, result, port } = await open(t);
    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "owner", ["1"]);

    for (const { token } of [guest, scoped]) {
        assert.equal((await call(setup, undefined, token)).status, 403);
        assert.equal((await call(`${setup}/capabilities`, undefined, token)).status, 403);
        assert.equal((await call(`${setup}/restart`, {}, token)).status, 403);
        assert.equal((await call(`${setup}/finish-later`, {}, token)).status, 403);
        assert.equal((await call(`${setup}/dismiss-reminder`, {}, token)).status, 403);
        assert.equal((await call("skill-folders/detect", undefined, token)).status, 403);
        assert.equal(
            (await call(`${setup}/om-placement`, { placement: "host" }, token)).status,
            403,
        );
    }

    assert.equal((await call(`${setup}/restart`, {}, undefined, "")).status, 403);
    app.setReach({
        mode: "tailscale-serve",
        label: "test",
        url: "https://example.test/?token=synthetic",
    });
    const info = await result(`${setup}/capabilities`);

    assert.deepEqual(info.phone, {
        tailscaleDetected: true,
        command: `node "${join(APP_ROOT, "bin", "nadi.js")}" phone --port ${port} --qr`,
    });
    assert.equal(info.where.linuxEngineReachable, false);
    assert.equal(info.memory.samskaraBundled, true);
    assert.ok(Array.isArray((await result("skill-folders/detect")).candidates));
    assert.equal((await result()).state, null);
});

test("onboarding detects a macOS Tailscale app bundle outside PATH", async (t) => {
    const { app, result } = await open(t);
    const bundle = join(app.home, "Applications/Tailscale.app/Contents/MacOS");

    mkdirSync(bundle, { recursive: true });
    writeFileSync(join(bundle, "Tailscale"), "not executed", { mode: 0o755 });

    for (const [name, value] of Object.entries({
        HOME: app.home,
        USERPROFILE: app.home,
        PATH: "",
    })) {
        const previous = process.env[name];

        t.after(() => {
            if (previous === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = previous;
            }
        });
        process.env[name] = value;
    }

    const platform = t.mock.property(process, "platform", "darwin");

    try {
        assert.equal((await result(`${setup}/capabilities`)).phone.tailscaleDetected, true);
    } finally {
        platform.mock.restore();
    }
});

const placementRoute = `${setup}/om-placement`;
const readPlacement = async (server: Awaited<ReturnType<typeof open>>) =>
    (await server.result(`${setup}/capabilities`)).where.omPlacement;

async function installOmFile(t: TestContext, app: Awaited<ReturnType<typeof openApp>>) {
    const folder = join(app.home, ".agents", "agents");
    const file = join(folder, "om.md");
    const text = `---\nmain: true\nname: Om\nnadiFolder: ${work}\nhostDevelopment: true\n---\nUnchanged operator instructions.\n`;

    mkdirSync(folder, { recursive: true });
    writeFileSync(file, text);
    t.after(() => rmSync(file));

    return { file, text };
}

test("unused Om switches to Host without Docker and keeps its settings on the round trip", async (t) => {
    let dockerReachable = false;

    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => dockerReachable);
    const data = mkdtempSync(join(root, "placement-"));
    const before = await open(t, data);
    const { id } = before;
    const nadi = join(hostRealpath(before.app.home), "Nadi");
    const folder = join(nadi, "bots", "om");
    const omFile = await installOmFile(t, before.app);

    t.after(() => rmSync(nadi, { recursive: true, force: true }));
    const computerCwd = before.app.cwdOf(id);
    const model = { provider: "faux", modelId: "faux-2" };

    await before.result(`c/${id}/configure`, { model });
    assert.deepEqual(await before.result(placementRoute, { placement: "host" }), {
        current: "docker",
        changeable: true,
        pending: "host",
    });
    assert.equal(existsSync(nadi), false);
    assert.equal((await before.result(placementRoute, { placement: "docker" })).pending, null);
    await before.result(placementRoute, { placement: "host" });
    await before.app.bots.create(owner(before.app), {
        name: "Host Worker",
        kind: "host",
        folder: work,
    });
    await before.close();

    const host = await open(t, data);

    assert.deepEqual(await readPlacement(host), {
        current: "host",
        pending: null,
        changeable: true,
    });
    assert.equal(host.id, id);
    assert.equal(host.app.cwdOf(id), folder);
    assert.deepEqual((await host.app.agentState(id))?.model, model);
    assert.match(
        (await host.app.agentState(id))?.instructions ?? "",
        /Keep your own scratch files.*~\/Nadi\/shared.*other folders the owner asks for/,
    );
    const personal = join(folder, "keep.txt");

    writeFileSync(personal, "keep this Host file");
    assert.equal((await host.call(placementRoute, { placement: "docker" })).status, 409);
    dockerReachable = true;
    await host.result(placementRoute, { placement: "docker" });
    assert.equal(host.app.onHost(id), true);
    await host.close();

    const docker = await open(t, data);

    assert.deepEqual(await readPlacement(docker), {
        current: "docker",
        pending: null,
        changeable: true,
    });
    assert.equal(docker.app.cwdOf(id), computerCwd);
    assert.equal(docker.app.onHost(id), false);
    assert.equal(readFileSync(personal, "utf8"), "keep this Host file");
    assert.equal(readFileSync(omFile.file, "utf8"), omFile.text);
    assert.deepEqual((await docker.app.agentState(id))?.model, model);
    await docker.result(placementRoute, { placement: "host" });
    await docker.close();
    const again = await open(t, data);

    assert.equal(again.app.cwdOf(id), folder);
    assert.equal(readFileSync(personal, "utf8"), "keep this Host file");
});

test("Host→Docker setup cutover selects /nadi/bots/om when managed workspace is ready without copying files", async (t) => {
    let dockerReachable = false;

    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => dockerReachable);
    t.mock.method(Computer.prototype, "managedWorkspaceReady", async () => dockerReachable);
    const data = mkdtempSync(join(root, "placement-managed-"));
    const first = await open(t, data);
    const { id } = first;
    const nadi = join(hostRealpath(first.app.home), "Nadi");
    const hostFolder = join(nadi, "bots", "om");

    t.after(() => rmSync(nadi, { recursive: true, force: true }));
    assert.equal(first.app.cwdOf(id), "/home/nadi/bots/om");
    await first.result(placementRoute, { placement: "host" });
    await first.close();

    const onHost = await open(t, data);

    assert.equal(onHost.app.cwdOf(id), hostFolder);
    writeFileSync(join(hostFolder, "host-only.txt"), "stay on host");
    dockerReachable = true;
    await onHost.result(placementRoute, { placement: "docker" });
    await onHost.close();

    const backOnDocker = await open(t, data);

    assert.equal(backOnDocker.app.cwdOf(id), "/nadi/bots/om");
    assert.equal(backOnDocker.app.onHost(id), false);
    assert.equal(
        existsSync(join(nadi, "computer", "bots", "om", "host-only.txt")),
        false,
        "setup cutover never copies files",
    );
});

async function assertScheduledWork({ app, id }: Awaited<ReturnType<typeof open>>) {
    const folder = app.cwdOf(id);
    const keep = join(folder, "keep.txt");
    const written = join(folder, "routine-write.txt");

    writeFileSync(keep, "keep");
    const routine = await app.commands.schedule(id, owner(app), {
        when: "every 10m Check routine permissions",
        zone: "UTC",
    });

    await app.schedules.runNow(id, routine.id, { owner: true });
    await app.harness.waitForIdle(context);
    const after = await (await app.conversation(id)).context(context);
    const scheduled = after.messages.findLastIndex(
        (message) =>
            message.role === "user" &&
            JSON.stringify(message.content).includes("[scheduled] Check routine permissions"),
    );

    assert.notEqual(scheduled, -1);
    const results = after.messages.slice(scheduled + 1).filter((msg) => msg.role === "toolResult");

    assert.deepEqual(
        results
            .filter((msg) => !msg.isError)
            .map((msg) => msg.toolName)
            .sort(),
        ["bash", "edit", "read", "write"],
    );
    assert.equal(readFileSync(keep, "utf8"), "edited");
    assert.equal(existsSync(written), true);
    await app.schedules.cancel(id, routine.id);
    rmSync(written, { force: true });
}

test("Host setup enables private Om work in original and fresh chats and routines, but not shared turns", async (t) => {
    const data = mkdtempSync(join(root, "placement-history-"));
    const fixture = scriptedModel((req) => {
        const { role, text } = lastText(req as never);

        if (role !== "user") {
            return fauxAssistantMessage([fauxText("Done.")]);
        }

        if (text.includes("Check Host read.")) {
            return fauxAssistantMessage([fauxToolCall("read", { path: "keep.txt" })], {
                stopReason: "toolUse",
            });
        }

        const shell = fauxToolCall("bash", { command: "echo setup-model-shell" });
        const tools = text.includes("Check routine permissions")
            ? [
                  shell,
                  fauxToolCall("read", { path: "keep.txt" }),
                  fauxToolCall("write", { path: "routine-write.txt", content: "scheduled" }),
                  fauxToolCall("edit", {
                      path: "keep.txt",
                      edits: [{ oldText: "keep", newText: "edited" }],
                  }),
              ]
            : [shell];

        return fauxAssistantMessage(tools, { stopReason: "toolUse" });
    });
    const before = await open(t, data, fixture);
    const { id } = before;
    const nadi = join(before.app.home, "Nadi");

    t.after(() => rmSync(nadi, { recursive: true, force: true }));
    await before.result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-1" } });
    await before.result(placementRoute, { placement: "host" });
    await before.close();

    const host = await open(t, data, fixture);
    const { app, call, result } = host;
    const command = { command: "echo setup-owner-shell" };

    assert.equal(app.onHost(id), true);
    const { id: fresh } = await result(`profile-sessions/${id}`, { requestId: "setup-om" });
    const move = await call(placementRoute, { placement: "docker" });

    assert.equal(move.status, 409);
    assert.match((await move.json()).error, /extra chat/);
    const guest = app.config.addUser("Guest", "guest");

    assert.equal((await call(`c/${id}/shell`, command, guest.token)).status, 404);
    assert.equal((await call(`c/${id}/shell`, command)).status, 200);
    await until(
        async () => (await app.transcripts.allEntries(id, false)).length > 0,
        "Om shell submission",
    );

    for (const chat of [id, fresh]) {
        await say(app, chat, "Check Host tool access.");
        const turn = await (await app.conversation(chat)).context(context);
        const output = turn.messages.findLast((msg) => msg.role === "toolResult" && !msg.isError);

        assert.match(JSON.stringify(output?.content ?? ""), /setup-model-shell/);
    }

    await assertScheduledWork(host);
    await assertScheduledWork({ ...host, id: fresh });
    app.config.addInvite("setup-host-read-guest", {
        role: "guest",
        session: String(fresh),
        createdBy: owner(app).id,
        expiresAt: Date.now() + 60_000,
    });

    try {
        await say(app, fresh, "Check Host read.");
        const turn = await (await app.conversation(fresh)).context(context);
        const read = turn.messages.findLast(
            (msg) => msg.role === "toolResult" && msg.toolName === "read",
        );

        assert.ok(read?.role === "toolResult" && read.isError);
        assert.match(JSON.stringify(read?.content), /eligible private owner turn/);
    } finally {
        app.config.removeInvite("setup-host-read-guest");
    }

    const view = (await result(`${setup}/capabilities`)).where.omPlacement;

    assert.equal(view.changeable, false);
    assert.match(view.reason, /first turn/);
    assert.equal((await call(placementRoute, { placement: "docker" })).status, 409);
});

test("a returned Om refuses Host tools for its original and derived chats even with a Host cwd", async (t) => {
    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => true);
    const data = mkdtempSync(join(root, "placement-deny-"));
    const before = await open(t, data);
    const { id } = before;

    t.after(() => rmSync(join(before.app.home, "Nadi"), { recursive: true, force: true }));
    await before.result("bot-packs", { packs: [], placement: "docker", setupOm: true });
    await before.result(placementRoute, { placement: "host" });
    await before.close();
    const host = await open(t, data);

    await host.result(placementRoute, { placement: "docker" });
    await host.close();

    const { app, call, result } = await open(t, data);

    await result(`c/${id}/configure`, { cwd: work });
    const child = await newSession(app);

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(child)]!.botStartedFrom = Number(id);
    }, context);

    for (const chat of [id, child]) {
        assert.equal(app.onHost(chat), true);
        const allowed = await app.toolPolicies.allows(chat, context);

        for (const tool of ["bash", "read", "write", "edit"]) {
            assert.equal(allowed(tool), false, tool);
        }

        assert.equal((await call(`c/${chat}/shell`, { command: "echo refused" })).status, 403);
    }
});

async function uploadNote(server: Awaited<ReturnType<typeof open>>, id: number) {
    const res = await fetch(`http://127.0.0.1:${server.port}/api/c/${id}/upload?name=note.txt`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${server.app.config.ownerToken}`,
            "X-Nadi": "1",
            "Content-Type": "text/plain",
        },
        body: "keep attachment",
    });

    assert.equal(res.status, 200);

    return res.json();
}

async function assertPendingOmEntriesBlocked(
    server: Awaited<ReturnType<typeof open>>,
    id: number,
    attachment: unknown,
) {
    for (const [path, body] of [
        [
            `c/${id}/submit`,
            { text: "first task", requestId: "blocked-1", attachments: [attachment] },
        ],
        [`profile-sessions/${id}`, { requestId: "p-1" }],
        [`profile-sessions/${id}/submit`, { attempt: "a-1", text: "portada task" }],
        [`c/${id}/shell`, { command: "echo no" }],
        [`c/${id}/schedules`, { when: "every 10m Check later", zone: "UTC" }],
        ["hooks", { name: "hook", target: "main" }],
    ] as const) {
        const res = await server.call(path, body);
        const payload = await res.json();

        assert.equal(res.status, 409, path);
        assert.match(payload.error, /^Om is waiting to move to .*restart/i, path);

        if (path === `profile-sessions/${id}/submit`) {
            assert.equal(payload.disposition, "not-admitted");
        }
    }
}

test("pending Om placement blocks virgin Om entries before effects, allows other bots, and succeeds after restart", async (t) => {
    let dockerProbes = 0;

    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => {
        dockerProbes += 1;

        return false;
    });
    const data = mkdtempSync(join(root, "placement-guard-"));
    const before = await open(t, data);
    const { id } = before;
    const guest = before.app.config.addUser("Guest", "guest");

    t.after(() =>
        rmSync(join(hostRealpath(before.app.home), "Nadi"), { recursive: true, force: true }),
    );
    await before.result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-2" } });
    assert.equal("omPlacement" in (await before.result()), false);
    assert.equal((await before.call(placementRoute)).status, 404);
    assert.equal(
        (await before.call(placementRoute, { placement: "host" }, guest.token)).status,
        403,
    );
    await before.result(placementRoute, { placement: "host" });
    assert.deepEqual((await before.result()).omPlacement, {
        current: "docker",
        changeable: true,
        pending: "host",
    });
    assert.equal(dockerProbes, 0);

    const attachment = await uploadNote(before, Number(id));
    let computerEnvCalls = 0;

    t.mock.method(before.app, "envFor", () => {
        computerEnvCalls += 1;

        throw new Error("Computer env must not be touched while Host move is pending");
    });
    await assertPendingOmEntriesBlocked(before, Number(id), attachment);
    assert.equal(computerEnvCalls, 0);
    assert.equal((await before.app.transcripts.allEntries(id, false)).length, 0);

    const worker = await before.app.bots.create(owner(before.app), {
        name: "Helper",
        kind: "host",
        folder: work,
    });

    await before.result(`c/${worker.id}/configure`, {
        model: { provider: "faux", modelId: "faux-2" },
    });
    assert.equal(
        (await before.call(`c/${worker.id}/submit`, { text: "ok", requestId: "w-1" })).status,
        200,
    );
    await before.close();

    const afterRestart = await open(t, data);

    assert.equal("omPlacement" in (await afterRestart.result()), false);
    assert.deepEqual(await readPlacement(afterRestart), {
        current: "host",
        changeable: true,
        pending: null,
    });
    const retried = await afterRestart.call(`c/${id}/submit`, {
        text: "first task",
        requestId: "after-1",
        attachments: [attachment],
    });

    assert.equal(retried.status, 200);
    await until(
        async () => (await afterRestart.app.transcripts.allEntries(id, false)).length > 0,
        "Host Om accepted retry",
    );
});

test("Host→Docker pending blocks until cancelled, and a used Om with stale pending stays usable", async (t) => {
    t.mock.method(Computer.prototype, "linuxEngineReachable", async () => true);
    const data = mkdtempSync(join(root, "placement-cancel-"));
    const first = await open(t, data);
    const { id } = first;

    t.after(() =>
        rmSync(join(hostRealpath(first.app.home), "Nadi"), { recursive: true, force: true }),
    );
    await first.result(`c/${id}/configure`, { model: { provider: "faux", modelId: "faux-2" } });
    await first.result(placementRoute, { placement: "host" });
    await first.close();

    const host = await open(t, data);

    await host.result(placementRoute, { placement: "docker" });
    assert.equal(
        (await host.call(`c/${id}/submit`, { text: "wait", requestId: "h-block" })).status,
        409,
    );
    assert.equal((await host.app.transcripts.allEntries(id, false)).length, 0);
    assert.deepEqual(await host.result(placementRoute, { placement: "host" }), {
        current: "host",
        changeable: true,
        pending: null,
    });
    assert.equal(
        (await host.call(`c/${id}/submit`, { text: "now go", requestId: "h-ok" })).status,
        200,
    );
    await until(
        async () => (await host.app.transcripts.allEntries(id, false)).length > 0,
        "Host Om admitted after cancel",
    );

    await host.app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.omPlacementRequest = {
            placement: "docker",
            reason: "stale",
        };
    }, context);
    assert.equal((await host.result()).omPlacement.changeable, false);
    assert.equal(
        (await host.call(`c/${id}/submit`, { text: "used om", requestId: "h-used" })).status,
        200,
    );
    assert.equal((await host.result(placementRoute, { placement: "host" })).pending, null);
    assert.equal("omPlacement" in (await host.result()), false);
});
