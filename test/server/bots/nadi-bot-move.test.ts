// BOT-MOVE: the owner moves a bot between the Computer and Host in place, both ways, keeping its sessions.
import {
    type App,
    cleanUp,
    context,
    home,
    lastText,
    modelTexts,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, before, mock, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, LocalExecutionEnv, localDaemon } from "@earendil-works/pi-env";
import { BotPoliciesDoc, SessionsDoc, SubagentsDoc } from "../../../src/server/storage/docs.ts";
import {
    moveBot,
    translateBotMovePath,
    type MovePreview,
} from "../../../src/server/nadi/bots/bot-move.ts";
import {
    computerWorkspaceCwd,
    legacyBotSlug,
} from "../../../src/server/nadi/bots/bot-workspaces.ts";
import { DESKTOP_EXTENSION } from "../../../src/server/nadi/computer/access/desktop.ts";
import {
    startProfileSession,
    submitProfileSession,
} from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";

const WS = "/nadi";
const backing = join(home, "Nadi", "computer");
const hostBots = join(home, "Nadi", "bots");

const agents = join(home, ".agents", "agents");
const daemon = new Connection({ command: [localDaemon()] });
let app: App;
let bind = true;
let clockOffset = 0;
let release: (() => void) | undefined;

/** The Computer's view of the managed `/nadi` mount: backed by `~/Nadi/computer`. */
function boundEnv(cwd: string): ExecutionEnv {
    const folder = backing + cwd.slice(WS.length);
    const env = new LocalExecutionEnv({ cwd: folder, connection: daemon });

    const host = (arg: unknown): unknown => {
        if (typeof arg === "string" && arg.startsWith(WS)) {
            return backing + arg.slice(WS.length);
        }

        return arg !== null && typeof arg === "object" && "cwd" in arg
            ? { ...arg, cwd: folder }
            : arg;
    };

    return new Proxy(env, {
        get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;

            if (key === "cwd") {
                return cwd;
            }

            return typeof value === "function"
                ? (...args: unknown[]) =>
                      (value as (...a: unknown[]) => unknown).apply(target, args.map(host))
                : value;
        },
    }) as ExecutionEnv;
}

const route: FauxResponseStep = async (request) => {
    const { role, text: message } = lastText(request as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool: ${message}`)]);
    }

    const text = message.replace(/^\[from: .+?\] /, "");

    if (text.startsWith("run ")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: text.slice(4) })], {
            stopReason: "toolUse",
        });
    }

    if (text.startsWith("spawn ")) {
        const [name = "", agent] = text.slice(6).split(" ");
        const args: Record<string, string> = {
            action: "start",
            mode: "quick",
            name,
            message: "hello",
        };

        if (agent !== undefined) {
            args.agent = agent;
        }

        return fauxAssistantMessage([fauxToolCall("team", args)], { stopReason: "toolUse" });
    }

    if (text.startsWith("send-sub ")) {
        const [name = "", ...rest] = text.slice(9).split(" ");

        return fauxAssistantMessage(
            [
                fauxToolCall("team", {
                    action: "send",
                    to: name,
                    steer: false,
                    message: rest.join(" "),
                }),
            ],
            { stopReason: "toolUse" },
        );
    }

    if (text.startsWith("status-sub ")) {
        return fauxAssistantMessage(
            [fauxToolCall("team", { action: "status", to: text.slice(11).trim() })],
            { stopReason: "toolUse" },
        );
    }

    if (text.endsWith("hold-run")) {
        await new Promise<void>((resolve) => (release = resolve));
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

before(async () => {
    mkdirSync(agents, { recursive: true });

    for (const folder of ["mover", "caller", "pauser", "filer", "busy"]) {
        mkdirSync(join(backing, "bots", folder), { recursive: true });
    }

    mkdirSync(join(root, "hosty-custom"), { recursive: true });

    app = await openApp(
        scriptedModel(route),
        join(root, "move-data"),
        () => Date.now() + clockOffset,
    );
    app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    mock.method(app.computer, "env", (cwd: string) => boundEnv(cwd));
    mock.method(app.computer, "hasWorkspaceBind", async () => bind);
    mock.method(app.computer, "managedWorkspaceReady", async () => bind);
    mock.method(app.computer, "writableWorkspace", async () => bind);
});

after(async () => {
    await app.close();
    daemon.close();
    cleanUp();
});

async function fileBot(name: string): Promise<ConversationId> {
    writeFileSync(join(agents, `${name.toLowerCase()}.md`), `---\nname: ${name}\n---\nWork.\n`);
    await app.bots.syncAgentFiles();

    return app.bots.list().find(({ bot }) => bot.name === name)!.conversationId;
}

const preview = async (id: ConversationId) =>
    (await moveBot(app, owner(app), id, { preview: true })) as MovePreview;

async function move(id: ConversationId, pause: string[] = [], shown?: MovePreview) {
    const seen = shown ?? (await preview(id));

    assert.deepEqual(seen.blockers, []);

    return (await moveBot(app, owner(app), id, { ...seen, pause })) as {
        fileError?: string;
        status: MovePreview;
    };
}

async function spawn(parent: ConversationId, name: string, agent = "") {
    await say(app, parent, `spawn ${name} ${agent}`.trim());

    return (await app.harness.snapshot(SubagentsDoc, parent, context))!.agents[name]!
        .conversationId as ConversationId;
}

const fresh = async (id: ConversationId, key: string) =>
    (await startProfileSession(app, owner(app), id, key)).id;
const agentOf = (id: ConversationId) => app.harness.snapshot(AgentDoc, id, context);

async function hasDesktop(id: ConversationId): Promise<boolean> {
    const extensions = (await agentOf(id))?.extensions;

    return Array.isArray(extensions)
        ? extensions.includes(DESKTOP_EXTENSION)
        : !(extensions?.remove ?? []).includes(DESKTOP_EXTENSION);
}

test("old Computer current directories keep their slug, not a new identity or a Host path", () => {
    assert.equal(legacyBotSlug("/home/noid/bots/builder"), "builder");
    assert.equal(legacyBotSlug("/home/nadi/bots/builder"), "builder");
    assert.equal(legacyBotSlug("/home/noid/bots/builder/subdir"), undefined);
    assert.equal(legacyBotSlug("/home/noidx/bots/builder"), undefined);
    assert.equal(computerWorkspaceCwd("builder", false), "/home/nadi/bots/builder");
});

test("a file bot moves to Host and back across isolated roots with no-overwrite non-secret copy", async () => {
    const id = await fileBot("Mover");
    const first = await fresh(id, "move-fresh-1");
    const computer = `${WS}/bots/mover`;
    const computerBacking = join(backing, "bots", "mover");
    const host = join(hostBots, "mover");
    const helper = await spawn(first, "aide");
    const caller = await fileBot("Caller");
    const named = await spawn(caller, "named", "Mover");

    // A restricted child keeps its own ceiling through a round trip.
    await app.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, helper)).tools = ["read"];
    }, context);
    const toolsOf = async () =>
        Promise.all([id, first, helper, named].map(async (each) => (await agentOf(each))?.tools));
    const toolsBefore = await toolsOf();
    const namedCwd = async () =>
        (await app.harness.snapshot(BotPoliciesDoc, context))?.namedChildren?.[String(named)]?.cwd;

    assert.equal(app.cwdOf(id), computer);
    assert.equal(await namedCwd(), computer);
    await say(app, first, "run echo copied-from-computer > sentinel.txt");
    writeFileSync(join(computerBacking, ".env"), "SECRET_MUST_NOT_COPY=1\n");
    symlinkSync(join(root, "hosty-custom"), join(computerBacking, "sym-escape"));

    await move(id);
    assert.match((await modelTexts(app, id)).at(-1)!, /\[note\].*moved this bot to Host/);
    assert.equal(app.isBusy(id), false, "the note does not start a turn");
    assert.deepEqual(
        [id, first, helper, named].map((each) => app.cwdOf(each)),
        [host, host, host, host],
    );
    assert.equal(await namedCwd(), host);
    assert.equal(app.cwdOf(caller), `${WS}/bots/caller`, "the caller of a named child stays");
    assert.equal(app.onHost(id), true);
    assert.match(readFileSync(join(agents, "mover.md"), "utf8"), new RegExp(`nadiFolder: ${host}`));
    assert.equal(await hasDesktop(id), false);
    assert.equal(existsSync(join(host, ".env")), false, "secret file skipped");
    assert.equal(existsSync(join(host, "sym-escape")), false, "symlink skipped");
    assert.equal(
        readFileSync(join(computerBacking, "sentinel.txt"), "utf8"),
        "copied-from-computer\n",
        "original kept intact on Computer backing",
    );
    await say(app, id, "run cat sentinel.txt; pwd");
    assert.match((await modelTexts(app, id)).at(-1)!, new RegExp(`copied-from-computer.*${host}`));
    assert.equal(app.cwdOf(await fresh(id, "move-fresh-2")), host, "a new session opens on Host");

    // Host edit does not overwrite existing Computer file; new Host file copies back.
    writeFileSync(join(host, "sentinel.txt"), "edited-on-host\n");
    writeFileSync(join(host, "host-only.txt"), "from-host\n");
    await move(id);
    assert.equal(app.cwdOf(id), computer);
    assert.equal(app.onHost(first), false);
    assert.equal(app.cwdOf(await fresh(id, "move-fresh-3")), computer, "and on the Computer");
    assert.equal(
        readFileSync(join(computerBacking, "sentinel.txt"), "utf8"),
        "copied-from-computer\n",
        "existing destination file never overwritten",
    );
    assert.equal(readFileSync(join(computerBacking, "host-only.txt"), "utf8"), "from-host\n");
    await say(app, id, "run cat host-only.txt; pwd");
    assert.match((await modelTexts(app, id)).at(-1)!, new RegExp(`from-host.*${computerBacking}`));
    assert.equal(await hasDesktop(id), true);
    assert.equal(app.cwdOf(helper), computer);
    assert.equal(await namedCwd(), computer);
    assert.deepEqual(await toolsOf(), toolsBefore);
});

test("a private Host fork cannot run its bot’s new Computer grants on Host", async () => {
    const computer = join(backing, "bots", "forkmover");

    mkdirSync(computer, { recursive: true });
    const id = await fileBot("ForkMover");
    const me = owner(app);

    await move(id);
    await app.toolPolicies.save(me, id, { tools: ["read"] });
    const { id: fresh, submissionId } = await submitProfileSession(app, me, id, {
        attempt: "move-fork-draft",
        text: "Seed a private Host fork",
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    const reply = (await app.transcripts.allEntries(fresh, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const { id: fork } = await app.commands.fork(fresh, me, { entryId: reply.id });
    const host = app.cwdOf(fork);

    assert.equal(app.bots.of(fork)?.id, app.bots.of(id)?.id);
    assert.equal(app.onHost(fork), true);
    assert.equal((await app.toolPolicies.allows(fork, context))("bash"), false);
    await move(id);
    await app.toolPolicies.save(me, id, { tools: ["read", "bash"] });
    assert.equal(app.onHost(id), false);
    assert.equal(app.cwdOf(fork), host);
    const proof = "move-fork-proof.txt";
    const command = `run printf moved > ${proof}`;

    await say(app, id, command);
    assert.equal(readFileSync(join(computer, proof), "utf8"), "moved");
    await say(app, fork, command);
    assert.equal(existsSync(join(host, proof)), false, "the stale Host fork made no file");
    const result = (await app.transcripts.allEntries(fork, true)).findLast(
        ({ kind }) => kind === "toolResult",
    );

    assert.ok(result?.kind === "toolResult" && result.name === "bash");
    assert.equal(result.isError, true, "the attempted bash call was refused");
    assert.equal((await app.toolPolicies.allows(fork, context))("bash"), false);
});

test("moving a Computer bot ignores its cross-side Host-local named subagents", async () => {
    const extraSkills = join(root, "cross-target-skills");

    mkdirSync(extraSkills, { recursive: true });
    writeFileSync(
        join(agents, "crosstarget.md"),
        `---\nname: CrossTarget\nskillFolders:\n  - ${extraSkills}\n---\nWork.\n`,
    );
    await app.bots.syncAgentFiles();
    const target = app.bots.list().find(({ bot }) => bot.name === "CrossTarget")!.conversationId;
    const hostCaller = await fileBot("HostCaller");

    mkdirSync(join(backing, "bots", "crosstarget"), { recursive: true });
    mkdirSync(join(backing, "bots", "hostcaller"), { recursive: true });

    await move(hostCaller);
    assert.equal(app.onHost(hostCaller), true);
    assert.equal(app.onHost(target), false);

    const crossNamed = await spawn(hostCaller, "cross-sub", "CrossTarget");
    const callerCwd = app.cwdOf(hostCaller);

    assert.equal(app.onHost(crossNamed), true);
    assert.equal(app.cwdOf(crossNamed), callerCwd);
    assert.deepEqual(await app.toolPolicies.botSkillFolders(crossNamed, context), []);

    const pre = await preview(target);

    assert.deepEqual(pre.blockers, []);
    assert.ok(!pre.members.some((member) => member.id === Number(crossNamed)));

    await move(target);
    assert.equal(app.onHost(target), true);
    assert.equal(app.onHost(crossNamed), true);
    assert.equal(app.cwdOf(crossNamed), callerCwd);
    assert.deepEqual(
        await app.toolPolicies.botSkillFolders(crossNamed, context),
        [],
        "caller-local worker never inherits target extra skillFolders after target moves to Host",
    );

    // Moving the Host caller to Computer leaves the Host worker behind and blocks cross-environment send.
    await app.harness.waitForIdle(context);
    await move(hostCaller);
    assert.equal(app.onHost(hostCaller), false);
    assert.equal(app.onHost(crossNamed), true);
    await say(app, hostCaller, "send-sub cross-sub must-not-deliver");
    assert.ok(
        !(await modelTexts(app, crossNamed)).join("\n").includes("must-not-deliver"),
        "moved Computer caller cannot dispatch work to old Host worker",
    );
    await say(app, hostCaller, "status-sub cross-sub");
    assert.match((await modelTexts(app, hostCaller)).join("\n"), /cross-sub: idle/);
});

test("refusals change nothing: non-owner, the main bot, stale preview or routes, busy chat, archived stray, no bind, legacy and fileless", async () => {
    const id = await fileBot("Busy");
    const guest = app.config.addUser("Move guest", "guest").user;
    const mainBotSession = await app.bots.ensureMainBot();

    await assert.rejects(moveBot(app, guest, id, { preview: true }), /Only the owner/);
    await assert.rejects(preview(mainBotSession), /own Host cutover/);

    const stale = await preview(id);

    await fresh(id, "busy-after-preview");
    await assert.rejects(moveBot(app, owner(app), id, { ...stale }), /changed since the preview/);

    // A routine added to a listed session after the preview was not offered to pause.
    const unseen = await preview(id);
    const late = await app.schedules.add(id, { when: "every 10m", text: "late", by: owner(app) });

    await assert.rejects(moveBot(app, owner(app), id, { ...unseen }), /changed since the preview/);
    await app.schedules.cancel(id, late.id);

    const idle = await preview(id);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "hold-run",
        requestId: crypto.randomUUID(),
    });

    await until(async () => release !== undefined, "the chat is running");
    assert.deepEqual(
        (await preview(id)).blockers.map(({ session }) => session),
        [Number(id)],
        "the preview links the busy session",
    );
    await assert.rejects(moveBot(app, owner(app), id, { ...idle }), /no running or queued work/);
    release!();
    await (await app.harness.submission(submissionId, context))!.wait(context);
    assert.equal(app.cwdOf(id), `${WS}/bots/busy`);

    const stray = await fresh(id, "busy-stray");

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(stray)]!;

        meta.cwd = (await tx.doc(AgentDoc, stray)).cwd = `${WS}/bots/elsewhere`;
        meta.archived = true;
    }, context);
    assert.deepEqual(
        (await preview(id)).blockers.map(({ session }) => session),
        [Number(stray)],
    );

    bind = false;
    const legacy = (await app.bots.create(owner(app), { name: "Legacy" })).id;

    assert.ok((await preview(legacy)).blockers.some(({ text }) => /Computer volume/.test(text)));
    assert.ok(
        (await preview(legacy)).blockers.some(({ text }) => /\/nadi\) workspace bind/.test(text)),
    );
    bind = true;

    const folder = join(root, "hosty-custom");
    const hosty = await app.bots.create(owner(app), { name: "Hosty", kind: "host", folder });

    assert.ok(
        (await preview(hosty.id)).blockers.some(({ text }) =>
            /cannot be mapped automatically|Without an agent file/.test(text),
        ),
    );
    assert.equal(app.cwdOf(hosty.id), folder);
});

test("ticked wake routes are held on Host and come back on return", async () => {
    const id = (await app.bots.create(owner(app), { name: "Pauser" })).id;
    const sender = (await app.bots.create(owner(app), { name: "Sender" })).id;
    const routine = await app.schedules.add(id, {
        when: "every 10m",
        text: "tick",
        by: owner(app),
    });
    const hook = await app.hooks.add(owner(app), id, { name: "ci", instructions: "x" });
    const shown = await preview(id);

    await move(
        id,
        shown.routes.map(({ key }) => key),
        shown,
    );
    await assert.rejects(
        app.hooks.deliver(hook.id, {
            secret: hook.path.split("/").at(-1),
            headers: {},
            body: Buffer.from("{}"),
        }),
        /paused/,
    );
    await app.toolPolicies.save(owner(app), sender, {
        system: { intercomDirect: true },
        delegates: ["Pauser"],
    });
    await assert.rejects(
        app.botMail.send(sender, "Pauser", "hi", "pause-1"),
        /paused after a move/,
    );
    await assert.rejects(app.schedules.runNow(id, routine.id, { owner: true }), /Resume it first/);

    const due = (await app.schedules.list(id))[0]!.next;

    clockOffset += 11 * 60_000;
    app.harness.resume();
    await until(async () => (await app.schedules.list(id))[0]!.next > due, "the routine is held");
    assert.ok(!(await modelTexts(app, id)).some((text) => text.includes("tick")));

    const back = await move(id);

    assert.deepEqual(back.status.paused, []);
    clockOffset += 2 * 60_000;
    app.harness.resume();
    await until(
        async () => (await modelTexts(app, id)).some((text) => text.includes("tick")),
        `routine ${routine.id} runs after the return`,
    );
});

test("a failed file write leaves the move done; Finish move fixes it and stops on a concurrent edit", async () => {
    const id = await fileBot("Filer");
    const path = join(agents, "filer.md");

    chmodSync(agents, 0o500);
    const moved = await move(id).finally(() => chmodSync(agents, 0o700));

    assert.ok(moved.fileError !== undefined);
    assert.equal(app.cwdOf(id), join(hostBots, "filer"));
    const { finish } = moved.status;

    assert.ok(finish !== undefined);
    writeFileSync(path, `${readFileSync(path, "utf8")}\nEdited.\n`);
    await assert.rejects(
        moveBot(app, owner(app), id, { finish: true, revision: finish.revision }),
        /agent file changed/,
    );

    const current = (await preview(id)).finish!;
    const done = (await moveBot(app, owner(app), id, {
        finish: true,
        revision: current.revision,
    })) as {
        status: MovePreview;
    };

    assert.equal(done.status.finish, undefined);
    assert.equal(app.cwdOf(id), join(hostBots, "filer"), "Finish move never moves the bot");
    assert.match(readFileSync(path, "utf8"), /Edited\./);

    // Back on the Computer, an edit that wins the file names another workspace: Finish move offers the bot's.
    await move(id);
    writeFileSync(
        path,
        readFileSync(path, "utf8").replace(/nadiFolder: [^,}\s]+/, `nadiFolder: ${WS}/x`),
    );
    assert.equal((await preview(id)).finish?.to, `${WS}/bots/filer`);
});

test("prompt context prefers a nested Computer workspace override to the default", async () => {
    const nested = `${WS}/bots/nested/reports`;

    mkdirSync(join(backing, "bots", "nested", "reports"), { recursive: true });
    writeFileSync(
        join(agents, "nested.md"),
        `---\nname: Nested\nnadiFolder: ${nested}\n---\nWork.\n`,
    );
    await app.bots.syncAgentFiles();
    const id = app.bots.list().find(({ bot }) => bot.name === "Nested")!.conversationId;

    assert.equal(app.cwdOf(id), nested);
    assert.equal(await app.workspace.promptWorkspace(id), nested);
});

test("a named child's prompt boundary uses its target workspace, not its parent's", async () => {
    for (const name of ["prompt-caller", "prompt-target"]) {
        mkdirSync(join(backing, "bots", name), { recursive: true });
    }

    const caller = await fileBot("Prompt-Caller");
    const target = await fileBot("Prompt-Target");
    const named = await spawn(caller, "context-aide", "Prompt-Target");

    assert.notEqual(app.cwdOf(caller), app.cwdOf(target));
    assert.equal(await app.workspace.promptWorkspace(named), app.cwdOf(target));
});

test("bot-move refuses Host→Computer move when another Host bot has a nested workspace inside it", async () => {
    const parentDir = join(hostBots, "overlap-parent");
    const nestedDir = join(parentDir, "nested-peer");

    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(parentDir, "parent.txt"), "parent-only");
    writeFileSync(join(nestedDir, "peer-secret.txt"), "other-host-bot");

    const parent = await app.bots.create(owner(app), {
        name: "Overlap-Parent",
        kind: "host",
        folder: parentDir,
    });

    await app.bots.create(owner(app), {
        name: "Nested-Peer",
        kind: "host",
        folder: nestedDir,
    });

    const shown = await preview(parent.id);

    assert.ok(
        shown.blockers.some((blocker) => /overlaps Nested-Peer/i.test(blocker.text)),
        `expected overlap blocker, got: ${JSON.stringify(shown.blockers)}`,
    );
    await assert.rejects(
        moveBot(app, owner(app), parent.id, { ...shown, pause: [] }),
        /overlaps Nested-Peer/i,
    );
    assert.equal(
        existsSync(join(backing, "bots", "overlap-parent", "nested-peer", "peer-secret.txt")),
        false,
    );
});

test("bot-move translates Windows Host-native paths and POSIX container paths cleanly", () => {
    const winHost = "C:\\Users\\Alice\\Nadi\\bots\\mover";

    assert.equal(
        translateBotMovePath("/nadi/bots/mover", "host", "mover", winHost, "win32"),
        winHost,
    );
    assert.equal(
        translateBotMovePath("/nadi/bots/mover/sub/deep", "host", "mover", winHost, "win32"),
        "C:\\Users\\Alice\\Nadi\\bots\\mover\\sub\\deep",
    );
    assert.equal(
        translateBotMovePath(winHost, "computer", "mover", winHost, "win32"),
        "/nadi/bots/mover",
    );
    assert.equal(
        translateBotMovePath(
            "c:\\users\\alice\\nadi\\bots\\mover\\sub\\deep",
            "computer",
            "mover",
            winHost,
            "win32",
        ),
        "/nadi/bots/mover/sub/deep",
    );
    assert.equal(
        translateBotMovePath("C:\\Users\\Alice\\Other", "computer", "mover", winHost, "win32"),
        undefined,
    );
});
