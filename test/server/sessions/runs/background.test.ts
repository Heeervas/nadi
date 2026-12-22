// Durable host.background: start/read/head/output/list/jobs/stop, pre-spawn launch receipt & restart adoption with
// background.ts off, Computer & eval:// onHost rejection, DPU2 private-owner & hook-relay- taint rejection, and Lancet
// Guard enforcement at launch.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    modelTexts,
    newSession,
    openApp,
    owner,
    quickTimers,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "../../../helpers.ts";
import assert from "node:assert/strict";
import fs, {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc } from "@earendil-works/pi-durable";
import { BackgroundDoc } from "../../../../src/server/storage/docs.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
    minimalSpawnEnv,
    StartCutOff,
    tellBatch,
} from "../../../../src/server/sessions/runs/background.ts";
import { withQuietLimit } from "../../../../src/server/runtime/deadline.ts";
import { createHandler } from "../../../../src/server/http.ts";
import { COMPUTER_HOME } from "../../../../src/server/nadi/computer/computer.ts";
import {
    BACKGROUND_MARKER,
    buildDetachedLaunch,
    LinuxTable,
    PosixProcesses,
    probeSystemdUserScope,
} from "../../../../src/server/runtime/processes.ts";
import { WindowsProcesses } from "../../../../src/server/runtime/windows-processes.ts";
import { hostRealpath } from "../../../../src/server/runtime/paths.ts";
import { requestFor } from "../../../../src/server/sessions/submissions/requests.ts";
import { runningNow } from "../../../../src/server/sessions/runs/running.ts";

const windows = process.platform === "win32";

after(cleanUp);
quickTimers({ "background.ts": [2_000] }, 100);

function fastTiming(app: App, starting = 100) {
    app.background.timing = { look: windows ? 500 : 50, grace: 500, starting, sweep: 5000 };
}

async function assertStopped(
    app: App,
    id: Parameters<App["background"]["aliveNow"]>[0],
    task: Parameters<App["background"]["aliveNow"]>[1],
    pid: number,
) {
    await until(async () => {
        const alive = await app.background.aliveNow(id, task);

        return windows ? alive === false : alive !== true;
    }, "stopped background processes to terminate");

    // Windows stops a whole job, not its launcher PID (which the OS can reuse).
    if (!windows) {
        assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
}

function caseVariant(path: string): string {
    return windows ? path.replace(/work$/, "WORK") : path;
}

async function startServer(app: App) {
    const server = createServer(
        createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            localOwner: false,
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    return {
        close: () => server.close(),
        request: async (path: string, token: string, body?: unknown) => {
            const response = await fetch(`${base}/api/${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: {
                    authorization: `Bearer ${token}`,
                    ...(body === undefined
                        ? {}
                        : { "content-type": "application/json", "x-pocket": "1" }),
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;

            return { status: response.status, data };
        },
    };
}

test("background marker compatibility requires the exact value and name in a disposable process table", () => {
    const proc = mkdtempSync(join(root, "marker-table-"));
    const pid = 123;
    const env = join(proc, String(pid), "environ");
    const table = new LinuxTable(proc);

    mkdirSync(join(proc, String(pid)));

    for (const key of ["PI_POCKET_BACKGROUND", "NADI_BACKGROUND"]) {
        writeFileSync(env, `X_${key}=owned\0${key}=other\0${key}=owned-more\0`);
        assert.equal(table.marked(pid, "owned"), false);
        writeFileSync(env, `UNRELATED=one\0${key}=owned\0UNRELATED_TWO=two\0`);
        assert.equal(table.marked(pid, "owned"), true);
        assert.equal(table.marked(pid + 1, "owned"), false);
    }
});

test("durable start, incremental read, head(), UI output, list/jobs, HTTP routes, and stop", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg core-")));

    let cleanupTask: (() => Promise<unknown>) | undefined;

    t.after(async () => {
        await cleanupTask?.();
        await app.close();
    });
    fastTiming(app);
    const id = await newSession(app, caseVariant(work));
    const server = await startServer(app);

    t.after(() => server.close());
    const item = await app.background.start(id, {
        command: "printf 'first-line\\nsecond-line\\n'; sleep 30",
        notify: false,
        key: "core-start-1",
    });

    cleanupTask = () => app.background.stop(id, item.id).catch(() => undefined);
    assert.equal(item.status, "running");
    assert.ok(item.pid > 0);

    // Wait for output to flush to the log segment.
    await until(async () => {
        const h = await app.background.head(id, item.id);

        return (h?.text ?? "").includes("second-line\n");
    }, "initial lines in log");

    // head() reads from byte 0 without advancing item.read.
    const head1 = await app.background.head(id, item.id);

    assert.equal(head1?.text, "first-line\nsecond-line\n");
    assert.equal(head1?.item.read, 0);

    // UI output() reads without advancing item.read.
    const uiOut = await app.background.output(id, item.id);

    assert.match(uiOut?.text ?? "", /first-line\nsecond-line/);
    assert.equal(uiOut?.item.read, 0);

    // read() advances item.read, and a second read with nothing new returns empty text.
    const read1 = await app.background.read(id, item.id);

    assert.equal(read1?.text, "first-line\nsecond-line\n");
    assert.ok((read1?.item.read ?? 0) > 0);
    const read2 = await app.background.read(id, item.id);

    assert.equal(read2?.text, "");

    // head() still returns the start of the log even after read() advanced.
    const head2 = await app.background.head(id, item.id);

    assert.equal(head2?.text, "first-line\nsecond-line\n");

    // Running now lists the task for the owner, and HTTP routes serve list/jobs/output/stop.
    const running = await runningNow(app, owner(app));

    assert.ok(
        running.some((s) =>
            s.tasks.some(
                (task) => task.kind === "pocket.background" && task.id === Number(item.taskId),
            ),
        ),
    );

    const listRes = await server.request(`c/${id}/background`, app.config.ownerToken);

    assert.equal(listRes.status, 200);
    assert.equal((listRes.data.tasks as { id: string }[])[0]?.id, item.id);

    const jobsRes = await server.request(`c/${id}/background/jobs`, app.config.ownerToken);

    assert.equal(jobsRes.status, 200);
    assert.equal((jobsRes.data.current as { attemptId: string }[])[0]?.attemptId, item.id);

    const outRes = await server.request(
        `c/${id}/background/${item.id}/output`,
        app.config.ownerToken,
    );

    assert.equal(outRes.status, 200);
    assert.match(String(outRes.data.text ?? ""), /first-line/);

    if (windows) {
        // A failed helper returns no termination evidence; the real probe still sees the sleeping job.
        const stop = t.mock.method(WindowsProcesses.prototype, "signal", async () => {});

        try {
            await assert.rejects(app.background.stop(id, item.id), /termination is unconfirmed/i);
            const pending = (await app.background.list(id)).find((task) => task.id === item.id);

            assert.equal(pending?.status, "running");
            assert.equal(pending?.processAlive, true);
        } finally {
            stop.mock.restore();
        }
    }

    const stopRes = await server.request(
        `c/${id}/background/${item.taskId}/stop`,
        app.config.ownerToken,
        {},
    );

    assert.equal(stopRes.status, 200);
    const stopped = (await app.background.list(id)).find((each) => each.id === item.id);

    assert.equal(stopped?.status, "stopped");
    await assertStopped(app, id, stopped!, item.pid);
});

test("the logs of tasks that leave the list, and stray ones, move to kept/ and survive every sweep", async (t) => {
    const dataDir = mkdtempSync(join(root, "bg kept-"));
    const app = await openApp(scriptedModel(), dataDir);

    t.after(() => app.close());
    fastTiming(app);
    app.background.sizes.keepEnded = 1;
    const id = await newSession(app, work);
    const folder = join(dataDir, "background", String(id));
    const kept = join(folder, "kept");
    const ids: string[] = [];

    for (const word of ["one", "two"]) {
        const item = await app.background.start(id, {
            command: `echo trace-${word}`,
            notify: false,
            key: `kept-${word}`,
        });

        ids.push(item.id);
        await until(
            async () => (await app.background.head(id, item.id))?.item.status === "exited",
            `${word} ends`,
        );
    }

    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000);

    writeFileSync(join(folder, "stray.log.aaaaaa"), "stray");
    utimesSync(join(folder, "stray.log.aaaaaa"), old, old);
    await until(async () => {
        await app.background.sweep();

        return existsSync(kept) && readdirSync(kept).some((name) => name.startsWith(ids[0]!));
    }, "the first log moves");
    await app.background.sweep();

    const text = readdirSync(kept)
        .map((name) => readFileSync(join(kept, name), "utf8"))
        .join("");

    assert.match(text, /trace-one/);
    assert.match(text, /stray/);
    assert.doesNotMatch(text, /trace-two/);
    assert.deepEqual(
        readdirSync(folder).filter((name) => name.startsWith(ids[0]!)),
        [],
    );
    assert.match((await app.background.output(id, ids[1]!))?.text ?? "", /trace-two/);
});

test("a sweep trims every log of a folder from one listing of it", async (t) => {
    const dataDir = mkdtempSync(join(root, "bg-listing-"));
    const app = await openApp(scriptedModel(), dataDir);

    t.after(() => app.close());
    const id = await newSession(app, work);
    const folder = join(dataDir, "background", String(id));
    const logs = (ends: string) =>
        ["one", "two"].flatMap((task) => [...ends].map((end) => `${task}.log.aaaaa${end}`));

    mkdirSync(folder, { recursive: true });
    logs("abcd").forEach((name) => writeFileSync(join(folder, name), "0123456789"));
    await app.harness.commit(async (tx) => {
        (await tx.doc(BackgroundDoc, id)).items = {
            one: { id: "one" },
            two: { id: "two" },
        } as never;
    }, context);

    app.background.sizes.maxLog = 30;
    const list = t.mock.method(fs, "readdirSync");

    syncBuiltinESMExports();
    await app.background.sweep();
    list.mock.restore();
    syncBuiltinESMExports();
    assert.equal(list.mock.calls.filter(({ arguments: [path] }) => path === folder).length, 1);
    assert.deepEqual(readdirSync(folder).sort(), logs("bcd"));
});

test("Adjust 3: pre-spawn BackgroundCallDoc prevents double-spawn and restart adopts & stops with background.ts OFF", async (t) => {
    const dataDir = mkdtempSync(join(root, "bg-adopt-"));
    const app1 = await openApp(scriptedModel(), dataDir);

    t.after(() => app1.close());
    fastTiming(app1, 60_000);
    const cwd = mkdtempSync(join(root, "bg-replay-work-"));
    const id = await newSession(app1, cwd);
    const command = "echo launched >> starts; echo adopted-ok; sleep 30";

    // Cut off right after spawn, before `status: "running"` is recorded.
    app1.background.beforeRecord = async () => {
        throw new StartCutOff("simulated crash right after spawn");
    };

    await assert.rejects(
        app1.background.start(id, {
            command,
            notify: false,
            key: "crash-replay-key-1",
        }),
        StartCutOff,
    );
    app1.background.beforeRecord = undefined;

    // Replay with the exact same key returns the already-reserved `starting` attempt without spawning a second process.
    const replayed = await app1.background.start(id, {
        command,
        notify: false,
        key: "crash-replay-key-1",
    });

    assert.equal(replayed.status, "starting");
    assert.equal((await app1.background.list(id)).length, 1);

    // Turn `background.ts` UI/tool extension OFF, then restart the server on the same dataDir.
    await app1.setExtensionEnabled(owner(app1), "background.ts", false);
    await app1.close();

    const app2 = await openApp(scriptedModel(), dataDir);

    t.after(async () => {
        await app2.background.stop(id, replayed.id).catch(() => undefined);
        await app2.close();
    });
    assert.equal(app2.background.running, false, "background.ts extension stays OFF after restart");
    fastTiming(app2, 0);

    // Even with `background.ts` OFF, the core watch task adopts the running process by its marker.
    await until(async () => {
        const listed = await app2.background.list(id);
        const found = listed.find((each) => each.id === replayed.id);

        return found?.status === "running" && found.pid > 0;
    }, "headless watch to adopt the process while background.ts is OFF");
    await until(
        async () =>
            (await app2.background.head(id, replayed.id))?.text.includes("adopted-ok") === true,
        "adopted Bash command wrote its output",
    );

    // Starting a NEW task while `background.ts` is OFF is refused.
    await assert.rejects(
        app2.background.start(id, { command: "echo nope", notify: false }),
        /turned off/i,
    );

    // Stopping the adopted task still works cleanly while `background.ts` is OFF.
    const stopped = await app2.background.stop(id, replayed.id);

    assert.equal(stopped?.status, "stopped");
    await assertStopped(app2, id, stopped!, stopped!.pid);
    assert.equal(readFileSync(join(cwd, "starts"), "utf8").trim(), "launched");
});

test("Adjust 1: rejects Computer (/home/nadi, /nadi, retired /mnt/agents-workspaces), eval://, subagents, and pre-spawn cwd moves", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg-placement-")));

    t.after(() => app.close());
    fastTiming(app);

    // Computer /home/noid session (`onHost` is false even though cwd has no URI scheme).
    const computerHomeId = await newSession(app, COMPUTER_HOME);

    assert.equal(app.onHost(computerHomeId), false);
    await assert.rejects(
        app.background.start(computerHomeId, { command: "echo escape", notify: false }),
        /Host sessions/i,
    );
    await assert.rejects(app.background.list(computerHomeId), /Host sessions/i);

    // Computer workspace `/nadi/bots/...` session.
    const computerWsId = await newSession(app, "/nadi/bots/worker-1");

    assert.equal(app.onHost(computerWsId), false);
    await assert.rejects(
        app.background.start(computerWsId, { command: "echo escape", notify: false }),
        /Host sessions/i,
    );

    // Retired `/mnt/agents-workspaces/...` stored session stays claimed as Computer (never Host!).
    const retiredId = await newSession(app);

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, retiredId)).cwd = "/mnt/agents-workspaces/worker-1";
    }, context);
    assert.equal(app.onHost(retiredId), false);
    await assert.rejects(
        app.background.start(retiredId, { command: "echo escape", notify: false }),
        /Host sessions/i,
    );

    // eval:// session.
    const evalId = await newSession(app);

    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, evalId)).cwd = "eval://trial-1";
    }, context);
    assert.equal(app.onHost(evalId), false);
    await assert.rejects(
        app.background.start(evalId, { command: "echo eval-escape", notify: false }),
        /Host sessions/i,
    );

    // Recheck placement immediately before spawn: moving cwd off-Host during beforeSpawn aborts without spawning.
    const movingId = await newSession(app);

    app.background.beforeSpawn = async () => {
        await app.harness.commit(async (tx) => {
            (await tx.doc(AgentDoc, movingId)).cwd = COMPUTER_HOME;
        }, context);
    };

    await assert.rejects(
        app.background.start(movingId, { command: "echo late-escape", notify: false }),
        /Host sessions/i,
    );
    app.background.beforeSpawn = undefined;
});

test("Adjust 1: rejects guests, invites, shared sessions, and hook-relay- tainted turns on start, log reads, and stops", async (t) => {
    const toolErrors: string[] = [];
    const actionsToTry: Array<Record<string, string>> = [];
    const app = await openApp(
        scriptedModel((req) => {
            const { role, text } = lastText(req as never);

            if (role === "toolResult") {
                toolErrors.push(text);

                return fauxAssistantMessage([fauxText("recorded")]);
            }

            const next = actionsToTry.shift();

            if (next !== undefined) {
                return fauxAssistantMessage([fauxToolCall("background", next)], {
                    stopReason: "toolUse",
                });
            }

            return fauxAssistantMessage([fauxText("ok")]);
        }),
        mkdtempSync(join(root, "bg-auth-")),
    );

    t.after(() => app.close());
    fastTiming(app);
    const id = await newSession(app);
    const server = await startServer(app);

    t.after(() => server.close());

    const startOwnerTask = async () => {
        const task = await app.background.start(id, {
            command: "echo secret-host-log; sleep 30",
            notify: false,
        });

        t.after(() => app.background.stop(id, task.id).catch(() => undefined));
        await until(
            async () =>
                (await app.background.head(id, task.id))?.text.includes("secret-host-log") === true,
            "log flushed",
        );

        return task;
    };

    const sharedTask = await startOwnerTask();

    // 1. Active session invite blocks start, read, head, output, list, stop, and HTTP routes.
    app.config.addInvite("invite-bg-1", {
        role: "guest",
        session: String(id),
        expiresAt: app.now() + 3_600_000,
        createdBy: owner(app).id,
    });
    await assert.rejects(
        app.background.start(id, { command: "echo no", notify: false }),
        /private owner sessions/i,
    );
    await assert.rejects(app.background.read(id, sharedTask.id), /private owner sessions/i);
    await assert.rejects(app.background.head(id, sharedTask.id), /private owner sessions/i);
    await assert.rejects(app.background.stop(id, sharedTask.id), /private owner sessions/i);
    assert.equal(
        (await server.request(`c/${id}/background/${sharedTask.id}/output`, app.config.ownerToken))
            .status,
        403,
    );
    app.config.removeInvite("invite-bg-1");

    // 2. Guest user (shared session) cannot list, read, stop, or see it on Running now.
    const { user: guest, token: guestToken } = app.config.addUser("Guest", "guest", [String(id)]);

    assert.equal((await server.request(`c/${id}/background`, guestToken)).status, 403);
    assert.equal(
        (await server.request(`c/${id}/background/${sharedTask.id}/output`, guestToken)).status,
        403,
    );
    assert.equal(
        (await server.request(`c/${id}/background/${sharedTask.taskId}/stop`, guestToken, {}))
            .status,
        403,
    );
    const guestRunning = await runningNow(app, guest);

    assert.equal(
        guestRunning.some((s) => s.tasks.some((each) => each.kind === "pocket.background")),
        false,
        "guest never sees background tasks on Running now",
    );
    // The watch must stop the owner's task when the session loses privacy.
    await until(
        async () =>
            (await app.harness.snapshot(BackgroundDoc, id, context))?.items[sharedTask.id]
                ?.status === "stopped",
        "the watch to stop the shared session's task",
    );
    app.config.removeUser(guest.id);

    const stopped = await app.background.head(id, sharedTask.id);

    assert.match(stopped?.item.why ?? "", /no longer a private Host owner session/);

    // 3. Multi-hop `hook-relay-` external taint blocks start, output, list, and stop inside a model turn.
    const task = await startOwnerTask();

    await loadTools(app, id, "background");

    const submitTainted = async (args: Record<string, string>, suffix: string) => {
        actionsToTry.push(args);
        const before = toolErrors.length;
        const conv = await app.conversation(id);
        const submissionId = await app.harness.commit(
            (tx) =>
                conv.admit(tx, {
                    type: "input",
                    content: `external relay ${suffix}`,
                    whenBusy: "followUp",
                    requestId: requestFor(owner(app).id, `hook-relay-${suffix}`),
                }),
            context,
        );

        await (await app.harness.submission(submissionId, context))!.wait(context);
        assert.equal(toolErrors.length, before + 1);
        assert.match(toolErrors.at(-1) ?? "", /private owner turn|webhook\/watch\/relay/i);
    };

    await submitTainted({ action: "start", command: "echo pwned" }, "start-1");
    await submitTainted({ action: "output", id: task.id }, "read-1");
    await submitTainted({ action: "list" }, "list-1");
    await submitTainted({ action: "stop", id: task.id }, "stop-1");

    // A real guard must not fall back to an unguarded stop when its expected attempt is blank.
    actionsToTry.push({ action: "stop", id: task.id, jobId: "job-1", expectedAttempt: "" });
    await say(app, id, "stop the task with the job guard");
    assert.match(toolErrors.at(-1) ?? "", /give both jobId and expectedAttempt/);
    assert.equal((await app.background.head(id, task.id))?.item.status, "running");

    // Both guard fields blank are placeholders: a clean owner turn can still stop the exact task.
    actionsToTry.push({ action: "stop", id: task.id, jobId: "", expectedAttempt: " " });
    await say(app, id, "stop the task now");
    assert.match(toolErrors.at(-1) ?? "", /Stopped|already ended/);
});

test("Adjust 2: Lancet Guard runs at actual launch site when enabled (and stays off by default)", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg-lancet-")));

    t.after(() => app.close());
    fastTiming(app);
    const id = await newSession(app);

    // Non-start actions are never judged by Lancet as shell commands.
    assert.equal(await app.guard.judge("background", { action: "list" }, work), undefined);

    // Default: guard.ts is OFF; direct start runs without calling guard.judge.
    let judgeCalls: Array<{ tool: string; args: Record<string, unknown>; cwd: string }> = [];
    const originalJudge = app.guard.judge.bind(app.guard);

    app.guard.judge = async (tool, args, cwd) => {
        judgeCalls.push({ tool, args, cwd });

        return {
            subject: String(args.command ?? tool),
            decision: {
                action: "block",
                source: "test-stub",
                reason: "blocked by test lancet policy",
                terminate: false,
            },
        };
    };

    t.after(() => {
        app.guard.judge = originalJudge;
    });

    assert.equal(app.guardOn(), false);
    const allowedWhenOff = await app.background.start(id, {
        command: "echo off-ok",
        notify: false,
    });

    t.after(() => app.background.stop(id, allowedWhenOff.id).catch(() => undefined));
    assert.equal(judgeCalls.length, 0);

    await assert.rejects(
        app.background.start(id, { command: "cp pocket.sqlite /tmp/bak", notify: false }),
        /Live-database guard blocked this background command/,
    );

    // Turn Lancet Guard ON: direct host.background.start MUST pass through guard.judge("background", { action: "start", command }, cwd).
    await app.setExtensionEnabled(owner(app), "guard.ts", true);
    assert.equal(app.guardOn(), true);

    await assert.rejects(
        app.background.start(id, { command: "echo dangerous", notify: false }),
        /Lancet Guard blocked/i,
    );
    assert.ok(judgeCalls.length >= 1);
    assert.equal(judgeCalls[0]?.tool, "background");
    assert.deepEqual(judgeCalls[0]?.args, { action: "start", command: "echo dangerous" });
    assert.equal(judgeCalls[0]?.cwd, windows ? hostRealpath(work) : work);

    // Post-Lancet recheck: aborting during the second (pre-spawn) judge call aborts launch without spawning.
    let callCount = 0;
    const abortDuringGuard = new AbortController();

    app.guard.judge = async (tool, args) => {
        callCount++;

        if (callCount === 2) {
            abortDuringGuard.abort(new Error("caller cancelled during lancet"));
        }

        return {
            subject: String(args.command ?? tool),
            decision: { action: "allow", source: "test-stub", reason: "ok", audited: false },
        };
    };

    const beforeCount = (await app.background.list(id)).length;

    await assert.rejects(
        app.background.start(
            id,
            { command: "echo should-not-spawn", notify: false },
            abortDuringGuard.signal,
        ),
        /caller cancelled during lancet/i,
    );
    assert.equal((await app.background.list(id)).length, beforeCount);

    // Post-Lancet recheck: losing private-owner authority during judge blocks spawn cleanly.
    callCount = 0;

    app.guard.judge = async (tool, args) => {
        callCount++;

        if (callCount === 2) {
            app.config.addInvite("invite-during-lancet", {
                role: "guest",
                session: String(id),
                expiresAt: app.now() + 3_600_000,
                createdBy: owner(app).id,
            });
        }

        return {
            subject: String(args.command ?? tool),
            decision: { action: "allow", source: "test-stub", reason: "ok", audited: false },
        };
    };

    await assert.rejects(
        app.background.start(id, { command: "echo should-not-spawn-invited", notify: false }),
        /private owner sessions/i,
    );
    app.config.removeInvite("invite-during-lancet");
    assert.equal((await app.background.list(id)).length, beforeCount);

    if (windows) {
        // The second Lancet check is the suspended helper's ready handshake. Revoke the live turn there.
        callCount = 0;
        t.mock.method(app, "isPrivateOwnerAutomationTurn", async () => callCount < 2);

        app.guard.judge = async (tool, args) => {
            callCount++;

            return {
                subject: String(args.command ?? tool),
                decision: { action: "allow", source: "test-stub", reason: "ok", audited: false },
            };
        };

        await assert.rejects(
            app.background.start(id, {
                command: "echo should-not-spawn-after-turn-change",
                notify: false,
                taskId: allowedWhenOff.taskId,
            }),
            /private owner turn/i,
        );
        assert.equal((await app.background.list(id)).length, beforeCount);
    }
});

test("Sol fixes: Host bot explicit-only opt-in, minimal sanitized env, status-only completion notice, and pre-memo auth", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg-sol-")));

    t.after(() => app.close());
    fastTiming(app);
    const me = owner(app);

    // 1. Host bots do NOT receive `background` by default; only when explicitly granted.
    const { id: botId } = await app.bots.create(me, {
        name: "HostWorker",
        role: "Works on Host",
        kind: "host",
        folder: work,
    });

    assert.equal((await app.toolPolicies.allows(botId, context))("background"), false);
    await app.toolPolicies.save(me, botId, { tools: ["background"] });
    assert.equal((await app.toolPolicies.allows(botId, context))("background"), true);

    // 2. Detached background child receives minimal sanitized env (never inherits service secrets).
    const id = await newSession(app);
    const prevSecret = process.env.TEST_SERVICE_SECRET;

    process.env.TEST_SERVICE_SECRET = "top-secret-bearer-token";
    t.after(() => {
        if (prevSecret === undefined) {
            delete process.env.TEST_SERVICE_SECRET;
        } else {
            process.env.TEST_SERVICE_SECRET = prevSecret;
        }
    });

    const envTask = await app.background.start(id, {
        command: 'printf \'SECRET=%s|PATH=%s\\n\' "$TEST_SERVICE_SECRET" "$PATH"',
        notify: false,
    });

    t.after(() => app.background.stop(id, envTask.id).catch(() => undefined));
    await until(
        async () => ((await app.background.head(id, envTask.id))?.text ?? "").includes("|PATH="),
        "sanitized env output",
    );
    const envOut = (await app.background.head(id, envTask.id))?.text ?? "";

    assert.match(envOut, /^SECRET=\|PATH=.+/);
    assert.equal(envOut.includes("top-secret-bearer-token"), false);

    // 3. Automatic [background] completion notice is status-only (never embeds raw output into transcript).
    const secretSentinel = "SUPER_SECRET_HOST_LOG_OUTPUT_999";
    const noticeTask = await app.background.start(id, {
        command: "printf '%s%s\\n' SUPER_SECRET_HOST _LOG_OUTPUT_999",
        notify: true,
    });

    assert.equal(noticeTask.explicitNotify, true);
    assert.equal(envTask.explicitNotify, undefined);
    const ended = { ...noticeTask, endedAt: 1, untold: true as const };
    const items = {
        a: { ...ended, id: "a", delegation: "r1" },
        b: { ...ended, id: "b", delegation: "r2" },
        c: { ...ended, id: "c", delegation: "r1" },
    };

    assert.deepEqual(
        tellBatch(items, "a")?.batch.map((row) => row.id),
        ["a", "c"],
    );
    await until(async () => {
        const texts = await modelTexts(app, id);

        return texts.some((entry) => entry.includes(`[background] Task ${noticeTask.id}`));
    }, "status-only completion notice in transcript");

    const transcript = (await modelTexts(app, id)).join("\n");

    assert.match(
        transcript,
        new RegExp(`\\[background\\] Task ${noticeTask.id} exited with code 0`),
    );
    assert.match(transcript, /action output/);
    assert.equal(
        transcript.includes(secretSentinel),
        false,
        "raw command output must never be embedded in automatic transcript notice",
    );

    // 4. Direct authorize() gate (used before cached memo output replies) rejects invited sessions.
    app.config.addInvite("invite-memo-gate", {
        role: "guest",
        session: String(id),
        expiresAt: app.now() + 3_600_000,
        createdBy: me.id,
    });
    await assert.rejects(app.background.authorize(id), /private owner sessions/i);
    app.config.removeInvite("invite-memo-gate");
});

test("deadline.withQuietLimit stops a silent command and allows chatty or explicit-timeout commands", async () => {
    const base = new NodeExecutionEnv({ cwd: work });
    const env = withQuietLimit(base, () => 250);

    const silent = await env.exec("sleep 5", undefined, context);

    assert.equal(silent.ok, false);
    assert.match(silent.error.message, /printed nothing/i);

    let explicitOut = "";
    const explicit = await env.exec(
        "sleep 0.4; echo ok",
        {
            timeout: 5,
            onOutput: (chunk) => {
                explicitOut += chunk;
            },
        },
        context,
    );

    assert.equal(explicit.ok, true);
    assert.equal(explicit.value.exitCode, 0);
    assert.match(explicitOut, /ok/);
});

test("Windows watcher retries failed automatic stops with bounded backoff until the job probe is empty", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg-win-retry-")));

    t.after(() => app.close());
    app.background.timing = { look: 50, grace: 100, starting: 100, sweep: 5000 };

    const jobs = new Map<string, { alive: boolean; failStops: number; stops: number[] }>();

    app.background.setProcessesForTest(
        new WindowsProcesses({
            shell: async () => "/bin/sh",
            probe: async () => {},
            launch: async (input, authorize) => {
                await authorize?.();
                jobs.set(input.name, { alive: true, failStops: 2, stops: [] });

                return 222;
            },
            member: async (name) => (jobs.get(name)?.alive ? 222 : 0),
            stop: async (name) => {
                const state = jobs.get(name)!;

                state.stops.push(performance.now());

                if (state.failStops > 0) {
                    state.failStops--;

                    throw new Error("transient stop failure");
                }

                state.alive = false;
            },
        }),
    );

    const id = await newSession(app, work);

    app.background.limits.taskQuietMs = 60;
    const quiet = await app.background.start(id, {
        command: "sleep 30",
        notify: false,
        key: "win-quiet-retry",
    });
    const quietName = `Global\\NadiBackground-${quiet.windowsJob}`;

    await until(() => (jobs.get(quietName)?.stops.length ?? 0) >= 1, "first automatic stop");
    const unconfirmed = (await app.background.list(id)).find((row) => row.id === quiet.id);

    assert.equal(unconfirmed?.status, "running");
    assert.equal(unconfirmed?.processAlive, true);

    await until(
        async () =>
            (await app.background.list(id)).find((row) => row.id === quiet.id)?.status ===
            "stopped",
        "quiet limit stop confirmed after retries",
    );

    const quietRecord = jobs.get(quietName)!;

    assert.equal(quietRecord.stops.length, 3);
    assert.ok(
        quietRecord.stops[2]! - quietRecord.stops[1]! >=
            quietRecord.stops[1]! - quietRecord.stops[0]! - 15,
        "backoff grows between retries",
    );
    const quietAfter = (await app.background.list(id)).find((row) => row.id === quiet.id)!;

    assert.equal(quietAfter.processAlive, false);
    assert.match(quietAfter.why ?? "", /quiet limit/);

    const shared = await app.background.start(id, {
        command: "sleep 30",
        quietMinutes: 0,
        notify: false,
        key: "win-private-retry",
    });
    const sharedName = `Global\\NadiBackground-${shared.windowsJob}`;

    jobs.get(sharedName)!.failStops = 1;
    app.config.addInvite("win-retry-invite", {
        role: "guest",
        session: String(id),
        expiresAt: app.now() + 60_000,
        createdBy: owner(app).id,
    });

    await until(
        () => !jobs.get(sharedName)?.alive,
        "privacy loss automatic stop retries until empty",
    );
    await until(
        async () =>
            (await app.harness.snapshot(BackgroundDoc, id, context))?.items[shared.id]?.status ===
            "stopped",
        "privacy loss termination confirmed after empty probe",
    );
    const sharedAfter = (await app.harness.snapshot(BackgroundDoc, id, context))?.items[shared.id];

    assert.equal(sharedAfter?.processAlive, false);
    assert.match(sharedAfter?.why ?? "", /no longer a private Host owner session/);
    assert.equal(jobs.get(sharedName)!.stops.length, 2);
});

test("Windows watcher does not fire redundant stops when the job probe is inconclusive", async (t) => {
    const app = await openApp(scriptedModel(), mkdtempSync(join(root, "bg-win-inconclusive-")));

    t.after(() => app.close());
    app.background.timing = { look: 40, grace: 100, starting: 100, sweep: 5000 };

    let probes = 0;
    let stops = 0;
    let inconclusive = true;

    app.background.setProcessesForTest(
        new WindowsProcesses({
            shell: async () => "/bin/sh",
            probe: async () => {},
            launch: async (_input, authorize) => {
                await authorize?.();

                return 333;
            },
            member: async () => {
                if (stops === 0) {
                    return 333;
                }

                probes++;

                if (inconclusive) {
                    throw new Error("probe unavailable");
                }

                return 0;
            },
            stop: async () => {
                stops++;
            },
        }),
    );

    const id = await newSession(app, work);

    app.background.limits.taskQuietMs = 50;
    const task = await app.background.start(id, {
        command: "sleep 30",
        notify: false,
        key: "win-inconclusive",
    });

    await until(() => probes >= 4, "multiple inconclusive polls after first stop");
    const during = (await app.background.list(id)).find((row) => row.id === task.id);

    assert.equal(stops, 1);
    assert.equal(during?.status, "running");
    assert.equal(during?.processAlive, undefined);

    inconclusive = false;
    await until(
        async () =>
            (await app.background.list(id)).find((row) => row.id === task.id)?.status === "stopped",
        "stop confirmed once probe succeeds",
    );
    assert.equal(stops, 1);
});

test("systemd user scope launcher preserves XDG_*, strips injected DBUS, falls back before spawn, and never double-spawns", async () => {
    const childEnv = minimalSpawnEnv("linux", {
        PATH: "/usr/bin:/bin",
        XDG_RUNTIME_DIR: "/run/user/1000",
        XDG_CONFIG_HOME: "/home/u/.config",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        SECRET_TOKEN: "never-pass",
    });

    assert.equal(childEnv.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(childEnv.XDG_CONFIG_HOME, "/home/u/.config");
    assert.equal(childEnv.DBUS_SESSION_BUS_ADDRESS, undefined);
    assert.equal(childEnv.SECRET_TOKEN, undefined);

    const hostEnv = {
        PATH: "/usr/bin:/bin",
        INVOCATION_ID: "svc-invocation-1",
        XDG_RUNTIME_DIR: "/run/user/1000",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    };
    const scoped = buildDetachedLaunch(
        "bash",
        'echo "$HOME ${PIPESTATUS[@]}"',
        childEnv,
        true,
        hostEnv,
    );

    assert.equal(scoped.command, "systemd-run");
    assert.deepEqual(scoped.args, [
        "--user",
        "--scope",
        "--quiet",
        "--expand-environment=no",
        "--",
        "env",
        "-u",
        "DBUS_SESSION_BUS_ADDRESS",
        "--",
        "bash",
        "-c",
        'echo "$HOME ${PIPESTATUS[@]}"',
    ]);
    assert.equal(scoped.env.DBUS_SESSION_BUS_ADDRESS, "unix:path=/run/user/1000/bus");
    assert.equal(scoped.env.XDG_RUNTIME_DIR, "/run/user/1000");
    assert.equal(probeSystemdUserScope({ PATH: "/usr/bin:/bin" }), false);

    // Preflight unavailable: falls back deterministically to direct bash before spawning.
    const calls: string[] = [];
    const fallbackProcs = new PosixProcesses(new LinuxTable(), {
        platform: "linux",
        hostEnv,
        probe: () => false,
        spawn: ((cmd: string) => {
            calls.push(cmd);

            return { pid: 12345, exitCode: null, signalCode: null, on() {}, unref() {} };
        }) as never,
    });
    const ref = { pid: 0, marker: "m1", files: "", startedAt: Date.now() };

    await fallbackProcs.spawn("true", work, childEnv, ref);
    assert.deepEqual(calls, ["bash"]);

    // Post-preflight ambiguous/failed spawn: throws cleanly and never retries with direct bash.
    let spawnCount = 0;
    const failingProcs = new PosixProcesses(new LinuxTable(), {
        platform: "linux",
        hostEnv,
        probe: () => true,
        spawn: (() => {
            spawnCount++;

            return { pid: undefined, exitCode: null, signalCode: null, on() {}, unref() {} };
        }) as never,
    });

    await assert.rejects(failingProcs.spawn("true", work, childEnv, ref), /systemd user scope/i);
    assert.equal(spawnCount, 1);
});

test("Linux systemd user scope preserves pid/pgid/sid, startTicks, marker, cgroup scope, and stop behavior", async (t) => {
    const liveHostEnv = { ...process.env, INVOCATION_ID: "nadi-test-scope" };

    if (process.platform !== "linux" || !probeSystemdUserScope(liveHostEnv)) {
        t.skip("systemd user scope probe unavailable on this host");

        return;
    }

    const table = new LinuxTable();
    const procs = new PosixProcesses(table, { platform: "linux", hostEnv: liveHostEnv });
    const outFile = join(mkdtempSync(join(root, "bg-scope-")), "env.txt");
    const marker = `scope-${Date.now()}`;
    const env = { ...minimalSpawnEnv("linux", process.env), [BACKGROUND_MARKER]: marker };
    const liveRef: {
        pid: number;
        startTicks?: number;
        marker: string;
        files: string;
        startedAt: number;
    } = { pid: 0, marker, files: "", startedAt: Date.now() };
    const spawned = await procs.spawn(
        `printf 'DBUS=%s|XDG=%s|MARK=%s' "$DBUS_SESSION_BUS_ADDRESS" "$XDG_RUNTIME_DIR" "$NADI_BACKGROUND" > '${outFile}'; sleep 30`,
        work,
        env,
        liveRef,
    );

    liveRef.pid = spawned.pid;
    liveRef.startTicks = spawned.start;

    try {
        await until(
            () => existsSync(outFile) && readFileSync(outFile, "utf8").length > 0,
            "scope output",
        );
        const stat = table.stat(spawned.pid);
        const cgroup = readFileSync(`/proc/${spawned.pid}/cgroup`, "utf8").trim();

        assert.ok(stat !== undefined);
        assert.equal(stat.pgid, spawned.pid);
        assert.equal(stat.sid, spawned.pid);
        assert.equal(stat.start, spawned.start);
        assert.match(cgroup, /\.scope$/m);
        assert.ok(!cgroup.includes("nadi.service"));
        assert.equal(
            readFileSync(outFile, "utf8"),
            `DBUS=|XDG=${process.env.XDG_RUNTIME_DIR ?? ""}|MARK=${marker}`,
        );
        assert.deepEqual(await procs.members(liveRef, true), [spawned.pid]);
    } finally {
        await procs.signal(liveRef, "SIGKILL");
        await until(async () => (await procs.members(liveRef, true))?.length === 0, "scope stop");
    }
});

test("idle watchdog preserves elapsed quiet time across restart instead of resetting", async (t) => {
    const dir = mkdtempSync(join(root, "bg-quiet-restart-"));
    const app1 = await openApp(scriptedModel(), dir);
    let activeApp: App | undefined = app1;

    t.after(async () => {
        await activeApp?.close();
    });

    app1.background.timing = { look: 40, grace: 100, starting: 100, sweep: 5000 };
    const id = await newSession(app1, work);
    const task = await app1.background.start(id, {
        command: "sleep 30",
        quietMinutes: 1,
        notify: false,
        key: "quiet-restart",
    });

    await until(
        async () =>
            (await app1.background.list(id)).find((row) => row.id === task.id)?.status ===
            "running",
        "silent task running before restart",
    );
    await app1.harness.commit(async (tx) => {
        const stored = (await tx.doc(BackgroundDoc, id)).items[task.id]!;
        const past = Date.now() - 59_700;

        stored.startedAt = past;
        stored.lastOutputAt = past;
    }, context);
    await app1.close();
    activeApp = undefined;

    const app2 = await openApp(scriptedModel(), dir);

    activeApp = app2;
    app2.background.timing = { look: 40, grace: 100, starting: 100, sweep: 5000 };
    await until(
        async () =>
            (await app2.background.list(id)).find((row) => row.id === task.id)?.status ===
            "stopped",
        "recovered watcher stops already-quiet task without resetting 60s timer",
        5_000,
    );
    const stopped = (await app2.background.list(id)).find((row) => row.id === task.id);

    assert.equal(stopped?.timedOut, true);
    assert.match(stopped?.why ?? "", /quiet limit/);
});
