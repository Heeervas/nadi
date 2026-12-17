import {
    cleanUp,
    context,
    lastText,
    modelTexts,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { createHandler } from "../../../src/server/http.ts";
import { hostRealpath } from "../../../src/server/runtime/paths.ts";
import { agentFrontmatter } from "../../../src/server/nadi/agent-files/agent-files.ts";
import { listStarterUpdates } from "../../../src/server/nadi/bots/bot-packs.ts";

const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const call = role === "user" ? /CALL (\w+) (.+)$/.exec(text) : null;

    return call === null
        ? fauxAssistantMessage([fauxText("Ready")])
        : fauxAssistantMessage([fauxToolCall(call[1]!, JSON.parse(call[2]!))], {
              stopReason: "toolUse",
          });
});

after(cleanUp);

async function open(t: TestContext, mainBot = false) {
    const app = await openApp(model, mkdtempSync(join(root, "packs-data-")), undefined, {
        mainBot,
    });
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await app.close();

        for (const folder of app.bots.agentFolders()) {
            rmSync(folder, { recursive: true, force: true });
        }
    });
    const port = (server.address() as { port: number }).port;
    const request = (url: string, body?: unknown, token = app.config.ownerToken, header = "1") =>
        fetch(`http://127.0.0.1:${port}/api/${url}`, {
            headers: {
                authorization: `Bearer ${token}`,
                "X-Nadi": header,
                "Content-Type": "application/json",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });
    const packs = (...args: [body?: unknown, token?: string, header?: string]) =>
        request("bot-packs", ...args);

    return { app, request, packs };
}

test("starter updates bind the selection to the preview and back up edited bots", async (t) => {
    const { app, packs, request } = await open(t, true);
    const route = "bot-packs/updates";
    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "owner", ["1"]);

    for (const token of [guest.token, scoped.token]) {
        assert.equal((await request(route, undefined, token)).status, 403);
        assert.equal((await request(route, { ids: [] }, token)).status, 403);
    }

    const skill = join(app.home, ".agents", "skills", "om");

    mkdirSync(skill, { recursive: true });
    t.after(() => rmSync(skill, { recursive: true, force: true }));
    assert.deepEqual((await (await request(route)).json()).shadowedSkills, []);
    writeFileSync(join(skill, "SKILL.md"), "---\nname: om\n---\nLocal override\n");
    assert.deepEqual((await (await request(route)).json()).shadowedSkills, ["om"]);
    assert.equal((await request(route, { ids: "not an array" })).status, 400);
    assert.equal((await packs({ packs: [], setupOm: true })).status, 200);
    const file = join(app.bots.agentFolders()[0]!, "nadi-starter-assistant.md");
    const installed = readFileSync(file, "utf8");
    const hashLine = /^nadiStarterHash: ["']?[0-9a-f]{16}["']?\n/m;
    const bare = installed.replace(hashLine, "");
    const outdated = `${bare}\nEarlier built-in instructions.\n`;
    const hash = createHash("sha256").update(outdated).digest("hex").slice(0, 16);
    const list = async () => (await (await request(route)).json()).bots;

    assert.match(installed, hashLine);
    assert.deepEqual(await list(), []);
    writeFileSync(
        file,
        installed.replace(hashLine, `nadiStarterHash: "${hash}"\n`) +
            "\nEarlier built-in instructions.\n",
    );
    const [clean] = await list();

    assert.equal(clean.status, "clean");
    assert.match(clean.diff, /- Earlier built-in instructions/);
    assert.deepEqual(await (await request(route, { ids: [clean.id] })).json(), {
        updated: [clean.id],
        backups: [],
    });
    const legacy =
        bare
            .replace(
                /^name: Assistant$/m,
                `name: My Assistant\nnadiFolder: ${JSON.stringify(work)}`,
            )
            .replace(/^nadi:$/m, "nadi:\n  model: faux-native/faux-1") + "\nMy notes.\n";

    writeFileSync(file, legacy);
    assert.deepEqual(await (await request(route, { ids: [clean.id] })).json(), {
        updated: [],
        backups: [],
    });
    const [modified] = await list();

    assert.equal(modified.status, "modified");
    assert.equal(modified.name, "My Assistant");
    const reply = await request(route, { ids: [modified.id] });

    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { updated: [modified.id], backups: [`${file}.bak`] });
    assert.equal(readFileSync(`${file}.bak`, "utf8"), legacy);
    const refreshed = readFileSync(file, "utf8");

    assert.match(refreshed, /^name: My Assistant$/m);
    assert.match(refreshed, /^nadiFolder: /m);
    assert.match(refreshed, /model: faux-native\/faux-1/);
    assert.deepEqual(await list(), []);
});

test("pack API is owner-only and does not install when listing or validating", async (t) => {
    const { app, packs, request } = await open(t);
    const guest = app.config.addUser("Guest", "guest");
    const scoped = app.config.addUser("Scoped", "owner", ["1"]);

    for (const token of [guest.token, scoped.token]) {
        assert.equal((await packs(undefined, token)).status, 403);
        assert.equal((await packs({ packs: ["developer"] }, token)).status, 403);
    }

    assert.equal((await packs({ packs: ["developer"] }, undefined, "")).status, 403);
    const listed = await packs();

    assert.equal(listed.status, 200);
    const { packs: catalog } = await listed.json();

    assert.deepEqual(
        catalog.map(({ id }: { id: string }) => id),
        ["skills", "developer", "marketing", "home"],
    );
    assert.deepEqual(
        catalog
            .filter(({ defaultSelected }: { defaultSelected: boolean }) => defaultSelected)
            .map(({ id }: { id: string }) => id),
        ["skills"],
    );
    const developer = catalog.find(({ id }: { id: string }) => id === "developer");

    assert.equal(developer.requiresBrowser, true);
    assert.deepEqual(
        developer.bots.map(({ name }: { name: string }) => name),
        ["Dev Coordinator", "Scout", "Researcher", "Builder", "Reviewer"],
    );
    const listBrowsers = [
        ...new Set(
            catalog.flatMap(({ bots }: { bots: { name: string; requiresBrowser: boolean }[] }) =>
                bots.filter(({ requiresBrowser }) => requiresBrowser).map(({ name }) => name),
            ),
        ),
    ];

    assert.deepEqual(listBrowsers, ["Skill Finder", "Researcher", "Watcher"]);
    assert.equal(app.bots.list().length, 0);
    assert.equal((await packs({ packs: ["developer", "../home"] })).status, 400);
    assert.equal((await packs({ packs: ["developer"], folder: "relative" })).status, 400);
    assert.equal(app.bots.list().length, 0);
    assert.equal((await request("bot-packs/extra")).status, 404);
});

test("concurrent installs and retries preserve existing names, files and owner edits", async (t) => {
    const { app, packs } = await open(t);
    const [folder, pi] = app.bots.agentFolders() as [string, string, string];
    const existing = await app.bots.create(owner(app), { name: "wRiTeR", role: "Keep me" });
    const file = join(pi, "nadi-starter-coach.md");
    const foreign = "---\nname: Reviewer\ntools: [write]\n---\nCustom reviewer.\n";

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "nadi-starter-reviewer.md"), foreign);
    mkdirSync(pi, { recursive: true });
    writeFileSync(file, "---\nname: Existing file\n---\nKeep this file.\n");
    const post = () => packs({ packs: ["developer", "marketing", "home", "home"], folder: work });
    const results = await Promise.all([post(), post()]);

    assert.deepEqual(
        results.map((result) => result.status),
        [200, 200],
    );
    const receipts = await Promise.all(results.map((result) => result.json()));
    const installedNames = ["Scout", "Researcher", "Builder", "Watcher"];

    assert.deepEqual(
        receipts.flatMap((receipt) => receipt.installed),
        installedNames,
    );
    const first = receipts.find((receipt) => receipt.installed.length > 0);

    assert.deepEqual(first.skipped, [
        { name: "Reviewer", reason: "name" },
        { name: "Writer", reason: "name" },
        { name: "Coach", reason: "file" },
        { name: "Dev Coordinator", reason: "dependency", workers: ["Reviewer"] },
        { name: "Marketing Lead", reason: "dependency", workers: ["Writer"] },
    ]);
    assert.equal(readFileSync(file, "utf8"), "---\nname: Existing file\n---\nKeep this file.\n");
    assert.equal(app.sessionMeta(existing.id)?.bot?.role, "Keep me");
    assert.equal(readFileSync(join(folder, "nadi-starter-reviewer.md"), "utf8"), foreign);
    assert.equal(
        app.bots.list().some(({ bot }) => bot.name === "Dev Coordinator"),
        false,
    );
    const installed = join(folder, "nadi-starter-builder.md");
    const changed = readFileSync(installed, "utf8") + "\nOwner customization.\n";

    writeFileSync(installed, changed);
    const duplicate = await post();

    assert.equal(duplicate.status, 200);
    assert.deepEqual((await duplicate.json()).installed, []);
    assert.equal(readFileSync(installed, "utf8"), changed);

    const { packs: updated } = await (await packs()).json();
    const byId = (id: string) => updated.find((pack: { id: string }) => pack.id === id);

    assert.deepEqual(byId("home").bots[0], {
        name: "Coach",
        requiresBrowser: false,
        nameExists: false,
        fileExists: true,
    });
    assert.deepEqual(byId("marketing").bots[2], {
        name: "Writer",
        requiresBrowser: false,
        nameExists: true,
        fileExists: false,
    });
});

test("explicit pack placement refuses unavailable Docker and preserves occupied Host paths", async (t) => {
    const { app, packs } = await open(t);
    const nadi = join(app.home, "Nadi");
    const install = (placement: string) => packs({ packs: ["developer"], placement });

    t.after(() => rmSync(nadi, { recursive: true, force: true }));

    assert.equal((await install("docker")).status, 409);
    assert.equal(existsSync(nadi), false);
    writeFileSync(nadi, "keep this");
    assert.equal((await install("host")).status, 409);
    assert.equal(readFileSync(nadi, "utf8"), "keep this");
    rmSync(nadi);

    symlinkSync(work, nadi, "junction");
    assert.equal((await install("host")).status, 409);
    assert.equal(existsSync(join(work, "bots")), false);
    rmSync(nadi);

    const taken = join(nadi, "bots", "builder");

    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, "mine.txt"), "keep my workspace");
    assert.equal((await install("host")).status, 409);
    assert.deepEqual(readdirSync(taken), ["mine.txt"]);
    assert.equal(readFileSync(join(taken, "mine.txt"), "utf8"), "keep my workspace");
    assert.deepEqual(app.bots.list(), []);

    t.mock.method(app.computer, "linuxEngineReachable", async () => true);
    assert.equal((await install("docker")).status, 200);
    const reviewer = app.bots.list().find(({ bot }) => bot.name === "Reviewer")!;

    assert.equal(reviewer.bot.kind, "computer");
    const allows = await app.toolPolicies.allows(reviewer.conversationId, context);

    assert.equal(allows("read"), true);

    for (const tool of ["bash", "write", "edit"]) {
        assert.equal(allows(tool), false, tool);
    }

    const unchanged = await install("host");

    assert.equal(unchanged.status, 200);
    assert.deepEqual((await unchanged.json()).installed, []);
    assert.equal(app.sessionMeta(reviewer.conversationId)?.bot?.kind, "computer");
    assert.equal(existsSync(join(nadi, "bots", "reviewer")), false);
});

test("Host packs get separate folders; leads can delegate and Reviewer remains read-only", async (t) => {
    const { app, packs } = await open(t);
    const model = { provider: "faux", modelId: "faux-1" };
    const nadi = join(hostRealpath(app.home), "Nadi");

    t.after(() => rmSync(nadi, { recursive: true, force: true }));

    await app.setDefaultModel(owner(app), model);
    assert.equal(
        (await packs({ packs: ["skills", "developer", "marketing", "home"], placement: "host" }))
            .status,
        200,
    );
    assert.deepEqual(readdirSync(nadi).sort(), ["bots", "shared"]);
    const byName = (name: string) => app.bots.list().find(({ bot }) => bot.name === name)!;
    const reviewer = byName("Reviewer").conversationId;

    assert.equal(app.cwdOf(reviewer), join(nadi, "bots", "reviewer"));
    assert.equal(app.cwdOf(byName("Builder").conversationId), join(nadi, "bots", "builder"));
    assert.match(
        (await app.agentState(reviewer))?.instructions ?? "",
        /share bot files through ~\/Nadi\/shared/,
    );
    const can = await app.toolPolicies.allows(reviewer, context);

    for (const tool of [
        "read",
        "find",
        "grep",
        "ls",
        "browser",
        "ask",
        "artifact",
        "report_feedback",
        "tool_search",
    ]) {
        assert.equal(can(tool), true, tool);
    }

    for (const tool of [
        "session_start",
        "write",
        "edit",
        "bash",
        "bot_delegate",
        "memory",
        "samsk_add",
        "samsk_update",
        "schedule",
    ]) {
        assert.equal(can(tool), false, tool);
    }

    const builder = await app.toolPolicies.allows(byName("Builder").conversationId, context);

    for (const tool of ["browser", "find", "grep", "ls", "ask", "artifact", "memory", "schedule"]) {
        assert.equal(builder(tool), true, `Builder: ${tool}`);
    }

    const researcher = await app.toolPolicies.allows(byName("Researcher").conversationId, context);

    for (const tool of ["browser", "read", "find", "grep", "ls", "ask", "artifact", "memory"]) {
        assert.equal(researcher(tool), true, `Researcher: ${tool}`);
    }

    const coordinator = byName("Dev Coordinator").conversationId;
    const coordinatorCan = await app.toolPolicies.allows(coordinator, context);

    for (const tool of [
        "browser",
        "bot_delegate",
        "subagent",
        "team",
        "ask",
        "artifact",
        "memory",
        "schedule",
    ]) {
        assert.equal(coordinatorCan(tool), true, `Dev Coordinator: ${tool}`);
    }

    assert.equal(app.cwdOf(byName("Scout").conversationId), join(nadi, "bots", "scout"));
    await assertScoutReadOnly(app, byName("Scout").conversationId);

    for (const name of [
        "Skill Finder",
        "Scout",
        "Builder",
        "Reviewer",
        "Researcher",
        "Writer",
        "Coach",
        "Watcher",
    ]) {
        const allowed = await app.toolPolicies.allows(byName(name).conversationId, context);

        assert.equal(allowed("bot_intercom"), false, name);
    }

    const finder = await app.toolPolicies.allows(byName("Skill Finder").conversationId, context);

    assert.equal(finder("browser"), true);
    assert.equal(finder("bash"), true);
    assert.equal(finder("ask"), true);
    assert.equal(finder("sessions"), false);

    const curatorId = byName("Skill Curator").conversationId;
    const curator = await app.toolPolicies.allows(curatorId, context);

    assert.equal(curator("sessions"), true);
    assert.equal(curator("session_read"), true);
    assert.equal(curator("ask"), true);
    assert.equal(curator("bot_settings"), false);

    const watcher = await app.toolPolicies.allows(byName("Watcher").conversationId, context);

    assert.equal(watcher("browser"), true);

    for (const { bot, conversationId } of app.bots.list()) {
        const allowed = await app.toolPolicies.allows(conversationId, context);

        assert.match(
            (await app.agentState(conversationId))?.instructions ?? "",
            /Keep your own scratch files.*~\/Nadi\/shared.*other folders the owner asks for/,
            bot.name,
        );

        assert.equal(allowed("schedule"), !new Set(["Reviewer", "Scout"]).has(bot.name), bot.name);

        for (const tool of ["routine", "gate", "webhook"]) {
            assert.equal(allowed(tool), false, `${bot.name}: ${tool}`);
        }
    }

    await delegate(app, coordinator, "Scout");
    await delegate(app, coordinator, "Researcher");
    await delegate(app, coordinator, "Builder");
    await delegate(app, coordinator, "Reviewer");
    await say(app, reviewer, 'CALL session_start {"message":"Do the review elsewhere"}');
    assert.match(
        (await modelTexts(app, reviewer)).join("\n"),
        /Tool session_start is not available/,
    );
    const lead = byName("Marketing Lead").conversationId;

    await delegate(app, lead, "Researcher");
    await delegate(app, curatorId, "Skill Finder");
    await assertSinglePackFolder(app, byName("Researcher").bot.id);
});

async function delegate(
    app: Awaited<ReturnType<typeof openApp>>,
    id: Parameters<typeof say>[1],
    profile: string,
) {
    const before = (await modelTexts(app, id)).length;

    await say(
        app,
        id,
        `CALL bot_delegate ${JSON.stringify({ profile, chat: "new", brief: "Check the sample", reason: "Test a tracked hand-off" })}`,
    );
    assert.match((await modelTexts(app, id)).slice(before).join("\n"), /Admitted/, profile);
    await app.harness.waitForIdle(context);
}

async function expectDelegateDenied(
    app: Awaited<ReturnType<typeof openApp>>,
    id: Parameters<typeof say>[1],
    profile: string,
    reason: RegExp,
) {
    const before = (await modelTexts(app, id)).length;

    await say(
        app,
        id,
        `CALL bot_delegate ${JSON.stringify({ profile, chat: "new", brief: "Check the sample", reason: "Test denied hand-off" })}`,
    );
    const current = (await modelTexts(app, id)).slice(before).join("\n");

    assert.doesNotMatch(current, /Admitted/, profile);
    assert.match(current, reason, profile);
    await app.harness.waitForIdle(context);
}

function signedStarter(lines: string[]): string {
    const bare = `${lines.join("\n")}\n`;
    const hash = createHash("sha256").update(bare).digest("hex").slice(0, 16);

    return `${lines.slice(0, 2).join("\n")}\nnadiStarterHash: "${hash}"\n${lines.slice(2).join("\n")}\n`;
}

async function assertSinglePackFolder(app: Awaited<ReturnType<typeof openApp>>, botId: string) {
    const layout = (await app.sidebarLayout.hello(owner(app))).sidebarLayout?.layout;
    const key = `bot:${botId}`;
    const matches = (layout?.folders ?? []).filter((folder) => folder.items.includes(key));

    assert.equal(matches.length, 1);
}

async function assertScoutReadOnly(
    app: Awaited<ReturnType<typeof openApp>>,
    scout: Parameters<typeof say>[1],
) {
    const can = await app.toolPolicies.allows(scout, context);

    for (const tool of [
        "read",
        "find",
        "grep",
        "ls",
        "ask",
        "artifact",
        "report_feedback",
        "tool_search",
    ]) {
        assert.equal(can(tool), true, `Scout allows ${tool}`);
    }

    for (const tool of [
        "write",
        "edit",
        "bash",
        "browser",
        "subagent",
        "bot_delegate",
        "bot_intercom",
        "session_start",
        "schedule",
        "memory",
        "samsk_add",
        "samsk_update",
        "request_capability",
        "routine",
        "gate",
        "webhook",
    ]) {
        assert.equal(can(tool), false, `Scout denies ${tool}`);
    }
}

test("Om offers scoped prior-work recall in the active prompt", async (t) => {
    const { app, request } = await open(t, true);
    const main = app.sessionTools.mainBotSession()!;

    await app.setExtensionEnabled(owner(app), "nadi-external-history.ts", true);
    await app.commands.configure(main, owner(app), {
        model: { provider: "faux", modelId: "faux-1" },
    });

    assert.equal((await request("bot-packs", { packs: [], setupOm: true })).status, 200);
    await say(app, main, "Retomemos la importación, ¿en qué quedamos?");
    const { messages } = await (await app.conversation(main)).context(context);
    const prompt = getCurrentSystemMessage(messages);

    assert.ok(prompt);
    const guide = prompt.sections?.external_history ?? "";

    assert.match(guide, /prior work/);
    assert.match(guide, /chat_search.*sessions.*session_read.*external_history_search/s);
    assert.match(guide, /even with a local answer/);
    assert.match(guide, /self-contained/);
    assert.match(JSON.stringify(prompt.sections), /Delegate by default, act directly when simpler/);
});

test("concurrent setup installs one Assistant outside the Home folder", async (t) => {
    const { app, packs } = await open(t, true);
    const setup = () => packs({ packs: ["home"], setupOm: true });
    const results = await Promise.all([setup(), setup()]);

    assert.deepEqual(
        results.map((result) => result.status),
        [200, 200],
    );
    assert.deepEqual(
        app.bots
            .list()
            .map(({ bot }) => bot.name)
            .sort(),
        ["Assistant", "Coach", "Om", "Watcher"],
    );

    const layout = (await app.sidebarLayout.hello(owner(app))).sidebarLayout?.layout;
    const homeFolder = layout?.folders.find((folder) => folder.name === "Home");
    const omId = app.bots.list().find(({ bot }) => bot.main)?.bot.id;

    assert.ok(homeFolder, "installing Home pack creates a Home sidebar folder");
    assert.equal(homeFolder.items.length, 2);
    assert.equal(homeFolder.items.includes(`bot:${omId}`), false, "Om stays at root");
    assert.ok(layout?.topOrder.includes(`folder:${homeFolder.id}`));
});

test("a transient sync failure stays a 409 until the same starter file activates", async (t) => {
    const { app, packs } = await open(t);
    const create = app.bots.create.bind(app.bots);
    let refusals = 2;

    t.mock.method(app.bots, "create", (...args: Parameters<typeof create>) => {
        if (args[1].name === "Reviewer" && refusals-- > 0) {
            return Promise.reject(new Error("Temporary Reviewer activation failure"));
        }

        return create(...args);
    });
    const post = () => packs({ packs: ["developer"] });
    const first = await post();

    assert.equal(first.status, 409);
    const folder = app.bots.agentFolders()[0]!;
    const path = join(folder, "nadi-starter-reviewer.md");
    const original = readFileSync(path, "utf8");
    const written = statSync(path, { bigint: true });

    assert.equal((await post()).status, 409);
    assert.deepEqual(
        app.bots
            .list()
            .map(({ bot }) => bot.name)
            .sort(),
        ["Builder", "Researcher", "Scout"],
    );
    const resumed = await post();

    assert.equal(resumed.status, 200);
    assert.deepEqual(await resumed.json(), {
        installed: ["Reviewer", "Dev Coordinator"],
        skipped: [
            { name: "Scout", reason: "name" },
            { name: "Researcher", reason: "name" },
            { name: "Builder", reason: "name" },
        ],
    });
    assert.equal(readFileSync(path, "utf8"), original);
    assert.equal(statSync(path, { bigint: true }).mtimeNs, written.mtimeNs);
});

test("Host setup adds Assistant beside other bots and preserves its file on retry", async (t) => {
    const { app, packs } = await open(t, true);
    const nadi = join(hostRealpath(app.home), "Nadi");
    const setup = () => packs({ packs: [], placement: "host", setupOm: true });

    t.after(() => rmSync(nadi, { recursive: true, force: true }));
    await app.bots.create(owner(app), { name: "Other", kind: "host", folder: work });
    assert.equal((await setup()).status, 200);
    const assistant = app.bots.list().find(({ bot }) => bot.name === "Assistant")!;

    assert.equal(assistant.bot.kind, "host");
    assert.equal(app.cwdOf(assistant.conversationId), join(nadi, "bots", "assistant"));
    const path = assistant.bot.file!;
    const edited = readFileSync(path, "utf8") + "\nOwner notes.\n";

    writeFileSync(path, edited);
    assert.deepEqual(await (await setup()).json(), {
        installed: [],
        skipped: [{ name: "Assistant", reason: "name" }],
    });
    assert.equal(readFileSync(path, "utf8"), edited);
});

test("Watcher can use schedule only in its own chat", async (t) => {
    const { app, packs } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-native" });
    assert.equal((await packs({ packs: ["home"], folder: work })).status, 200);
    const ids = new Map(
        app.bots.list().map(({ bot, conversationId }) => [bot.name, conversationId]),
    );
    const watcher = ids.get("Watcher")!;

    assert.equal((await app.toolPolicies.allows(watcher, context))("schedule"), true);

    await say(app, watcher, 'CALL tool_search {"query":"schedule"}');
    const message = "Check the price again";

    await say(
        app,
        watcher,
        `CALL schedule ${JSON.stringify({ action: "add", when: "every day 9:00", message })}`,
    );
    assert.deepEqual(
        (await app.schedules.list(watcher)).map(({ text }) => text),
        [message],
    );
    assert.equal(ids.has("Assistant"), false);
    assert.deepEqual(await app.schedules.list(ids.get("Coach")!), []);
});

function assertStarterContract(
    file: string,
    frontmatter: Record<string, unknown>,
    tools: readonly string[],
) {
    assert.ok(typeof frontmatter.name === "string" && frontmatter.name.length > 0, file);
    assert.ok(tools.includes("tool_search"), `${file} includes tool_search`);

    if (!new Set(["reviewer.md", "scout.md"]).has(file)) {
        assert.ok(tools.includes("request_capability"), `${file} includes request_capability`);
    }

    if (file === "scout.md") {
        assert.deepEqual(frontmatter.mcp, []);
        const forbidden = [
            "write",
            "edit",
            "bash",
            "browser",
            "subagent",
            "schedule",
            "memory",
            "samsk_add",
            "samsk_update",
        ];

        for (const tool of forbidden) {
            assert.equal(tools.includes(tool), false, `scout.md forbids ${tool}`);
        }
    }

    if (file === "dev-coordinator.md") {
        assert.ok(tools.includes("subagent"), "dev-coordinator.md includes subagent");
        assert.ok(tools.includes("team"), "dev-coordinator.md includes team beside subagent");
        assert.deepEqual(frontmatter.delegates, ["scout", "researcher", "builder", "reviewer"]);
    }

    if (file === "om.md") {
        for (const expected of [
            "codemode",
            "request_capability",
            "external_history_search",
            "external_history_read",
        ]) {
            assert.ok(tools.includes(expected), `${file} includes ${expected}`);
        }
    }
}

test("all starter packs parse cleanly and declare coherent, non-stale tools and guidance", () => {
    const dir = join(import.meta.dirname, "..", "..", "..", "src/server/nadi/bots/starter-packs");
    const files = readdirSync(dir)
        .filter((name) => name.endsWith(".md"))
        .sort();

    assert.ok(
        files.includes("om.md") && files.includes("assistant.md") && files.includes("scout.md"),
    );

    for (const file of files) {
        const raw = readFileSync(join(dir, file), "utf8");
        const { frontmatter, body } = agentFrontmatter(raw);
        const tools = Array.isArray(frontmatter.tools) ? (frontmatter.tools as string[]) : [];

        assertStarterContract(file, frontmatter, tools);
        assert.doesNotMatch(body, /Host development|Host pilot|blocked for release/i, file);

        if (file === "dev-coordinator.md") {
            assert.match(body, /searching finds no analogue.*proceed/i);
            assert.match(body, /web access.*pause the dependent design/i);
            assert.match(body, /explicitly asks.*antigravity.*independent review separate/i);
            assert.equal(
                tools.includes("antigravity"),
                true,
                "dev-coordinator.md includes antigravity by default",
            );
        }
    }
});

test("Developer alone runs subagent, delegates to Scout/Researcher/Builder/Reviewer, and blocks excess permissions", async (t) => {
    const { app, packs } = await open(t);
    const nadi = join(hostRealpath(app.home), "Nadi");

    t.after(() => rmSync(nadi, { recursive: true, force: true }));
    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    const reply = await packs({ packs: ["developer"], placement: "host" });

    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), {
        installed: ["Scout", "Researcher", "Builder", "Reviewer", "Dev Coordinator"],
        skipped: [],
    });
    const byName = (name: string) => app.bots.list().find(({ bot }) => bot.name === name)!;
    const coordinator = byName("Dev Coordinator").conversationId;
    const scout = byName("Scout").conversationId;
    const coordCan = await app.toolPolicies.allows(coordinator, context);

    assert.equal(coordCan("subagent"), true);

    for (const denied of ["write", "edit", "bot_settings", "routine", "gate", "webhook"]) {
        assert.equal(coordCan(denied), false, `Dev Coordinator denies ${denied}`);
    }

    await assertScoutReadOnly(app, scout);
    await say(
        app,
        coordinator,
        'CALL subagent {"action":"spawn","name":"local-scout","message":"Map callers"}',
    );
    await app.harness.waitForIdle(context);
    assert.match((await modelTexts(app, coordinator)).join("\n"), /Started local-scout/);
    const child = app
        .subagentChildrenOf(owner(app), coordinator)
        .find((row) => row.name === "local-scout");

    assert.ok(child, "Dev Coordinator spawned a real subagent");
    const childCan = await app.toolPolicies.allows(child.conversationId, context);

    assert.equal(childCan("read"), true);
    assert.equal(childCan("write"), false);
    assert.equal(childCan("edit"), false);

    for (const worker of ["Scout", "Researcher", "Builder", "Reviewer"]) {
        await delegate(app, coordinator, worker);
    }

    await say(app, scout, 'CALL write {"path":"nope.txt","content":"x"}');
    assert.match((await modelTexts(app, scout)).join("\n"), /Tool write is not available/);
    await say(app, coordinator, 'CALL write {"path":"nope.txt","content":"x"}');
    assert.match((await modelTexts(app, coordinator)).join("\n"), /Tool write is not available/);
    const builderCan = await app.toolPolicies.allows(byName("Builder").conversationId, context);
    const reviewerCan = await app.toolPolicies.allows(byName("Reviewer").conversationId, context);

    assert.equal(builderCan("write") && builderCan("bash") && !builderCan("subagent"), true);
    assert.equal(reviewerCan("read") && !reviewerCan("write") && !reviewerCan("subagent"), true);
});

test("Developer works in no-browser mode and fails cleanly when a worker is retired", async (t) => {
    const { app, packs } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    await app.setExtensionEnabled(owner(app), "browser.ts", false);
    const reply = await packs({ packs: ["developer"], folder: work });

    assert.equal(reply.status, 200);
    const byName = (name: string) => app.bots.list().find(({ bot }) => bot.name === name)!;
    const coordinator = byName("Dev Coordinator").conversationId;
    const researcher = byName("Researcher").conversationId;
    const scout = byName("Scout").conversationId;
    const researcherCan = await app.toolPolicies.allows(researcher, context);

    assert.equal(researcherCan("read"), true);
    await delegate(app, coordinator, "Researcher");
    await say(app, researcher, 'CALL browser {"action":"navigate","url":"https://example.com"}');
    assert.match((await modelTexts(app, researcher)).join("\n"), /Tool browser is not available/);

    await app.bots.setRetired(owner(app), scout, true);
    await expectDelegateDenied(app, coordinator, "Scout", /No unique active profile|retired/i);
    await delegate(app, coordinator, "Builder");
});

test("Marketing alone, sequential installs, reversed combined order, and retries share one Researcher", async (t) => {
    await t.test("Marketing alone, then Developer, then repeated selection", async (st) => {
        const first = await open(st);

        await first.app.setDefaultModel(owner(first.app), { provider: "faux", modelId: "faux-1" });
        const mktOnly = await first.packs({ packs: ["marketing"], folder: work });

        assert.equal(mktOnly.status, 200);
        assert.deepEqual(await mktOnly.json(), {
            installed: ["Researcher", "Writer", "Marketing Lead"],
            skipped: [],
        });
        const devSecond = await first.packs({ packs: ["developer"], folder: work });

        assert.equal(devSecond.status, 200);
        assert.deepEqual(await devSecond.json(), {
            installed: ["Scout", "Builder", "Reviewer", "Dev Coordinator"],
            skipped: [{ name: "Researcher", reason: "name" }],
        });
        const researchers = first.app.bots.list().filter(({ bot }) => bot.name === "Researcher");

        assert.equal(researchers.length, 1);
        const devCoord = first.app.bots.list().find(({ bot }) => bot.name === "Dev Coordinator")!;
        const mktLead = first.app.bots.list().find(({ bot }) => bot.name === "Marketing Lead")!;

        await delegate(first.app, devCoord.conversationId, "Researcher");
        await delegate(first.app, mktLead.conversationId, "Researcher");
        await expectDelegateDenied(
            first.app,
            devCoord.conversationId,
            "Writer",
            /not in your delegates list/,
        );

        const researcherFile = researchers[0]!.bot.file!;
        const edited = `${readFileSync(researcherFile, "utf8")}\nCustom note.\n`;

        writeFileSync(researcherFile, edited);
        const repeat = await first.packs({ packs: ["developer", "marketing"], folder: work });

        assert.deepEqual((await repeat.json()).installed, []);
        assert.equal(readFileSync(researcherFile, "utf8"), edited);
    });

    await t.test("Developer first, then Marketing second", async (st) => {
        const second = await open(st);

        await second.app.setDefaultModel(owner(second.app), {
            provider: "faux",
            modelId: "faux-1",
        });
        assert.equal((await second.packs({ packs: ["developer"], folder: work })).status, 200);
        const mktSecond = await second.packs({ packs: ["marketing"], folder: work });

        assert.deepEqual(await mktSecond.json(), {
            installed: ["Writer", "Marketing Lead"],
            skipped: [{ name: "Researcher", reason: "name" }],
        });
    });

    await t.test("Combined reversed order installs Researcher once", async (st) => {
        const third = await open(st);
        const rev = await third.packs({ packs: ["marketing", "developer"], folder: work });

        assert.equal(rev.status, 200);
        assert.deepEqual(await rev.json(), {
            installed: [
                "Researcher",
                "Writer",
                "Scout",
                "Builder",
                "Reviewer",
                "Marketing Lead",
                "Dev Coordinator",
            ],
            skipped: [],
        });
    });
});

function legacyDevCoordinator(folder: string): string {
    return signedStarter([
        "---",
        "name: Dev Coordinator",
        "nadiStarter: dev-coordinator",
        `nadiFolder: ${JSON.stringify(folder)}`,
        "tools: [read, bash, find, grep, ls, browser, ask, artifact, request_capability, report_feedback, tool_search, schedule, memory]",
        "delegates: [builder, reviewer]",
        "nadi:",
        "  system: { mail: true, chatSearch: true, botSettings: false, sessionTools: false, desktop: false }",
        "---",
        "",
        "Old coordinator body.",
    ]);
}

test("Clean Dev Coordinator upgrade adds verified starter Scout, skips personal Researcher, and blocks offline unverified adds", async (t) => {
    const { app, packs, request } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    const personal = await app.bots.create(owner(app), {
        name: "Researcher",
        role: "Private personal researcher",
    });
    const combined = await packs({ packs: ["developer", "marketing"], folder: work });

    assert.equal(combined.status, 200);
    const receipt = await combined.json();

    assert.deepEqual(receipt.installed, ["Scout", "Builder", "Reviewer", "Writer"]);
    assert.deepEqual(receipt.skipped, [
        { name: "Researcher", reason: "name" },
        { name: "Dev Coordinator", reason: "dependency", workers: ["Researcher"] },
        { name: "Marketing Lead", reason: "dependency", workers: ["Researcher"] },
    ]);
    assert.equal(app.sessionMeta(personal.id)?.bot?.role, "Private personal researcher");

    const folder = app.bots.agentFolders()[0]!;
    const coordPath = join(folder, "nadi-starter-dev-coordinator.md");

    writeFileSync(coordPath, legacyDevCoordinator(work));
    await app.bots.resyncAgentFiles();

    // Offline CLI (no app.bots.list) cannot prove worker identity, so it adds no new delegates.
    const offline = listStarterUpdates({
        home: app.home,
        bots: { agentFolders: () => app.bots.agentFolders(), resyncAgentFiles: async () => {} },
    }).bots.find((entry) => entry.file === "nadi-starter-dev-coordinator.md");

    assert.ok(offline && offline.status === "clean");
    assert.doesNotMatch(offline.diff, /^\+\s*-\s*(scout|researcher)$/im);

    const pending = (await (await request("bot-packs/updates")).json()).bots;
    const item = pending.find(
        (entry: { file: string }) => entry.file === "nadi-starter-dev-coordinator.md",
    );

    assert.ok(item && item.status === "clean");
    assert.deepEqual(await (await request("bot-packs/updates", { ids: [item.id] })).json(), {
        updated: [item.id],
        backups: [],
    });
    const updated = agentFrontmatter(readFileSync(coordPath, "utf8")).frontmatter;

    assert.ok((updated.tools as string[]).includes("subagent"));
    assert.deepEqual(updated.delegates, ["scout", "builder", "reviewer"]);
    assert.deepEqual((await (await request("bot-packs/updates")).json()).bots, []);

    const coordinator = app.bots.list().find(({ bot }) => bot.name === "Dev Coordinator")!;

    await app.bots.reload(owner(app), coordinator.conversationId);
    const can = await app.toolPolicies.allows(coordinator.conversationId, context);

    assert.equal(can("subagent"), true);
    await delegate(app, coordinator.conversationId, "Scout");
    await expectDelegateDenied(
        app,
        coordinator.conversationId,
        "Researcher",
        /not in your delegates list/,
    );
});

test("Clean Dev Coordinator upgrade admits active verified starters and skips retired workers", async (t) => {
    const { app, packs, request } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    assert.equal((await packs({ packs: ["developer"], folder: work })).status, 200);
    const byName = (name: string) => app.bots.list().find(({ bot }) => bot.name === name)!;
    const coordPath = join(app.bots.agentFolders()[0]!, "nadi-starter-dev-coordinator.md");

    // Positive case: both Scout and Researcher are real active starters.
    writeFileSync(coordPath, legacyDevCoordinator(work));
    await app.bots.resyncAgentFiles();
    const [cleanBoth] = (await (await request("bot-packs/updates")).json()).bots;

    assert.equal(cleanBoth.status, "clean");
    assert.equal((await request("bot-packs/updates", { ids: [cleanBoth.id] })).status, 200);
    assert.deepEqual(agentFrontmatter(readFileSync(coordPath, "utf8")).frontmatter.delegates, [
        "scout",
        "researcher",
        "builder",
        "reviewer",
    ]);
    await delegate(app, byName("Dev Coordinator").conversationId, "Scout");
    await delegate(app, byName("Dev Coordinator").conversationId, "Researcher");

    // Negative case: retired Scout and Researcher are not added on clean upgrade.
    await app.bots.setRetired(owner(app), byName("Scout").conversationId, true);
    await app.bots.setRetired(owner(app), byName("Researcher").conversationId, true);
    writeFileSync(coordPath, legacyDevCoordinator(work));
    await app.bots.resyncAgentFiles();
    const [cleanNone] = (await (await request("bot-packs/updates")).json()).bots;

    assert.equal(cleanNone.status, "clean");
    assert.equal((await request("bot-packs/updates", { ids: [cleanNone.id] })).status, 200);
    assert.deepEqual(agentFrontmatter(readFileSync(coordPath, "utf8")).frontmatter.delegates, [
        "builder",
        "reviewer",
    ]);
    assert.deepEqual((await (await request("bot-packs/updates")).json()).bots, []);
});

test("Customized Dev Coordinator upgrade preserves reduced tools, system opt-outs, and explicit delegates", async (t) => {
    const { app, packs, request } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    await app.bots.create(owner(app), { name: "Researcher", role: "Personal researcher" });
    await app.bots.create(owner(app), { name: "Custom Helper", role: "Owner helper" });
    assert.equal((await packs({ packs: ["developer"], folder: work })).status, 200);

    const coordPath = join(app.bots.agentFolders()[0]!, "nadi-starter-dev-coordinator.md");
    const custom = (mail: boolean, body: string) =>
        [
            "---",
            "name: My Dev Coord",
            "nadiStarter: dev-coordinator",
            `nadiFolder: ${JSON.stringify(work)}`,
            "tools: [read, bash]",
            "delegates: [builder, custom helper]",
            "nadi:",
            "  model: faux/faux-1",
            "  preloadSkills: [custom-skill]",
            `  system: { mail: ${mail}, chatSearch: false }`,
            "---",
            "",
            body,
            "",
        ].join("\n");

    writeFileSync(coordPath, custom(false, "Old customized body."));
    await app.bots.resyncAgentFiles();
    const [item] = (await (await request("bot-packs/updates")).json()).bots;

    assert.equal(item.status, "modified");
    assert.deepEqual(await (await request("bot-packs/updates", { ids: [item.id] })).json(), {
        updated: [item.id],
        backups: [`${coordPath}.bak`],
    });
    const parsed = agentFrontmatter(readFileSync(coordPath, "utf8"));
    const nadi = parsed.frontmatter.nadi as Record<string, unknown>;
    const system = nadi.system as Record<string, unknown>;

    assert.equal(parsed.frontmatter.name, "My Dev Coord");
    assert.equal(parsed.frontmatter.nadiFolder, work);
    assert.equal(nadi.model, "faux/faux-1");
    assert.deepEqual(nadi.preloadSkills, ["custom-skill"]);
    assert.deepEqual(parsed.frontmatter.tools, ["read", "bash"]);
    assert.deepEqual(parsed.frontmatter.delegates, ["builder", "custom helper"]);
    assert.equal(system.mail, false);
    assert.equal(system.chatSearch, false);
    assert.match(parsed.body, /pause the dependent design/);
    assert.deepEqual((await (await request("bot-packs/updates")).json()).bots, []);

    const coord = app.bots.list().find(({ bot }) => bot.name === "My Dev Coord")!;

    await app.bots.reload(owner(app), coord.conversationId);
    const can = await app.toolPolicies.allows(coord.conversationId, context);

    assert.equal(can("read") && can("bash"), true);

    for (const denied of [
        "subagent",
        "browser",
        "schedule",
        "memory",
        "bot_intercom",
        "bot_delegate",
    ]) {
        assert.equal(can(denied), false, `customized Dev Coordinator denies ${denied}`);
    }

    writeFileSync(coordPath, custom(true, "Old body again."));
    await app.bots.resyncAgentFiles();
    const [second] = (await (await request("bot-packs/updates")).json()).bots;

    assert.equal(second.status, "modified");
    assert.equal((await request("bot-packs/updates", { ids: [second.id] })).status, 200);
    await app.bots.reload(owner(app), coord.conversationId);
    await delegate(app, coord.conversationId, "Builder");
    await delegate(app, coord.conversationId, "Custom Helper");
    await expectDelegateDenied(app, coord.conversationId, "Reviewer", /not in your delegates list/);
    await expectDelegateDenied(
        app,
        coord.conversationId,
        "Researcher",
        /not in your delegates list/,
    );
});

test("Clean Dev Coordinator upgrade skips a personal homonymous Scout file and absent Researcher", async (t) => {
    const { app, request } = await open(t);

    await app.setDefaultModel(owner(app), { provider: "faux", modelId: "faux-1" });
    const folder = app.bots.agentFolders()[0]!;

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        join(folder, "scout.md"),
        "---\nname: Scout\ntools: [read]\n---\nOwner personal scout.\n",
    );
    const coordPath = join(folder, "nadi-starter-dev-coordinator.md");

    writeFileSync(coordPath, legacyDevCoordinator(work));
    await app.bots.resyncAgentFiles();
    const [item] = (await (await request("bot-packs/updates")).json()).bots;

    assert.equal(item.status, "clean");
    assert.equal((await request("bot-packs/updates", { ids: [item.id] })).status, 200);
    assert.deepEqual(agentFrontmatter(readFileSync(coordPath, "utf8")).frontmatter.delegates, [
        "builder",
        "reviewer",
    ]);
    const coord = app.bots.list().find(({ bot }) => bot.name === "Dev Coordinator")!;

    await expectDelegateDenied(app, coord.conversationId, "Scout", /not in your delegates list/);
});
