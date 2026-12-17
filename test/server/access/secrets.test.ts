// SEC1, the Secret box and bash with named secrets (`extensions/secrets.ts`, `noid/secrets.ts`): a privacy and permission
// boundary. A fake value is stored through the box's own route and used in bash; it must never reach the model, the
// transcript, the database, live frames or the log. Bots not ticked, subagents, stale cards and a broken vault are refused.
import {
    cleanUp,
    context,
    fakeTab,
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
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { parseEnv } from "node:util";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { Connection, localDaemon, RemoteExecutionEnv } from "@earendil-works/pi-env";
import type { ApprovalAnswer } from "../../../src/server/extension-runtime/host.ts";
import { GroupsDoc } from "../../../src/server/nadi/bots/coordination/groups.ts";
import { SecretVault } from "../../../src/server/access/secrets.ts";
import { createHandler } from "../../../src/server/http.ts";
import { COMPUTER_ENV_ID, COMPUTER_HOME } from "../../../src/server/nadi/computer/computer.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { ConfigStore } from "../../../src/server/runtime/config.ts";

const value = `fake-${randomBytes(12).toString("hex")}`;
const dataDir = join(root, "secrets-data");
const vaultFile = join(dataDir, "secrets", "vault.json");
/** Every request the model got, as JSON. */
const requests: string[] = [];
const log: string[] = [];
const results: string[] = [];

// "do <json>" calls the tool named in it; a subagent uses SEC_A in bash; a tool's result is said back.
const route: FauxResponseFactory = (request) => {
    const { messages } = request as { messages: { role: string; content: unknown }[] };
    const all = JSON.stringify(messages);
    const { text } = lastText(request as never);
    // The results of the model's last tool calls: a subagent's answer may come in after them, before this request.
    const answered = messages
        .slice(messages.findLastIndex((message) => message.role === "assistant") + 1)
        .filter((message) => message.role === "toolResult")
        .map((message) => lastText({ messages: [message] }).text);

    requests.push(all);

    const groupAsk =
        /^Answer this message of the owner's for the group: “@Card Tester (do \{.*\})”\. Your answer/m.exec(
            text,
        )?.[1];

    if (answered.length > 0 && groupAsk === undefined) {
        results.push(...answered);

        return fauxAssistantMessage([fauxText(`result: ${answered.at(-1)}`)]);
    }

    if (/You are the subagent/.test(all)) {
        return fauxAssistantMessage(
            [fauxToolCall("bash", { command: 'echo "$SEC_A"', secrets: ["SEC_A"] })],
            { stopReason: "toolUse" },
        );
    }

    const call = /do (\{.*\})$/.exec(groupAsk ?? text)?.[1];

    if (call === undefined) {
        return fauxAssistantMessage([fauxText("ok")]);
    }

    const { tool, ...args } = JSON.parse(call) as { tool: string };

    return fauxAssistantMessage([fauxToolCall(tool, args)], { stopReason: "toolUse" });
};

const open = () =>
    openApp(scriptedModel(route), dataDir, undefined, { log: (line) => log.push(line) });
const app = await open();
let again: Awaited<ReturnType<typeof open>> | undefined;
const answers: ApprovalAnswer[] = [];
const answer = app.approvals.answer.bind(app.approvals);

app.approvals.answer = (id, given) => {
    answers.push(given);

    return answer(id, given);
};

after(async () => {
    await app.close();
    await again?.close();
    cleanUp();
});

const doing = (tool: string, args: object) => `do ${JSON.stringify({ tool, ...args })}`;
const vaultText = () => readFileSync(vaultFile, "utf8");

/** Send `text` and wait for the card it raises. */
async function card(id: ConversationId, text: string) {
    await app.commands.submit(id, owner(app), { text, requestId: crypto.randomUUID() });
    await until(() => app.approvals.forConversation(id).length === 1, "the Secret box");

    return app.approvals.forConversation(id)[0]!;
}

const lastResult = async () => {
    const count = results.length;

    await until(() => results.length > count, "the tool's result");

    return results.at(-1)!;
};

function filesUnder(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
            ? filesUnder(join(dir, entry.name))
            : entry.isFile()
              ? [join(dir, entry.name)]
              : [],
    );
}

test("bash treats empty and blank-only secret selections like plain bash on Host and Computer", async (t) => {
    const computer = join(work, "remote-shell");
    const connection = new Connection({ command: [localDaemon()] });
    const remote = new RemoteExecutionEnv({ connection, id: "fixture:computer", cwd: computer });

    mkdirSync(computer);
    const stop = app.provideEnvironment({ claims: (cwd) => cwd === computer, env: () => remote });

    t.after(() => {
        stop();
        connection.close();
    });
    const host = await newSession(app);
    const remoteId = await newSession(app, computer);

    for (const id of [host, remoteId]) {
        for (const secrets of [[], ["", " "]]) {
            await say(app, id, doing("bash", { command: "echo plain-shell", secrets }));
            assert.equal(results.at(-1)?.trim(), "plain-shell");
        }
    }
});

test(
    "Computer bash gets named secrets per command, and its pi-env daemon neither logs nor spills them",
    { skip: process.platform === "win32" },
    async (t) => {
        const computer = mkdtempSync(join(root, "computer-"));
        const spills = mkdtempSync(join(root, "computer-tmp-"));
        const canary = `fake-canary-${randomBytes(12).toString("hex")}`;
        const daemonLog: string[] = [];
        // The real daemon. Its first stderr line proves that onLog is heard; its TMPDIR is where it would spill.
        const connection = new Connection({
            command: [
                "/bin/sh",
                "-c",
                'echo daemon-started >&2; export TMPDIR="$1"; shift; exec "$0" "$@"',
                localDaemon(),
                spills,
            ],
            onLog: (text) => daemonLog.push(text),
        });
        const remote = (id: string) => new RemoteExecutionEnv({ connection, id, cwd: computer });
        let env: ExecutionEnv = remote(COMPUTER_ENV_ID);
        const stop = app.provideEnvironment({ claims: (cwd) => cwd === computer, env: () => env });

        t.after(() => {
            stop();
            connection.close();
            app.config.removeInvite("computer-invite");
            app.config.setBotEnvNames([]);
            app.secretVault.deleteEntry("SEC_A");
            app.secretVault.deleteEntry("SEC_OTHER");
        });
        // What a Computer bot's calls really get: the fixture must have the same type and id.
        const real = app.computer.env(COMPUTER_HOME);

        assert.ok(real instanceof RemoteExecutionEnv);
        assert.equal(real.id, COMPUTER_ENV_ID);

        app.secretVault.create("SEC_A", { value: canary, bots: ["pi"], by: "settings" });
        app.secretVault.create("SEC_OTHER", { value: canary, bots: ["other"], by: "settings" });
        app.config.setBotEnvNames(["SEC_PLAIN"]);
        const id = await newSession(app, computer);
        const tab = fakeTab(id, owner(app));
        const secrets = ["SEC_A"];
        const received = join(computer, "received");
        const flood = "seq 3000";

        await app.attach(tab.client);

        for (const [args, shown] of [
            [{ command: 'printf %s "$SEC_A" > received; echo "$SEC_A"' }, /^\[redacted\]\s*$/],
            [{ command: 'echo "err $SEC_A" >&2' }, /err \[redacted\]/],
            [{ command: 'echo "fail $SEC_A"; exit 3' }, /fail \[redacted\][^]*code 3/],
            [{ command: 'echo "$SEC_A"; sleep 30', timeout: 1 }, /\[redacted\][^]*timed out/],
            [{ command: `${flood}; echo "$SEC_A"` }, /3000\s+\[redacted\]/],
        ] as const) {
            const result = await call(id, "bash", { ...args, secrets });

            assert.match(result, shown);
            assert.doesNotMatch(result, /Full output/);
        }

        assert.equal(readFileSync(received, "utf8"), canary);
        assert.deepEqual(filesUnder(spills), []);
        // Nothing stays in the Computer's environment; the same flood without secrets does spill there.
        assert.match(
            await call(id, "bash", { command: `${flood}; echo "\${SEC_A:-absent}"` }),
            /absent[^]*Full output/,
        );
        assert.equal(filesUnder(spills).length, 1);

        // Stopped in a session of its own. The output after the value moves it past the redactor's held-back tail.
        const stopped = await newSession(app, computer);
        const stoppedTab = fakeTab(stopped, owner(app));

        await app.attach(stoppedTab.client);
        await app.commands.submit(stopped, owner(app), {
            text: doing("bash", { command: 'echo "abort $SEC_A"; seq 99; sleep 30', secrets }),
            requestId: crypto.randomUUID(),
        });
        await until(
            () => JSON.stringify(stoppedTab.events).includes("abort [redacted]"),
            "the running command's redacted output",
        );
        await app.commands.abort(stopped, owner(app));
        await until(() => !app.isBusy(stopped), "the stopped command's end");

        const use = (names = secrets) =>
            call(id, "bash", { command: "touch refused", secrets: names });

        assert.match(await use(["SEC_OTHER"]), /not allowed: SEC_OTHER/);
        assert.match(await call(id, "write_dotenv", { names: secrets }), /Host-only.*`secrets`/);
        assert.match(
            await call(id, "set_env", { name: "SEC_PLAIN", value: "1" }),
            /Host-only.*`secrets`/,
        );
        assert.ok(!existsSync(join(computer, ".env")));

        // Neither another remote machine nor a local env standing in for one is the Computer.
        for (const foreign of [remote("ssh:other"), new NodeExecutionEnv({ cwd: computer })]) {
            env = foreign;
            assert.match(await use(), /so it gets no secrets/);
        }

        env = remote(COMPUTER_ENV_ID);
        const refusals = () => results.filter((each) => each.includes("owner's private")).length;
        const before = refusals();

        await say(
            app,
            id,
            doing("team", {
                action: "start",
                mode: "quick",
                name: "helper",
                message: "use the key",
            }),
        );
        await until(() => refusals() > before, "the subagent's refusal");
        app.config.addInvite("computer-invite", {
            role: "guest",
            session: String(id),
            createdBy: owner(app).id,
            expiresAt: Date.now() + 60_000,
        });
        assert.match(await use(), /owner's private/);
        assert.ok(!existsSync(join(computer, "refused")));

        assert.match(daemonLog.join(""), /daemon-started/);
        assert.ok(!daemonLog.join("").includes(canary), "daemon log leaked");
        assertNotSeen(canary, [tab.events, stoppedTab.events]);
    },
);

test("group Ask and Secret calls fail before a hidden card can open when disabled", async (t) => {
    const disabledApp = await openApp(
        scriptedModel(route),
        join(root, "disabled-group-cards"),
        undefined,
        { allowGroupCards: false, log: (line) => log.push(line) },
    );

    t.after(() => disabledApp.close());
    const user = owner(disabledApp);
    const { id, bot } = await disabledApp.bots.create(user, {
        name: "Card Tester",
        kind: "host",
        folder: work,
    });
    const { bot: peer } = await disabledApp.bots.create(user, {
        name: "Card Peer",
        kind: "host",
        folder: work,
    });

    await disabledApp.commands.configure(id, user, {
        model: { provider: "faux", modelId: "faux-1" },
    });
    const group = await disabledApp.groups.create(user, {
        name: "Private cards",
        members: [bot.id, peer.id],
    });
    const opened: string[] = [];
    const close = disabledApp.approvals.subscribe(() =>
        opened.push(...disabledApp.approvals.all().map(({ tool }) => tool)),
    );
    const questions = [
        {
            header: "Scope",
            question: "Proceed with the test?",
            options: [{ label: "Yes" }, { label: "No" }],
        },
    ];

    try {
        for (const draft of [
            doing("ask", { questions }),
            doing("request_secret", { name: "GROUP_TEST_KEY", title: "A test key" }),
        ]) {
            await disabledApp.groups.send(user, group.id, { text: `@Card Tester ${draft}` });
            await until(
                async () =>
                    opened.length > 0 || !(await disabledApp.groups.get(user, group.id)).answering,
                "the tool to refuse without a card",
            );
            assert.deepEqual(opened, []);
        }
    } finally {
        close();
        await disabledApp.groups.stop(user, group.id);
    }

    const room = (await disabledApp.harness.snapshot(GroupsDoc, context))!.groups[group.id]!.rooms![
        bot.id
    ] as ConversationId;
    const toolResults = (await disabledApp.transcripts.allEntries(room, true)).filter(
        (entry) => entry.kind === "toolResult",
    );

    assert.deepEqual(
        toolResults.map(({ name, isError }) => [name, isError]),
        [
            ["ask", true],
            ["request_secret", true],
        ],
    );
    assert.match(toolResults[0]!.text, /ask the owner.*group/i);
    assert.match(toolResults[1]!.text, /ask the owner.*private chat.*never.*value/is);
});

test("a retired bot can neither save its waiting Secret box nor open another", async () => {
    const user = owner(app);
    const { id } = await app.bots.create(user, { name: "Retiring", kind: "host", folder: work });

    await app.commands.configure(id, user, {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });
    const text = doing("request_secret", { name: "SEC_RETIRED", title: "Retired key" });
    const box = await card(id, text);
    const pending = lastResult();

    await app.bots.setRetired(user, id, true);
    assert.throws(
        () => app.answerSecret(box.id, { nonce: box.secret!.nonce, value, bots: ["pi"] }, user),
        /bot is retired.*restore/i,
    );
    await app.answerApproval(box.id, false, user);
    assert.match(await pending, /^skipped/);
    const count = results.length;
    const waiting = () => app.approvals.forConversation(id).length;

    await app.commands.submit(id, user, { text, requestId: crypto.randomUUID() });
    await until(() => results.length > count || waiting() > 0, "refusal or a second Secret box");
    assert.equal(waiting(), 0);
    assert.match(results.at(-1)!, /bot is retired.*restore/i);
});

async function hostBot(name: string, folder: string) {
    const made = await app.bots.create(owner(app), { name, kind: "host", folder });

    await app.commands.configure(made.id, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    return made;
}

async function call(id: ConversationId, tool: string, args: object): Promise<string> {
    const before = results.length;

    await say(app, id, doing(tool, args));
    assert.ok(results.length > before, `missing result for ${tool}`);

    return results.at(-1)!;
}

const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, stdio: "pipe" });
const exportName = "SEC_EXPORT";

function assertNotSeen(marker: string, events: unknown) {
    assert.ok(!results.some((text) => text.includes(marker)), "tool result leaked");
    assert.ok(!requests.some((text) => text.includes(marker)), "next model request leaked");
    assert.ok(!log.some((text) => text.includes(marker)), "log leaked");
    assert.ok(!JSON.stringify(events).includes(marker), "live frame leaked");
}

test(
    "write_dotenv replaces only granted keys, preserves dotenv bytes, and never reports the value",
    { skip: !supportsDotenv() },
    async () => {
        const folder = mkdtempSync(join(root, "dotenv-"));
        const { id, bot } = await hostBot("Dotenv writer", folder);
        const marker = randomBytes(12).toString("hex");
        const sentinel = ` fake ${marker} $ # " ' `;

        app.secretVault.create(exportName, { value: sentinel, bots: [bot.id], by: "settings" });
        app.secretVault.create("SEC_NOT_MINE", { value: sentinel, bots: ["pi"], by: "settings" });
        runGit(folder, "init", "-q");
        writeFileSync(join(folder, ".gitignore"), ".env\n");
        const target = join(folder, ".env");
        const original =
            "# untouched\r\nKEEP=other\r\n export SEC_EXPORT = old  # keep inline\r\n" +
            "MULTILINE='first\r\nSEC_EXPORT=not-an-assignment\r\nlast'\r\n";

        writeFileSync(target, original, { mode: 0o644 });
        const tab = fakeTab(id, owner(app));

        await app.attach(tab.client);
        const args = { names: [exportName] };

        assert.deepEqual(JSON.parse(await call(id, "write_dotenv", args)), {
            wrote: [exportName],
            path: ".env",
            git: "ignored",
        });
        const written = readFileSync(target, "utf8");

        assert.equal(written, original.replace(" = old ", ` = \`${sentinel}\` `));
        assert.equal(parseEnv(written)[exportName], sentinel);
        assertPrivateMode(target, 0o600);
        await until(
            () => JSON.stringify(tab.events).includes("wrote"),
            "the export result live frame",
        );
        assertNotSeen(marker, tab.events);

        assert.match(
            await call(id, "write_dotenv", { names: [exportName, "SEC_NOT_MINE"] }),
            /not allowed: SEC_NOT_MINE/,
        );
        assert.equal(readFileSync(target, "utf8"), written);

        runGit(folder, "add", "-f", ".env");
        assert.match(await call(id, "write_dotenv", args), /tracked by Git/);
        assert.equal(readFileSync(target, "utf8"), written);
        assertNotSeen(marker, tab.events);

        const result = await call(id, "write_dotenv", { ...args, path: ".env.local" });
        const [summary, warning] = result.split("\n");

        assert.equal(JSON.parse(summary!).git, "unignored");
        assert.equal(warning, "Warning: .env.local is not ignored by Git");

        writeFileSync(join(folder, ".git", "index"), "not an index");
        assert.match(
            await call(id, "write_dotenv", { ...args, path: ".env.failed" }),
            /verify the Git index/,
        );
        assert.ok(!existsSync(join(folder, ".env.failed")));
        assertNotSeen(marker, tab.events);
    },
);

test(
    "write_dotenv refuses a target tracked only by an outer Git repository",
    { skip: !supportsDotenv() },
    async () => {
        const outer = mkdtempSync(join(root, "dotenv-outer-"));
        const middle = join(outer, "middle[1]");
        const folder = join(middle, "inner");
        const target = join(folder, ".env");
        const original = "SEC_NESTED=unchanged\n";

        mkdirSync(folder, { recursive: true });
        runGit(outer, "init", "-q");
        writeFileSync(target, original);
        runGit(outer, "--literal-pathspecs", "add", "--", "middle[1]/inner/.env");
        runGit(middle, "init", "-q");
        runGit(folder, "init", "-q");
        const { id, bot } = await hostBot("Nested dotenv writer", folder);

        app.secretVault.create("SEC_NESTED", {
            value: "fake-do-not-write",
            bots: [bot.id],
            by: "settings",
        });
        assert.match(await call(id, "write_dotenv", { names: ["SEC_NESTED"] }), /tracked by Git/);
        assert.equal(readFileSync(target, "utf8"), original);
    },
);

test(
    "write_dotenv refuses unsafe filenames, target types and ambiguous assignments without editing them",
    { skip: process.platform !== "linux" },
    async () => {
        const folder = mkdtempSync(join(root, "dotenv-refuse-"));
        const { id, bot } = await hostBot("Dotenv refuser", folder);
        const args = { names: ["SEC_REFUSE"] };
        const target = join(folder, ".env");

        app.secretVault.create("SEC_REFUSE", {
            value: "fake-not-written",
            bots: [bot.id],
            by: "settings",
        });

        for (const [body, problem] of [
            ["SEC_REFUSE=old\r\nexport SEC_REFUSE=duplicate\r\n", /duplicate/],
            ["SEC_REFUSE='first\nsecond'\n", /multiline/],
            ["SEC_REFUSE='old' trailing-junk\n", /ambiguous syntax/],
            ["#".repeat(256 * 1024 + 1), /larger than 256 KiB/],
        ] as const) {
            writeFileSync(target, body);
            assert.match(await call(id, "write_dotenv", args), problem);
            assert.equal(readFileSync(target, "utf8"), body);
        }

        for (const path of [
            ".env.example",
            ".env.local.example",
            "../.env",
            ".env.bad/extra",
            ".env..bad",
        ]) {
            assert.match(await call(id, "write_dotenv", { ...args, path }), /workspace root/);
            assert.ok(!existsSync(join(folder, path)));
        }

        assert.match(
            await call(id, "write_dotenv", { names: [...args.names, ...args.names] }),
            /once/,
        );
        const outside = join(folder, "do-not-edit");

        writeFileSync(outside, "untouched");
        rmSync(target);
        symlinkSync(outside, target);
        assert.match(await call(id, "write_dotenv", args), /regular file/);
        assert.equal(readFileSync(outside, "utf8"), "untouched");
    },
);

test("workspace tools need a verified live BW1 workspace before vault access", async (t) => {
    const original = mkdtempSync(join(root, "old-workspace-"));
    const workspace = mkdtempSync(join(root, "bw1-"));
    const { id, bot } = await hostBot("Workspace changer", original);
    const { id: guestless } = await startProfileSession(app, owner(app), id, "sec2-before-move");

    await app.bots.update(owner(app), id, { workspacePath: workspace });
    const { id: fresh } = await startProfileSession(app, owner(app), id, "sec2-after-move");
    const noBot = await newSession(app, workspace);
    const exported = { names: ["SEC_BW1"] };
    const configured = { name: "SEC2_BW1_SETTING", value: "1" };

    app.secretVault.create("SEC_BW1", {
        value: "fake-allowed-elsewhere",
        bots: [bot.id, "pi"],
        by: "settings",
    });
    app.config.setBotEnvNames([configured.name]);
    t.after(() => {
        app.config.removeInvite("sec2-scoped-invite");
        app.config.setBotEnvNames([]);
    });
    const before = vaultText();
    const read = app.secretVault.read;

    app.secretVault.read = () => {
        throw new Error("unexpected vault read");
    };

    try {
        for (const conversation of [id, guestless, noBot]) {
            assert.match(
                await call(conversation, "write_dotenv", exported),
                /current Host workspace/,
            );
            assert.match(await call(conversation, "set_env", configured), /current Host workspace/);
        }

        // Bot chats don't admit guests. Exercise the independent active-invite part of the private-turn guard.
        app.config.addInvite("sec2-scoped-invite", {
            role: "guest",
            session: String(fresh),
            createdBy: owner(app).id,
            expiresAt: Date.now() + 60_000,
        });
        assert.match(await call(fresh, "write_dotenv", exported), /owner's private/);
        assert.match(await call(fresh, "set_env", configured), /owner's private/);
        app.config.removeInvite("sec2-scoped-invite");
        assert.equal(vaultText(), before);
        assert.ok(!existsSync(join(original, ".env")));
        assert.ok(!existsSync(join(workspace, ".env")));
    } finally {
        app.secretVault.read = read;
    }

    if (process.platform === "linux") {
        assert.equal(JSON.parse(await call(fresh, "write_dotenv", exported)).git, "not_git");
    }

    assert.match(await call(fresh, "set_env", configured), /Set SEC2_BW1_SETTING/);
    assert.equal((await call(fresh, "bash", { command: 'echo "$SEC2_BW1_SETTING"' })).trim(), "1");
    assert.equal(
        (await call(id, "bash", { command: 'echo "${SEC2_BW1_SETTING:-absent}"' })).trim(),
        "absent",
    );
});

async function envSettings(t: import("node:test").TestContext) {
    const server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const port = (server.address() as { port: number }).port;

    return (names?: unknown, token = app.config.ownerToken) =>
        fetch(`http://127.0.0.1:${port}/api/secrets/env-names`, {
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
            },
            ...(names === undefined
                ? {}
                : { method: "PUT", body: JSON.stringify({ botEnvNames: names }) }),
        });
}

test("set_env honors live owner settings, scopes by workspace, and never shadows secrets", async (t) => {
    const folder = mkdtempSync(join(root, "settings-"));
    const { id, bot } = await hostBot("Env setter", folder);
    const other = await hostBot("Other workspace", mkdtempSync(join(root, "other-")));
    const marker = `fake-api-${randomBytes(12).toString("hex")}`;
    const settings = await envSettings(t);
    const env = { name: "SEC2_DEBUG", value: "1" };

    app.secretVault.create("SEC2_KEY", { value: marker, bots: [bot.id], by: "settings" });
    assert.deepEqual(await (await settings()).json(), { botEnvNames: [] });
    assert.match(await call(id, "set_env", env), /not allowed/);
    const guest = app.config.addUser("Env settings guest", "guest", []);

    assert.equal((await settings([env.name], guest.token)).status, 403);
    assert.equal((await settings(undefined, guest.token)).status, 403);
    app.config.removeUser(guest.user.id);
    assert.equal((await settings(["BASH_ENV"])).status, 400);
    assert.equal((await settings(["LD_PRELOAD"])).status, 400);
    assert.equal((await settings([env.name, "SEC2_KEY"])).status, 200);
    assert.deepEqual(new ConfigStore(dataDir).botEnvNames, [env.name, "SEC2_KEY"]);

    assert.match(await call(id, "set_env", { ...env, name: "GIT_DIR" }), /not allowed/);
    assert.match(await call(id, "set_env", { ...env, name: "SEC2_KEY" }), /already held/);
    assert.match(await call(id, "set_env", env), /Set SEC2_DEBUG/);
    assert.match(await call(other.id, "set_env", env), /another workspace/);
    assert.match(
        await call(id, "request_secret", { name: env.name, title: "Conflict" }),
        /^conflict:/,
    );
    assert.doesNotMatch(await call(id, "list_secrets", {}), /SEC2_DEBUG/);
    assert.match(await call(id, "write_dotenv", { names: [env.name] }), /not stored/);
    assert.equal(
        (await call(other.id, "bash", { command: 'echo "${SEC2_DEBUG:-absent}"' })).trim(),
        "absent",
    );

    const command = 'printf "%s\\n" "${SEC2_DEBUG:-absent}"';

    assert.equal((await call(id, "bash", { command })).trim(), "1");
    const merged = await call(id, "bash", {
        command: `${command}; echo "$SEC2_KEY"`,
        secrets: ["SEC2_KEY"],
    });

    assert.match(merged, /^1\s+\[redacted\]/);
    assertNotSeen(marker, []);
    assert.match(await call(id, "set_env", { ...env, value: "2" }), /Set SEC2_DEBUG/);
    assert.equal(new SecretVault(dataDir, () => {}).listEnv(folder)[env.name], "2");
    assert.equal((await settings([])).status, 200);
    assert.equal((await call(id, "bash", { command })).trim(), "absent");
});

test("bash rechecks the denylist even if an old vault and allow-list contain a blocked name", async () => {
    const folder = mkdtempSync(join(root, "denied-env-"));
    const { id } = await hostBot("Denied env fixture", folder);
    const names = Object.getOwnPropertyDescriptor(ConfigStore.prototype, "botEnvNames")!;
    const before = vaultText();
    const file = JSON.parse(before);

    file.entries.GIT_TERMINAL_PROMPT = {
        kind: "env",
        workspace: folder,
        value: "SEC2_MUST_NOT_INJECT",
        by: "settings",
        updated: new Date().toISOString(),
    };
    writeFileSync(vaultFile, JSON.stringify(file));
    // Bypass only ConfigStore's filter to exercise the use-time and tool-time denylists independently.
    Object.defineProperty(app.config, "botEnvNames", {
        ...names,
        get: () => ["GIT_TERMINAL_PROMPT"],
    });

    try {
        assert.match(
            await call(id, "set_env", { name: "GIT_TERMINAL_PROMPT", value: "different" }),
            /not allowed/,
        );
        assert.match(
            await call(id, "bash", {
                command:
                    'if [ "$GIT_TERMINAL_PROMPT" = SEC2_MUST_NOT_INJECT ]; then echo leaked; else echo blocked; fi',
            }),
            /^blocked/,
        );
    } finally {
        Reflect.deleteProperty(app.config, "botEnvNames");
        writeFileSync(vaultFile, before);
    }
});

test("an owner bot fork uses its bot's vault grants and loses access on invitation", async () => {
    const user = owner(app);
    const { id, bot } = await app.bots.create(user, {
        name: "Vault Fork",
        kind: "host",
        folder: work,
    });

    await app.commands.configure(id, user, { model: { provider: "faux", modelId: "faux-1" } });
    await app.toolPolicies.save(user, id, {
        tools: ["request_secret", "list_secrets", "bash", "routine", "webhook"],
    });
    await say(app, id, "Seed a private fork");
    const reply = (await app.transcripts.allEntries(id, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const { id: fork } = await app.commands.fork(id, user, { entryId: reply.id });
    const box = await card(fork, doing("request_secret", { name: "SEC_FORK", title: "Fork key" }));

    assert.equal(box.secret?.bot, bot.id);
    const stored = lastResult();

    app.answerSecret(box.id, { nonce: box.secret!.nonce, value, bots: [bot.id] }, user);
    assert.match(await stored, /^stored: SEC_FORK/);

    const expect = async (tool: string, args: object, pattern: RegExp) => {
        const count = results.length;

        await say(app, fork, doing(tool, args));
        assert.ok(results.length > count, `missing ${tool} result`);
        assert.match(results.at(-1)!, pattern);
    };

    await expect("list_secrets", {}, /^SEC_FORK$/);
    await expect("bash", { command: 'echo "$SEC_FORK"', secrets: ["SEC_FORK"] }, /\[redacted\]/);
    await expect("routine", { action: "list" }, /No routines/);
    await expect("webhook", { action: "list" }, /No webhooks/);
    const waiting = await card(
        fork,
        doing("request_secret", { name: "SEC_FORK_WAITING", title: "Pending key" }),
    );

    app.config.addInvite("vault-fork-invite", {
        role: "guest",
        session: String(fork),
        createdBy: user.id,
        expiresAt: app.now() + 60000,
    });

    try {
        assert.throws(
            () =>
                app.answerSecret(
                    waiting.id,
                    {
                        nonce: waiting.secret!.nonce,
                        value,
                        bots: [bot.id],
                    },
                    user,
                ),
            /private owner/i,
        );
        const skipped = lastResult();

        await app.answerApproval(waiting.id, false, user);
        await skipped;
        await expect("list_secrets", {}, /off in this bot.s tool list|private owner/i);
        await expect("routine", { action: "list" }, /off in this bot.s tool list|private owner/i);
    } finally {
        app.config.removeInvite("vault-fork-invite");
    }
});

test("the box stores a value the model never sees, and bash uses it with its output redacted", async () => {
    const id = await newSession(app);
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);
    const box = await card(id, doing("request_secret", { name: "SEC_A", title: "Key A" }));
    const pending = lastResult();

    assert.equal(box.ownerOnly, true);
    assert.equal(box.secret?.name, "SEC_A");
    // The generic route never stores it: an Allow there would say Stored with nothing stored.
    await assert.rejects(app.answerApproval(box.id, true, owner(app)), /Save a secret on its card/);
    // A card shown before (another nonce) can't store under this one.
    assert.throws(
        () => app.answerSecret(box.id, { nonce: "stale", value, bots: ["pi"] }, owner(app)),
        /no longer waiting/,
    );
    app.answerSecret(box.id, { nonce: box.secret!.nonce, value, bots: ["pi"] }, owner(app));
    assert.equal(await pending, 'stored: SEC_A. Use bash secrets: ["SEC_A"]');
    assert.deepEqual(answers.at(-1), { allow: true, by: owner(app).name });
    // A second Save of the same card finds it gone.
    assert.throws(
        () =>
            app.answerSecret(
                box.id,
                { nonce: box.secret!.nonce, value: "fake-other-1", bots: ["pi"] },
                owner(app),
            ),
        /no longer waiting/,
    );

    const commands = [
        'echo "$SEC_A"',
        // One line of output, written in two parts: the value arrives split across chunks.
        'printf "%s" "${SEC_A:0:9}"; sleep 0.3; printf "%s\\n" "${SEC_A:9}" >&1',
        'echo "$SEC_A" >&2; echo between; echo "$SEC_A"',
        // Past the old spill threshold (50 KB): no file of raw output.
        'for i in $(seq 4000); do echo "$SEC_A"; done',
        'echo "fail $SEC_A"; exit 3',
    ];

    // Through Codemode: the nested call is wrapped too, and its result reaches the script redacted.
    await say(
        app,
        id,
        doing("codemode", {
            code: 'return await tools.bash({ command: \'echo "$SEC_A"\', secrets: ["SEC_A"] });',
        }),
    );
    assert.match(results.at(-1)!, /\[redacted\]/);

    for (const command of commands) {
        await say(app, id, doing("bash", { command, secrets: ["SEC_A"] }));
        const shown = results.at(-1)!;

        assert.match(shown, /\[redacted\]/, command);
        assert.doesNotMatch(shown, /Full output/, command);
    }

    // The value reached the command: a transformation of it shows (a documented limit, here the proof it was set).
    await say(app, id, doing("bash", { command: 'echo "${#SEC_A}"', secrets: ["SEC_A"] }));
    assert.equal(results.at(-1)!.trim(), String(value.length));

    // An existing name is never replaced from chat.
    await say(app, id, doing("request_secret", { name: "SEC_A", title: "Again" }));
    assert.match(results.at(-1)!, /^exists: SEC_A/);

    await app.close();
    const files = filesUnder(dataDir);

    // Positive controls: the scan reads the vault and the database, so an empty scan can't pass.
    assert.ok(vaultText().includes(value));
    assert.ok(files.some((file) => /\.(sqlite|db)(-wal)?$/.test(file)));
    assert.ok(
        files.some((file) => !file.endsWith("vault.json") && readFileSync(file).includes("SEC_A")),
    );

    for (const file of files.filter((each) => each !== vaultFile)) {
        assert.ok(!readFileSync(file).includes(value), `the value is in ${file}`);
    }

    assert.ok(!requests.some((each) => each.includes(value)), "the value reached the model");
    assert.ok(!JSON.stringify(tab.events).includes(value), "the value is in a live frame");
    assert.ok(JSON.stringify(tab.events).includes("[redacted]"));
    assert.ok(!log.some((line) => line.includes(value)), "the value is in the log");
    assertPrivateMode(vaultFile, 0o600);
    assertPrivateMode(join(dataDir, "secrets"), 0o700);
});

const groupQuestions = [
    {
        header: "Scope",
        question: "Proceed with the test?",
        options: [{ label: "Yes" }, { label: "No" }],
    },
];
const askDraft = doing("ask", { questions: groupQuestions });
const secretDraft = (name: string) => doing("request_secret", { name, title: "A test key" });

async function makeCardGroup(cardApp: Awaited<ReturnType<typeof openApp>>) {
    const user = owner(cardApp);

    cardApp.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const create = async (name: string) =>
        (await cardApp.bots.create(user, { name, kind: "host", folder: work })).bot.id;
    const bot = await create("Card Tester");
    const peer = await create("Card Peer");
    const other = await create("Card Other");
    const group = await cardApp.groups.create(user, {
        name: "Enabled cards",
        members: [bot, peer, other],
    });

    return { group, bot, peer };
}

async function groupCards(t: TestContext, fixture: string) {
    const received: string[] = [];
    const model = scriptedModel((...args) => {
        const [request] = args;
        const { role, text } = lastText(request);

        received.push(JSON.stringify(request.messages));

        if (role === "toolResult" && text.startsWith("stored: GROUP_RICH_KEY.")) {
            return fauxAssistantMessage("Secret stored. @Card Peer please check.");
        }

        if (text.includes('<bot name="Card Tester">Secret stored.')) {
            return fauxAssistantMessage("Peer read the group's answer.");
        }

        return route(...args);
    });
    const start = () =>
        openApp(model, join(root, fixture), undefined, {
            log: (line) => log.push(line),
        });
    let current = await start();
    const listen = { host: "127.0.0.1", port: 0 };
    const handler = () => createHandler({ app: current, listen, restart: () => {} });
    let handle = handler();
    const server = createServer((req, res) => handle(req, res));

    await new Promise<void>((resolve) => server.listen(0, listen.host, resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await current.close();
    });
    const { port } = server.address() as { port: number };
    const { group, bot, peer } = await makeCardGroup(current);

    const call = async (
        path: string,
        expected: number,
        body?: unknown,
        token = current.config.ownerToken,
    ) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/${path}`, {
            method: body === undefined ? "GET" : "POST",
            body: JSON.stringify(body),
            headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
        });
        const text = await res.text();

        assert.equal(res.status, expected, text);

        return JSON.parse(text);
    };

    const detail = (): Promise<Awaited<ReturnType<typeof current.groups.get>>> =>
        call(`groups/${group.id}`, 200);

    const raised = async () => {
        await until(async () => (await detail()).pendingCards.length === 1, "a bound group card");

        return (await detail()).pendingCards[0]!;
    };

    const send = async (draft: string) =>
        call(`groups/${group.id}/messages`, 200, { text: `@Card Tester ${draft}` });

    return {
        get app() {
            return current;
        },
        received,
        bot,
        peer,
        group: group.id,
        call,
        detail,
        raised,
        send,
        settle: () => until(async () => !(await detail()).answering, "the group round to finish"),
        restart: async () => {
            await current.close();
            current = await start();
            handle = handler();
        },
    };
}

test("enabled group Ask and Secret cards are inline, and the Secret value reaches only the vault", async (t) => {
    const kit = await groupCards(t, "group-card-secrets");

    await kit.send(askDraft);
    const ask = await kit.raised();
    const askRoute = `approvals/${encodeURIComponent(ask.id)}`;

    assert.ok(ask.tool === "ask");
    assert.equal(ask.botId, kit.bot);
    assert.equal(ask.form?.fields[0]?.name, "q1");
    assert.equal("taskId" in ask || "requestedBy" in ask || "secret" in ask, false);
    await kit.call(askRoute, 400, { allow: true });
    await kit.call(askRoute, 200, { allow: true, values: { q1: "Yes" } });
    await kit.settle();
    assert.match((await kit.detail()).messages.at(-1)!.text, /Scope: Yes/);
    assert.deepEqual((await kit.detail()).pendingCards, []);

    await kit.send(secretDraft("GROUP_RICH_KEY"));
    const before = await kit.raised();

    assert.ok(before.tool === "request_secret");
    const raw = await kit.app.harness.snapshot(GroupsDoc, context);

    assert.equal(JSON.stringify(raw).includes(before.secret!.nonce), false);
    await kit.restart();
    const box = await kit.raised();

    assert.ok(box.tool === "request_secret");
    const sentinel = `group-sentinel-${randomBytes(12).toString("hex")}`;
    const save = `secrets/answer/${encodeURIComponent(box.id)}`;
    const draft = { nonce: box.secret!.nonce, bots: [kit.bot], value: sentinel };

    assert.equal(box.id, before.id);
    assert.notEqual(box.secret!.nonce, before.secret!.nonce);
    assert.equal("form" in box || "taskId" in box, false);
    assert.deepEqual(
        box.secret!.bots.map(({ id }) => id),
        [kit.bot],
    );
    await kit.call(save, 404, { ...draft, nonce: before.secret!.nonce });
    await kit.call(save, 400, { ...draft, bots: [kit.peer] });
    await kit.call(save, 400, { ...draft, bots: [kit.bot, kit.peer] });
    assert.equal(kit.app.secretVault.read().GROUP_RICH_KEY, undefined);
    await kit.call(save, 200, draft);
    await kit.settle();
    const entry = kit.app.secretVault.read().GROUP_RICH_KEY;

    assert.ok(entry !== undefined && entry.kind !== "env");
    assert.deepEqual(entry.bots, [kit.bot]);
    const stored = await kit.app.harness.snapshot(GroupsDoc, context);
    const room = stored!.groups[kit.group]!.rooms![kit.bot] as ConversationId;
    const transcript = await kit.app.transcripts.allEntries(room, true);

    assert.ok(
        kit.received.some((input) =>
            lastText({ messages: JSON.parse(input) }).text.includes(
                '<bot name="Card Tester">Secret stored.',
            ),
        ),
    );

    for (const surface of [stored, transcript, log, kit.received]) {
        assert.equal(JSON.stringify(surface).includes(sentinel), false);
    }
});

test("bot approval tools cannot decline a hidden group Ask", async (t) => {
    const kit = await groupCards(t, "bot-group-decline");
    const peer = kit.app.bots.list().find(({ bot }) => bot.id === kit.peer)!;

    await kit.send(askDraft);
    const ask = await kit.raised();

    assert.equal(await kit.app.sessionTools.deny(peer.conversationId, ask.id), false);
    assert.equal((await kit.detail()).pendingCards[0]?.id, ask.id);
    await kit.call(`approvals/${encodeURIComponent(ask.id)}`, 200, { allow: false });
    await kit.settle();
});

test("a reissued group Secret box cannot be skipped using its old nonce", async (t) => {
    const kit = await groupCards(t, "group-skip-nonce");

    await kit.send(secretDraft("SKIP_GROUP_KEY"));
    const before = await kit.raised();

    assert.ok(before.tool === "request_secret");
    await kit.restart();
    const box = await kit.raised();

    assert.ok(box.tool === "request_secret");
    assert.equal(box.id, before.id);
    assert.notEqual(box.secret.nonce, before.secret.nonce);
    const skip = `approvals/${encodeURIComponent(box.id)}`;

    await kit.call(skip, 404, { allow: false, nonce: before.secret.nonce });
    await kit.call(skip, 404, { allow: false });
    assert.equal((await kit.detail()).pendingCards[0]?.id, box.id);
    await kit.call(skip, 200, { allow: false, nonce: box.secret.nonce });
    await kit.settle();
    assert.equal(kit.app.secretVault.read().SKIP_GROUP_KEY, undefined);
});

test("stopped or detached group cards lose authority even while a card is still pending", async (t) => {
    const kit = await groupCards(t, "stale-group-cards");
    const guest = kit.app.config.addUser("Guest", "guest");

    await kit.send(askDraft);
    const ask = await kit.raised();
    const decline = `approvals/${encodeURIComponent(ask.id)}`;

    await kit.call(`groups/${kit.group}`, 403, undefined, guest.token);
    await kit.call(decline, 404, { allow: false }, guest.token);
    await kit.call(decline, 200, { allow: false });
    await kit.settle();
    await kit.send(askDraft);
    const stopped = await kit.raised();

    await kit.call(`groups/${kit.group}/stop`, 200, {});
    await kit.call(`approvals/${encodeURIComponent(stopped.id)}`, 404, { allow: false });
    assert.deepEqual((await kit.detail()).pendingCards, []);

    await kit.send(secretDraft("DETACHED_GROUP_KEY"));
    const box = await kit.raised();

    assert.ok(box.tool === "request_secret");
    const skip = `approvals/${encodeURIComponent(box.id)}`;
    const save = `secrets/answer/${encodeURIComponent(box.id)}`;
    const draft = { nonce: box.secret!.nonce, bots: [kit.bot], value };
    const abort = kit.app.commands.abort.bind(kit.app.commands);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    t.mock.method(kit.app.commands, "abort", async (...args: Parameters<typeof abort>) => {
        entered.resolve();
        await release.promise;

        return abort(...args);
    });
    const removal = kit.app.groups.removeMember(owner(kit.app), kit.group, kit.bot);

    try {
        await entered.promise;
        assert.equal(
            kit.app.approvals.all().some(({ id }) => id === box.id),
            true,
        );
        assert.deepEqual((await kit.detail()).pendingCards, []);
        await kit.call(skip, 404, { allow: false, nonce: box.secret.nonce });
        await kit.call(save, 404, draft);
        assert.equal(kit.app.secretVault.read().DETACHED_GROUP_KEY, undefined);
    } finally {
        release.resolve();
        await removal;
    }
});

test("only ticked bots use a secret, subagents never do, and a broken vault is refused", async () => {
    // The first test closed its app: this is a restart on the same data.
    const restarted = await open();

    again = restarted;

    const bot = await restarted.bots.create(owner(restarted), {
        name: "Keeper",
        role: "Keeps",
        kind: "host",
        folder: work,
    });

    await restarted.commands.configure(bot.id, owner(restarted), {
        model: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
    });

    const sayTo = async (text: string) => {
        await say(restarted, bot.id, text);

        return results.at(-1)!;
    };

    // SEC_A is Pi's only: the bot neither uses nor lists it.
    assert.match(
        await sayTo(doing("bash", { command: 'echo "$SEC_A"', secrets: ["SEC_A"] })),
        /not allowed: SEC_A/,
    );
    assert.match(await sayTo(doing("list_secrets", {})), /^No secrets for this bot/);

    // The bot asks; the owner unticks it: stored, but not for this bot.
    await restarted.commands.submit(bot.id, owner(restarted), {
        text: doing("request_secret", { name: "SEC_B", title: "Key B" }),
        requestId: crypto.randomUUID(),
    });
    await until(() => restarted.approvals.forConversation(bot.id).length === 1, "the bot's box");
    const box = restarted.approvals.forConversation(bot.id)[0]!;
    const count = results.length;

    assert.equal(box.secret?.bot, bot.bot.id);
    assert.ok(box.secret?.bots.some((each) => each.id === "pi"));
    restarted.answerSecret(
        box.id,
        { nonce: box.secret!.nonce, value, bots: ["pi"] },
        owner(restarted),
    );
    await until(() => results.length > count, "the bot's result");
    assert.equal(results.at(-1), "stored: SEC_B (not for this bot)");

    // Skip leaves the vault as it was, and a Save after it finds the card gone.
    await restarted.commands.submit(bot.id, owner(restarted), {
        text: doing("request_secret", { name: "SEC_C", title: "Key C" }),
        requestId: crypto.randomUUID(),
    });
    await until(() => restarted.approvals.forConversation(bot.id).length === 1, "another box");
    const skipped = restarted.approvals.forConversation(bot.id)[0]!;
    const before = vaultText();

    await restarted.answerApproval(skipped.id, false, owner(restarted));
    assert.throws(
        () =>
            restarted.answerSecret(
                skipped.id,
                { nonce: skipped.secret!.nonce, value, bots: [bot.bot.id] },
                owner(restarted),
            ),
        /no longer waiting/,
    );
    await until(() => results.at(-1)?.startsWith("skipped") === true, "skipped");
    assert.equal(vaultText(), before);

    // A subagent of Pi's session, with SEC_A on Pi's list, is still refused.
    const id = await newSession(restarted);

    await say(
        restarted,
        id,
        doing("team", { action: "start", mode: "quick", name: "helper", message: "use the key" }),
    );
    await until(
        () => results.some((each) => each.includes("only available in the owner's private")),
        "the subagent's refusal",
    );

    // A vault that can't be parsed is refused and left as it is.
    writeFileSync(vaultFile, '{"version":1,"entries":{"SEC_A":', { mode: 0o600 });
    await say(restarted, id, doing("list_secrets", {}));
    await until(
        () => results.some((each) => /not valid JSON/.test(each)),
        "the broken vault's refusal",
    );
    assert.equal(readFileSync(vaultFile, "utf8"), '{"version":1,"entries":{"SEC_A":');
    assert.ok(!log.some((line) => line.includes(value)));
});

test("vault write failure preserves previous bytes", unixModes(), () => {
    const home = mkdtempSync(join(root, "vault-"));
    const vault = new SecretVault(home, () => {});

    vault.create("KEEP_ME", { value, bots: ["pi"], by: "box" });
    const before = readFileSync(join(home, "secrets", "vault.json"), "utf8");

    // The new file can't be written: nothing is renamed over the vault, and no temp file stays.
    chmodSync(join(home, "secrets"), 0o500);

    try {
        assert.throws(() => vault.create("NEW_ONE", { value, bots: ["pi"], by: "box" }));
    } finally {
        chmodSync(join(home, "secrets"), 0o700);
    }

    assert.equal(readFileSync(join(home, "secrets", "vault.json"), "utf8"), before);
    assert.deepEqual(readdirSync(join(home, "secrets")), ["vault.json"]);
});

test("SEC3 owner vault routes enforce unscoped owner auth, never echo values, and mutate atomically", async (t) => {
    const { sec3App, sec3Log, apiCall } = await sec3Fixture(t);
    const ownerToken = sec3App.config.ownerToken;
    const guest = sec3App.config.addUser("Sec3 Guest", "guest");
    const scopedOwner = sec3App.config.addUser("Scoped Owner", "owner", ["1"]);
    const sentinelA = `fake-sec3-${randomBytes(10).toString("hex")}`;
    const sentinelB = `fake-sec3-next-${randomBytes(10).toString("hex")}`;
    const envSentinel = `fake-env-${randomBytes(8).toString("hex")}`;
    const prevEnvToken = process.env.SEC3_TEST_TOKEN;

    process.env.SEC3_TEST_TOKEN = envSentinel;
    t.after(() => {
        if (prevEnvToken === undefined) {
            delete process.env.SEC3_TEST_TOKEN;
        } else {
            process.env.SEC3_TEST_TOKEN = prevEnvToken;
        }
    });

    // Unauthenticated, guest, and session-scoped owner are rejected before touching vault.
    assert.equal((await apiCall("list")).status, 401);
    assert.equal((await apiCall("list", {}, guest.token)).status, 404);
    assert.equal((await apiCall("list", {}, scopedOwner.token)).status, 403);
    assert.equal(
        (
            await apiCall(
                "entry/SEC3_NOPE",
                { method: "POST", body: JSON.stringify({ value: sentinelA, bots: ["pi"] }) },
                guest.token,
            )
        ).status,
        404,
    );
    assert.equal(
        (
            await apiCall(
                "entry/SEC3_NOPE",
                { method: "PUT", body: JSON.stringify({ value: sentinelA, bots: ["pi"] }) },
                scopedOwner.token,
            )
        ).status,
        403,
    );

    const activeBot = await sec3App.bots.create(owner(sec3App), {
        name: "Active Keeper",
        kind: "host",
        folder: work,
    });
    const retiredBot = await sec3App.bots.create(owner(sec3App), {
        name: "Old Keeper",
        kind: "host",
        folder: work,
    });

    await sec3App.bots.setRetired(owner(sec3App), retiredBot.id, true);

    // Create secret: no value echo in response.
    const created = await apiCall(
        "entry/SEC3_KEY",
        {
            method: "POST",
            body: JSON.stringify({
                value: sentinelA,
                bots: [activeBot.bot.id, "pi"],
                note: "Primary key",
            }),
        },
        ownerToken,
    );

    assert.equal(created.status, 200);
    assert.deepEqual(created.data, { ok: true, name: "SEC3_KEY" });
    assert.ok(!created.text.includes(sentinelA));

    const original = sec3App.secretVault.read().SEC3_KEY;
    const duplicate = await apiCall(
        "entry/SEC3_KEY",
        { method: "POST", body: JSON.stringify({ value: sentinelB, bots: ["pi"] }) },
        ownerToken,
    );

    assert.equal(duplicate.status, 409);
    assert.deepEqual(sec3App.secretVault.read().SEC3_KEY, original);

    // Update bots and note without `value`: keeps stored value untouched.
    const patched = await apiCall(
        "entry/SEC3_KEY",
        { method: "PUT", body: JSON.stringify({ bots: ["pi"], note: "Pi only" }) },
        ownerToken,
    );

    assert.equal(patched.status, 200);
    const edited = sec3App.secretVault.read().SEC3_KEY;

    assert.ok(edited?.kind === "secret");
    assert.equal(edited.value, sentinelA);
    assert.equal(edited.note, "Pi only");
    assert.deepEqual(edited.bots, ["pi"]);

    // Replace value cleanly without echo, even when the stored note contains the value.
    const replaced = await apiCall(
        "entry/SEC3_KEY",
        {
            method: "PUT",
            body: JSON.stringify({ value: sentinelB, bots: ["pi"], note: `Key: ${sentinelB}` }),
        },
        ownerToken,
    );

    assert.equal(replaced.status, 200);
    assert.ok(!replaced.text.includes(sentinelB));
    assert.equal((sec3App.secretVault.read().SEC3_KEY as { value: string }).value, sentinelB);

    // Reject invalid values, unknown/retired bots, and cross-kind overwrite.
    assert.equal(
        (
            await apiCall(
                "entry/SEC3_SHORT",
                { method: "PUT", body: JSON.stringify({ value: "short", bots: ["pi"] }) },
                ownerToken,
            )
        ).status,
        400,
    );
    assert.equal(
        (
            await apiCall(
                "entry/SEC3_KEY",
                { method: "PUT", body: JSON.stringify({ bots: [retiredBot.bot.id] }) },
                ownerToken,
            )
        ).status,
        400,
    );
    const workspaceValue = "fake-sec3-workspace-value";

    sec3App.secretVault.setEnv("SEC3_ENV_ONLY", {
        workspace: work,
        value: workspaceValue,
        note: `Flag: ${workspaceValue}`,
        by: "tool",
    });
    assert.equal(
        (
            await apiCall(
                "entry/SEC3_ENV_ONLY",
                { method: "POST", body: JSON.stringify({ value: sentinelA, bots: ["pi"] }) },
                ownerToken,
            )
        ).status,
        409,
    );

    // Denylist enforcement on PUT env-names.
    const denied = await apiCall(
        "env-names",
        { method: "PUT", body: JSON.stringify({ botEnvNames: ["LD_PRELOAD"] }) },
        ownerToken,
    );

    assert.equal(denied.status, 400);
    assert.match(denied.data.error, /denylist/);

    const allowed = await apiCall(
        "env-names",
        { method: "PUT", body: JSON.stringify({ botEnvNames: ["SEC3_ENV_ONLY"] }) },
        ownerToken,
    );

    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.data, { ok: true, botEnvNames: ["SEC3_ENV_ONLY"] });

    // GET list returns metadata + serverEnvNames (names only!) with zero secret or env values.
    const listed = await apiCall("list", {}, ownerToken);

    assert.equal(listed.status, 200);
    assert.ok(!listed.text.includes(sentinelA));
    assert.ok(!listed.text.includes(sentinelB));
    assert.ok(!listed.text.includes(workspaceValue));
    assert.ok(!listed.text.includes(envSentinel));
    assert.ok(listed.data.secrets.every((entry: object) => !Object.hasOwn(entry, "note")));
    assert.ok(listed.data.serverEnvNames.includes("SEC3_TEST_TOKEN"));
    assert.ok(
        listed.data.bots.some(
            (b: { id: string; retired?: boolean }) =>
                b.id === retiredBot.bot.id && b.retired === true,
        ),
    );
    assert.deepEqual(
        listed.data.secrets.map((s: { name: string; kind: string }) => [s.name, s.kind]),
        [
            ["SEC3_ENV_ONLY", "env"],
            ["SEC3_KEY", "secret"],
        ],
    );

    // DELETE removes both secret and env entries cleanly.
    const delSecret = await apiCall("entry/SEC3_KEY", { method: "DELETE" }, ownerToken);
    const delEnv = await apiCall("entry/SEC3_ENV_ONLY", { method: "DELETE" }, ownerToken);
    const delMissing = await apiCall("entry/SEC3_KEY", { method: "DELETE" }, ownerToken);

    assert.deepEqual(delSecret.data, { ok: true, deleted: true });
    assert.deepEqual(delEnv.data, { ok: true, deleted: true });
    assert.deepEqual(delMissing.data, { ok: true, deleted: false });
    assert.deepEqual(sec3App.secretVault.read(), {});
    assert.ok(!sec3Log.some((line) => line.includes(sentinelA) || line.includes(sentinelB)));
});

async function sec3Fixture(t: import("node:test").TestContext) {
    const sec3Dir = join(root, "secrets-sec3-data");
    const sec3Log: string[] = [];
    const sec3App = await openApp(scriptedModel(route), sec3Dir, undefined, {
        log: (line) => sec3Log.push(line),
    });
    const server = createServer(
        createHandler({ app: sec3App, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        server.close();
        await sec3App.close();
    });
    const port = (server.address() as { port: number }).port;

    const apiCall = async (path: string, init: RequestInit = {}, token?: string) => {
        const res = await fetch(`http://127.0.0.1:${port}/api/x/secrets/${path}`, {
            ...init,
            headers: {
                ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
                "x-nadi": "1",
                ...(init.body === undefined ? {} : { "content-type": "application/json" }),
            },
        });
        const text = await res.text();

        return { status: res.status, text, data: text ? JSON.parse(text) : {} };
    };

    return { sec3App, sec3Log, apiCall };
}

function supportsDotenv() {
    return ["linux", "win32", "darwin"].includes(process.platform);
}

function assertPrivateMode(path: string, mode: number) {
    if (process.platform !== "win32") {
        assert.equal(statSync(path).mode & 0o777, mode);
    }
}

test("vault keeps native bytes on Windows and repairs private modes on Linux", (t) => {
    const home = mkdtempSync(join(root, "vault-modes-"));
    const dir = join(home, "secrets");
    const path = join(dir, "vault.json");
    const vault = new SecretVault(home, () => {});
    const other = mkdtempSync(join(root, "vault-elsewhere-"));
    const native = process.platform;

    vault.create("FIRST", { value, bots: ["pi"], by: "box" });

    if (process.platform !== "win32") {
        chmodSync(dir, 0o755);
        chmodSync(path, 0o644);
    }

    const windows = t.mock.property(process, "platform", "win32");
    const mode = statSync(path).mode;

    assert.equal(vault.read().FIRST?.value, value);
    assert.equal(statSync(path).mode, mode);
    vault.create("SECOND", { value, bots: ["pi"], by: "box" });
    assert.deepEqual(Object.keys(vault.read()), ["FIRST", "SECOND"]);
    symlinkSync(dir, join(other, "secrets"), native === "win32" ? "junction" : "dir");
    assert.throws(() => new SecretVault(other, () => {}).read(), /folder must be a directory/);
    windows.mock.restore();
    assert.throws(() => new SecretVault(other, () => {}).read(), /folder must be a directory/);

    if (process.platform === "linux") {
        chmodSync(path, 0o644);
        assert.equal(vault.read().SECOND?.value, value);
        assert.equal(statSync(path).mode & 0o777, 0o600);
        vault.create("THIRD", { value, bots: ["pi"], by: "box" });
        assert.equal(statSync(dir).mode & 0o777, 0o700);
    }
});

for (const platform of ["win32", "darwin"] as const) {
    test(
        `dotenv on ${platform} writes in place but refuses tracked files and links`,
        {
            skip:
                process.platform === "win32" &&
                platform === "darwin" &&
                "Windows Git does not emit a Darwin worktree path",
        },
        async (t) => {
            const { realpathSync } = await import("node:fs");
            const { writeDotenv } = await import("../../../src/server/access/write-dotenv.ts");
            const workspace = realpathSync.native(mkdtempSync(join(root, "portable-env-")));
            const target = join(workspace, ".env");
            const before = "# fixture\r\nKEEP='unchanged'\r\n";
            const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace });
            const native = process.platform;

            git("init", "-q");
            writeFileSync(join(workspace, ".gitignore"), ".env\n");
            writeFileSync(target, before);
            t.mock.property(process, "platform", platform);
            assert.deepEqual(writeDotenv(workspace, undefined, { ADDED: "fixture" }), {
                path: ".env",
                git: "ignored",
            });
            const saved = readFileSync(target, "utf8");

            assert.equal(saved, before + "ADDED='fixture'\r\n");
            git("add", "-f", ".env");
            assert.throws(
                () => writeDotenv(workspace, undefined, { ADDED: "other" }),
                /tracked by Git/,
            );
            assert.equal(readFileSync(target, "utf8"), saved);

            if (platform === "win32") {
                assert.throws(
                    () => writeDotenv(workspace, ".env.", { ADDED: "other" }),
                    /workspace root/,
                );
            }

            writeFileSync(join(workspace, ".ENV.Case"), before);
            git("add", "-f", ".ENV.Case");
            assert.throws(
                () => writeDotenv(workspace, ".env.case", { ADDED: "other" }),
                /tracked by Git/,
            );

            const linked = join(workspace, ".env.linked");

            if (native === "win32") {
                symlinkSync(workspace, linked, "junction");
            } else {
                symlinkSync(target, linked, "file");
            }

            assert.throws(
                () => writeDotenv(workspace, ".env.linked", { ADDED: "other" }),
                /regular file/,
            );
            assert.equal(readFileSync(target, "utf8"), saved);
        },
    );
}

test("portable dotenv refuses a swapped workspace before writing stage bytes", async (t) => {
    const { default: fs } = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const { writeDotenv } = await import("../../../src/server/access/write-dotenv.ts");
    const workspace = fs.realpathSync.native(mkdtempSync(join(root, "dotenv-swap-")));
    const original = `${workspace}-original`;
    const open = fs.openSync;
    const close = fs.closeSync;
    let stage: number | undefined;
    let bytes: number | undefined;

    execFileSync("git", ["init", "-q"], { cwd: workspace });
    t.mock.property(process, "platform", "win32");
    const opening = t.mock.method(
        fs,
        "openSync",
        (path: import("node:fs").PathLike, flags: string | number, mode?: number) => {
            if (typeof path === "string" && path.endsWith(".tmp")) {
                fs.renameSync(workspace, original);
                fs.mkdirSync(workspace);
                stage = open(path, flags, mode);

                return stage;
            }

            return open(path, flags, mode);
        },
    );
    const closing = t.mock.method(fs, "closeSync", (fd: number) => {
        if (fd === stage) {
            bytes = fs.fstatSync(fd).size;
        }

        close(fd);
    });

    syncBuiltinESMExports();

    try {
        assert.throws(
            () => writeDotenv(workspace, undefined, { FIXTURE: "not written" }),
            /workspace changed/i,
        );
        assert.equal(bytes, 0);
        assert.deepEqual(readdirSync(workspace), []);
    } finally {
        opening.mock.restore();
        closing.mock.restore();
        syncBuiltinESMExports();
    }
});

function unixModes() {
    return {
        skip: process.platform === "win32" && "chmod cannot deny writes to a Windows directory",
    };
}

test("Windows dotenv ignores mixed-case Git environment overrides", async (t) => {
    const { default: children } = await import("node:child_process");
    const { realpathSync } = await import("node:fs");
    const { syncBuiltinESMExports } = await import("node:module");
    const { writeDotenv } = await import("../../../src/server/access/write-dotenv.ts");
    const workspace = realpathSync.native(mkdtempSync(join(root, "dotenv-git-env-")));
    const target = join(workspace, ".env");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace });
    const key = "Git_Index_File";
    const original = process.env[key];
    const spawn = children.spawnSync;

    git("init", "-q");
    writeFileSync(target, "FIXTURE=previous\n");
    git("add", "-f", ".env");
    process.env[key] = join(workspace, "unused-index");
    t.mock.property(process, "platform", "win32");
    const spawning = t.mock.method(children, "spawnSync", ((
        command: string,
        ...args: unknown[]
    ) => {
        if (command === "git") {
            const { env } = args[1] as import("node:child_process").SpawnSyncOptions;

            assert.ok(env);
            assert.equal(
                Object.keys(env).some((name) => name.toUpperCase() === "GIT_INDEX_FILE"),
                false,
            );
        }

        return Reflect.apply(spawn, children, [command, ...args]);
    }) as typeof children.spawnSync);

    syncBuiltinESMExports();

    try {
        assert.throws(
            () => writeDotenv(workspace, undefined, { FIXTURE: "other" }),
            /tracked by Git/,
        );
        assert.equal(readFileSync(target, "utf8"), "FIXTURE=previous\n");
    } finally {
        if (original === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = original;
        }

        spawning.mock.restore();
        syncBuiltinESMExports();
    }
});
