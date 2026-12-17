// Worktrees: a session or a fork works in a git checkout of its own, made from the folder as it is, and removable.
import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, type SubmissionId } from "@earendil-works/pi-durable";
import {
    findWorkConflict,
    resolveResourceKey,
    worktreeResourceKey,
} from "../../../src/server/nadi/bots/coordination/work-guard.ts";
import { ScheduleDoc, SessionsDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";
import { git } from "../../../src/server/work/code/git.ts";

/** Asked to, the model writes a file in its folder. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText("written")]);
    }

    if (text.endsWith("write the plan")) {
        return fauxAssistantMessage(
            [fauxToolCall("write", { path: "plan.md", content: "approach B\n" })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("work slowly")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 5" })], {
            stopReason: "toolUse",
        });
    }

    if (text.endsWith("start a helper")) {
        return fauxAssistantMessage(
            [fauxToolCall("team", { ...QUICK_HELPER, message: "look around" })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const QUICK_HELPER = { action: "start", mode: "quick", name: "helper" };
let app: App;
const repo = join(root, "repo");
const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

before(async () => {
    mkdirSync(join(repo, "app"), { recursive: true });
    gitIn(repo, "init", "-q");
    gitIn(repo, "config", "user.email", "t@example.com");
    gitIn(repo, "config", "user.name", "T");
    writeFileSync(join(repo, "app", "main.ts"), "export const answer = 1;\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-qm", "init");
    // Uncommitted work, a new file, and an ignored one: the first two come along into a worktree.
    writeFileSync(join(repo, "app", "main.ts"), "export const answer = 2;\n");
    writeFileSync(join(repo, "app", "notes.md"), "new notes\n");
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "big.js"), "ignored\n");
    app = await openApp(scriptedModel(route));
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("managed git ignores inherited repository overrides but keeps the author", async (t) => {
    const other = join(root, "wrong-repo");

    t.mock.property(process, "env", {
        ...process.env,
        GIT_DIR: other,
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: other,
        GIT_OBJECT_DIRECTORY: other,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: other,
        GIT_COMMON_DIR: other,
        GIT_SUPER_PREFIX: other,
        GIT_AUTHOR_NAME: "Test Author",
    });
    assert.equal((await git(repo, ["rev-parse", "--show-toplevel"])).trim(), repo);
    assert.equal((await git(repo, ["ls-files", "app"])).trim(), "app/main.ts");
    assert.match(await git(repo, ["var", "GIT_AUTHOR_IDENT"]), /^Test Author </);
    assert.equal(process.env.GIT_DIR, other);
});

test("a session in its own worktree starts with the folder as it is, on a branch of its own, and works apart", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        title: "Try B",
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const worktree = app.sessionMeta(id)!.worktree!;

    assert.match(worktree.branch, /^nadi\/try-b-[0-9a-f]{6}$/);
    assert.equal(worktree.source, join(repo, "app"));
    assert.ok(worktree.path.startsWith(join(root, "data", "worktrees")));
    const cwd = app.cwdOf(id);

    assert.equal(cwd, join(worktree.path, "app"), "the same folder within the repository");
    assert.equal(
        readFileSync(join(cwd, "main.ts"), "utf8"),
        "export const answer = 2;\n",
        "uncommitted changes came along",
    );
    assert.equal(
        readFileSync(join(cwd, "notes.md"), "utf8"),
        "new notes\n",
        "new files came along",
    );
    assert.equal(existsSync(join(worktree.path, "node_modules")), false, "ignored files did not");
    assert.equal(gitIn(cwd, "rev-parse", "--abbrev-ref", "HEAD"), worktree.branch);

    await say(app, id, "write the plan");
    assert.equal(existsSync(join(cwd, "plan.md")), true);
    assert.equal(
        existsSync(join(repo, "app", "plan.md")),
        false,
        "the original folder is untouched",
    );
});

test("release preserves local work, then keeps the clean branch and read-only transcript", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    await say(app, id, "write the plan");
    const cwd = app.cwdOf(id);
    const worktree = app.sessionMeta(id)!.worktree!;
    const release = () => app.commands.removeWorktree(id, owner(app), true);

    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-qm", "keep plan");
    const report = join(worktree.path, "node_modules/report");

    mkdirSync(join(worktree.path, "node_modules"));
    writeFileSync(report, "important");
    await assert.rejects(release(), /git-ignored/);
    assert.equal(readFileSync(report, "utf8"), "important");
    rmSync(report);
    writeFileSync(join(cwd, "new"), "new");
    await assert.rejects(release(), /uncommitted/);
    rmSync(join(cwd, "new"));
    writeFileSync(join(cwd, "main.ts"), "changed");
    await assert.rejects(release(), /uncommitted/);
    gitIn(cwd, "restore", "main.ts");
    gitIn(cwd, "switch", "-qc", "other-branch");
    await assert.rejects(release(), /branch changed/);
    gitIn(cwd, "switch", "-q", worktree.branch);
    const schedule = await app.commands.schedule(id, owner(app), { when: "in 2h check the plan" });
    const session = await app.conversation(id);

    await assert.rejects(release(), /active.*schedule/);
    assert.ok(existsSync(worktree.path));
    assert.equal(app.sessionMeta(id)?.worktree?.release, undefined);
    await app.commands.cancelSchedule(id, owner(app), schedule.id);
    await release();
    assert.equal(existsSync(worktree.path), false);
    assert.equal(app.sessionMeta(id)?.worktree?.release, "released");
    assert.equal(app.cwdOf(id), cwd);
    assert.ok((await modelTexts(app, id)).some((text) => text.includes("write the plan")));
    await assert.rejects(
        app.commands.submit(id, owner(app), { text: "again", requestId: "again" }),
        /read-only/,
    );
    await assert.rejects(app.commands.resend(id, owner(app), { entryId: 1 }), /read-only/);
    await assert.rejects(app.commands.sendHeld(id, owner(app)), /read-only/);
    // A stale schedule from before the release guard must still fail at admission.
    await app.harness.commit(async (tx) => {
        (await tx.doc(ScheduleDoc, id)).items[schedule.id] = schedule;
    }, context);
    await assert.rejects(app.schedules.runNow(id, schedule.id), /read-only/);
    // Even recreating the folder must not re-enable the session.
    mkdirSync(cwd, { recursive: true });
    await assert.rejects(
        app.background.start(id, { command: "echo hi", requestedBy: owner(app).id }),
        /read-only/,
    );
    await assert.rejects(
        session.submit({ type: "input", content: "background" }, context),
        /read-only/,
    );
    await assert.rejects(
        app.harness.commit((tx) => session.admit(tx, { type: "input", content: "wake" }), context),
        /read-only/,
    );
    assert.match(gitIn(repo, "branch", "--list", worktree.branch), new RegExp(worktree.branch));
});

test("a recorded legacy branch is verified and kept when its checkout is removed", async () => {
    const branch = "pocket/recorded";
    const path = join(app.managedStorage.root("worktrees"), "recorded-worktree");
    const source = join(repo, "app");

    gitIn(repo, "worktree", "add", "-qb", branch, path);
    const commit = gitIn(path, "rev-parse", "HEAD");

    app.managedStorage.recordWorktree("recorded-worktree");
    const id = await newSession(app, path);

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.worktree = { branch, path, source };
    }, context);
    await app.commands.removeWorktree(id, owner(app));
    assert.equal(existsSync(path), false);
    assert.equal(gitIn(repo, "rev-parse", `refs/heads/${branch}`), commit);
});

test("a worktree Pi is working in stays until Pi stops", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "work slowly",
        requestId: "slow",
    });

    await until(() => app.isBusy(id), "Pi to start");
    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /Pi is working in the worktree/,
    });
    await app.commands.abort(id, owner(app));
    await (await app.harness.submission(submissionId, context))!.wait(context);
    await until(() => !app.isBusy(id), "Pi to stop");
    const cwd = app.cwdOf(id);

    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-qm", "saved");
    await app.commands.removeWorktree(id, owner(app), true);
});

test("a worktree another session reaches through a symbolic link stays too", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });
    const link = join(root, "worktree-link");

    symlinkSync(app.sessionMeta(id)!.worktree!.path, link, "dir");
    await newSession(app, link);
    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /works in this worktree too/,
    });
});

test("a worktree another session works in stays, and its session and helpers become read-only together", async () => {
    const { id } = await app.commands.createSession(owner(app), {
        cwd: join(repo, "app"),
        worktree: true,
    });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const worktree = app.sessionMeta(id)!.worktree!;

    await say(app, id, "start a helper");
    await until(
        async () =>
            (await modelTexts(app, id)).some((text) => text.includes("[subagent helper answered")),
        "the helper to report",
    );
    const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    // Pi answers the report too: everything settles before the worktree may go.
    await until(
        () => !app.isBusy(id) && !app.isBusy(helper),
        "the session and its helper to be done",
    );
    assert.equal(app.cwdOf(helper), join(worktree.path, "app"));

    // A fork made without a worktree of its own works in this one.
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        50,
        undefined,
        context,
    );
    const reply = page.items.find((entry) => entry.kind === "pi.assistant")!;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId: Number(reply.id) });

    await assert.rejects(app.commands.removeWorktree(id, owner(app), true), {
        status: 409,
        message: /works in this worktree too/,
    });
    await app.commands.configure(fork, owner(app), { cwd: join(repo, "app") });

    gitIn(worktree.path, "add", "-A");
    gitIn(worktree.path, "commit", "-qm", "saved");
    await app.commands.removeWorktree(id, owner(app), false);
    assert.equal(app.cwdOf(id), join(worktree.path, "app"));
    await assert.rejects(
        (await app.conversation(helper)).submit({ type: "input", content: "again" }, context),
        /read-only/,
    );
});

test("explicit worktree keys stay bounded after normalization", () => {
    const name = "a".repeat(300);

    for (const key of [
        `worktree:host:/${name}`,
        `worktree:/home/nadi/.worktrees/${name}`,
        `worktree:/${name}`,
    ]) {
        assert.equal(resolveResourceKey(key)?.length, 256);
    }
});

test("queued linked workers hold the soft guard and prevent release", async () => {
    const callerChat = await newSession(app);
    const { id } = await app.commands.createSession(owner(app), { cwd: repo, worktree: true });
    const checkout = app.cwdOf(id);
    const resourceKey = worktreeResourceKey(join(checkout, "app"))!;

    assert.equal(resourceKey, `worktree:host:${checkout}`);
    assert.equal(
        worktreeResourceKey("/home/nadi/worktrees/job-123abc/app"),
        "worktree:computer:/home/nadi/worktrees/job-123abc",
    );
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.linkedFrom = { id: Number(callerChat) };
        (await tx.doc(InboxDoc, id)).items.push({
            id: 123 as unknown as SubmissionId,
            mode: "followUp",
            content: "queued",
        });
    }, context);

    try {
        const conflict = await app.harness.commit(
            (tx) => findWorkConflict(app, tx, { callerChat, role: "build", resourceKey }),
            context,
        );

        assert.equal(conflict?.targetChat, id);
        await assert.rejects(app.commands.removeWorktree(id, owner(app)), /Pi is working/);
        assert.ok(existsSync(checkout));
    } finally {
        await app.harness.commit(async (tx) => {
            (await tx.doc(InboxDoc, id)).items = [];
        }, context);
    }
});

test("restart reconciles release intent on either side of Git removal", async (t) => {
    const data = join(root, "interrupted");
    const first = await openApp(scriptedModel(), data);
    const create = () => first.commands.createSession(owner(first), { cwd: repo, worktree: true });
    const { id } = await create();
    const { id: other } = await create();
    const tree = first.sessionMeta(id)!.worktree!;

    gitIn(tree.path, "add", "-A");
    gitIn(tree.path, "commit", "-qm", "saved");
    await first.harness.commit(async (tx) => {
        const sessions = (await tx.doc(SessionsDoc)).items;

        sessions[String(id)]!.worktree!.release = "releasing";
        sessions[String(other)]!.worktree!.release = "releasing";
    }, context);
    await assert.rejects(
        first.commands.submit(id, owner(first), { text: "race", requestId: "race" }),
        /read-only/,
    );
    await assert.rejects(
        first.commands.createSession(owner(first), { cwd: tree.path }),
        /being released/,
    );
    gitIn(repo, "worktree", "remove", tree.path);
    await first.close();
    const reopened = await openApp(scriptedModel(), data);

    t.after(() => reopened.close());
    assert.equal(reopened.sessionMeta(id)?.worktree?.release, "released");
    assert.equal(reopened.sessionMeta(other)?.worktree?.release, undefined);
    assert.ok(existsSync(reopened.cwdOf(other)));
    await assert.rejects(
        reopened.commands.submit(id, owner(reopened), { text: "again", requestId: "again" }),
        /read-only/,
    );
});

test("Computer creates and releases through its own Git environment", async (t) => {
    const home = "/home/nadi";
    const backing = join(root, "fake-computer");
    const local = (path: string) => path.replace(home, backing);
    const source = `${home}/repo`;

    mkdirSync(backing);
    gitIn(backing, "clone", "-q", repo, "repo");
    const env = app.envAt(backing);
    const { exec, createDir } = env;

    t.mock.method(app, "envAt", () => env);
    env.createDir = (path, options, ctx) => createDir.call(env, local(path), options, ctx);
    env.canonicalPath = async (path) => ({ ok: true, value: path });

    // Translate absolute paths at the virtual disk boundary, including Git's base64 stdout.
    env.exec = async (command, options, ctx) => {
        assert.ok(Array.isArray(command));
        let output = "";
        const result = await exec.call(
            env,
            command.map(local),
            {
                ...options,
                cwd: local(options!.cwd!),
                onOutput: (text, _, info) => {
                    if (info.stream === "stdout") {
                        output += text;
                    }
                },
            },
            ctx,
        );
        const virtual = Buffer.from(output, "base64").toString().replaceAll(backing, home);

        options?.onOutput?.(Buffer.from(virtual).toString("base64"), ctx, { stream: "stdout" });

        return result;
    };

    const { id } = await app.commands.createSession(owner(app), { cwd: source, worktree: true });
    const tree = app.sessionMeta(id)!.worktree!;

    assert.equal(tree.environment, "computer");
    assert.equal(app.onHost(id), false);
    assert.ok(existsSync(local(tree.path)));
    await app.commands.updateSession(id, owner(app), { archived: true });
    const plan = async () => (await app.sessionCleanup.plan(owner(app).id, [Number(id)]))[0];

    assert.equal((await plan())?.blocked, "Release its worktree first.");
    const [result] = await app.sessionCleanup.cleanUp(owner(app).id, [Number(id)]);

    assert.equal(result?.done, true, result?.why ?? "Computer release failed");
    assert.equal(existsSync(local(tree.path)), false);
    assert.equal((await plan())?.blocked, undefined);
    assert.equal(gitIn(local(source), "rev-parse", tree.branch), gitIn(repo, "rev-parse", "HEAD"));
});
