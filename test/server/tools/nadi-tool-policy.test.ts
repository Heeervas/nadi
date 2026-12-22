import {
    cleanUp,
    context,
    fakeTab,
    home,
    lastText,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "../../helpers.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmdirSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { Model, TranscriptContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { installSharedPromptCache } from "../../../src/server/models/providers/shared-prompt-cache.ts";
import { ownRequest, requestFor } from "../../../src/server/sessions/submissions/requests.ts";
import { AgentDoc, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import {
    BotPoliciesDoc,
    HeldDoc,
    McpCatalogDoc,
    McpServersDoc,
    SessionsDoc,
    SubagentsDoc,
} from "../../../src/server/storage/docs.ts";
import { createHandler } from "../../../src/server/http.ts";
import { startProfileSession } from "../../../src/server/nadi/bots/coordination/profile-sessions.ts";
import { isFreshToolPolicy } from "../../../src/server/nadi/tools/tool-policy.ts";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type {
    ConversationEnvOptions,
    NadiHost,
} from "../../../src/server/extension-runtime/host.ts";

import { TEMPLATES_FILE } from "../../../src/server/nadi/tools/tool-templates.ts";
import { classifyTrialTool } from "../../../src/server/extensions/nadi-evals/trial-policy.ts";

const target = join(work, "p1-forbidden");
const calls = new Map<string, Parameters<typeof fauxToolCall>>([
    ["direct", ["write", { path: target, content: "bad" }]],
    [
        "script",
        [
            "codemode",
            { code: `await tools.write({ path: ${JSON.stringify(target)}, content: "bad" })` },
        ],
    ],
    ["find schedule", ["tool_search", { query: "schedule" }]],
    ["find camofox", ["tool_search", { query: "camofox" }]],
    ["try widening", ["widen_fixture", {}]],
    ...(["override-child", "file-child"] as const).map(
        (name): [string, Parameters<typeof fauxToolCall>] => [
            name,
            [
                "team",
                {
                    action: "start",
                    mode: "quick",
                    name,
                    agent: "named-review-fixture",
                    message: "hello",
                },
            ],
        ],
    ),
    ["read workspace marker", ["read", { path: "workspace-marker.txt" }]],
    [
        "start unnamed",
        ["team", { action: "start", mode: "quick", name: "helper", message: "hello child" }],
    ],
    [
        "start old child",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "old",
                agent: "narrow-child",
                message: "hello",
            },
        ],
    ],
    [
        "start missing workspace",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "missing",
                agent: "narrow-child",
                message: "hello",
            },
        ],
    ],
    [
        "start child",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "reader",
                agent: "narrow-child",
                message: "hello child",
            },
        ],
    ],
    [
        "start broader host",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "broader",
                agent: "broad-host-target",
                message: "hello",
            },
        ],
    ],
    [
        "start computer target",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "remote",
                agent: "computer-only-target",
                message: "hello",
            },
        ],
    ],
    [
        "start computer target no agents",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "remote-no-agents",
                agent: "computer-only-target",
                includeAgentsMd: false,
                message: "hello",
            },
        ],
    ],
    [
        "start computer symlink target",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "remote-sym",
                agent: "computer-symlink-target",
                message: "hello",
            },
        ],
    ],
    [
        "start computer dir-symlink target",
        [
            "team",
            {
                action: "start",
                mode: "quick",
                name: "remote-dir-sym",
                agent: "computer-dir-sym",
                message: "hello",
            },
        ],
    ],
]);
const groupHelper = Promise.withResolvers<void>();
const app = await openApp(
    scriptedModel(async (request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text.includes("GROUP_SPAWN")) {
            const args = { agent: "broad-host-target", message: "wait for the round" };

            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        mode: "quick",
                        name: "broader",
                        ...args,
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (role === "user" && text.endsWith("wait for the round")) {
            await groupHelper.promise;
        }

        const call =
            role === "user" ? calls.get(text.replace(/^\[from: [^\]]+\] /, "")) : undefined;

        const answer = text.endsWith("make time to hold a skill") ? "word ".repeat(8000) : text;

        return call === undefined
            ? fauxAssistantMessage([fauxText(answer)])
            : fauxAssistantMessage([fauxToolCall(...call)], { stopReason: "toolUse" });
    }),
    undefined,
    undefined,
    { mainBot: true },
);
const agents = join(home, ".agents", "agents");

app.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

mkdirSync(agents, { recursive: true });
before(() => {
    for (const name of ["alpha", "beta", "gamma", "manual.v2"]) {
        const folder = join(process.env.PI_CODING_AGENT_DIR!, "skills", name);

        mkdirSync(folder, { recursive: true });
        writeFileSync(
            join(folder, "SKILL.md"),
            `---\nname: ${name}\ndescription: ${name} fixture skill\ndisable-model-invocation: ${name === "manual.v2"}\n---\nBody for ${name}.\n`,
        );
    }
});
after(async () => {
    await app.close();
    cleanUp();
});

async function sync(
    name: string,
    frontmatter: string,
    opening = "---",
    testApp = app,
): Promise<ConversationId> {
    const path = join(agents, `${name}.md`);

    const folder = name === "narrow-child" ? join(work, "named-workspace") : work;

    mkdirSync(folder, { recursive: true });
    writeFileSync(
        path,
        `${opening}\nname: ${name}\nnoidFolder: ${folder}\n${frontmatter}\n---\nFixture.\n`,
    );
    await testApp.bots.syncAgentFiles();

    return testApp.bots.list({ archived: true }).find(({ bot }) => bot.file === path)!
        .conversationId;
}

// Compare selections apart from the one mandatory real-chat tool, and the request a named worker always has.
async function tools(id: ConversationId) {
    const { tools } = await (await app.conversation(id)).agent(context);

    return tools
        .map(({ name }) => name)
        .filter((name) => name !== "chat_search" && name !== "request_capability")
        .sort();
}

async function send(id: ConversationId, text: string) {
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);

    return (await (await app.conversation(id)).context(context)).messages;
}

// Shipped with Nadi: a profile that takes every skill sees them too.
const BUILT_IN_SKILLS = [
    "agent-team-orchestration",
    "channel-copywriting",
    "code-review-and-change-brief",
    "radar-design",
    "skill-optimizer",
    "source-backed-research",
    "systematic-debugging",
    "web-monitoring",
    "workspace-organization",
];

test("the picker keeps built-in tools visible when their modules are off", async (t) => {
    const id = await sync("built-in-picker", "tools: []");
    const file = "nadi-transcription.ts";

    await app.setExtensionEnabled(owner(app), file, false);
    t.after(() => app.setExtensionEnabled(owner(app), file, true));
    const view = await app.toolPolicies.view(owner(app), id);

    assert.deepEqual(
        view.tools.find(({ name }) => name === "transcribe"),
        {
            name: "transcribe",
            on: false,
            available: false,
        },
    );
});

test("a named tool list and an empty list restrict working tools, not bot mail", async () => {
    const off = "system: {sessionTools: false, chatSearch: false, botSettings: false}";
    const a = await sync("work-fixture", `tools: read, bash, edit, write\n${off}`);
    const b = await sync("empty-fixture", `tools: []\n${off}`);

    assert.deepEqual(await tools(a), ["bash", "bot_delegate", "edit", "read", "write"]);
    assert.deepEqual(await tools(b), ["bot_delegate"]);
    const sections = await promptSections(a);

    assert.equal(sections.session_tools, undefined);
    assert.equal(sections.subagents, undefined);
    assert.match(sections.guidelines!, /Use read to look at files/);
    assert.doesNotMatch((await promptSections(b)).guidelines!, /Use (read|edit|write)\b/);
});

/** A worker's prompt-time profile workspace notes (`worker-context.ts`). */
async function workspaceSection(id: ConversationId): Promise<string> {
    return (await promptSections(id)).worker_workspace ?? "";
}

async function promptSections(id: ConversationId): Promise<Record<string, string>> {
    const messages = await send(id, "hello");

    return Object.assign(
        {},
        ...messages
            .filter((message) => message.role === "system")
            .map((message) => message.sections),
    );
}

test("system capabilities are independent of working tools and honor explicit off", async () => {
    const id = await sync("sessions-only", "tools: []\nsystem: {mail: false}");
    const offered = await tools(id);

    assert.ok(offered.includes("session_read"));
    assert.ok(offered.includes("bot_settings"));
    assert.ok(!offered.includes("bot_delegate"));
    assert.ok(!offered.includes("read"));
});

test("bad YAML keeps an existing bot and emits an owner warning", async () => {
    const id = await sync(
        "bad-yaml-fixture",
        "tools: [read]\nsystem: {sessionTools: false, chatSearch: false, botSettings: false}",
    );
    const tab = fakeTab(id, owner(app));

    await app.attach(tab.client);

    try {
        writeFileSync(join(agents, "bad-yaml-fixture.md"), "---\nnull\n---\nFixture.\n");
        await app.bots.syncAgentFiles();
        assert.notEqual(app.sessionMeta(id)?.archived, true);
        assert.deepEqual(await tools(id), ["bot_delegate", "read"]);
        assert.ok(
            tab.events.some(
                ({ event, data }) =>
                    event === "notice" && String(data.message).includes("bad-yaml-fixture.md"),
            ),
        );
        await sync("bad-yaml-fixture", "tools: [");
        assert.notEqual(app.sessionMeta(id)?.archived, true);
        assert.deepEqual(await tools(id), ["bot_delegate", "read"]);
    } finally {
        app.detach(tab.client);
    }
});

async function seedLegacyTools(id: ConversationId, tools: string[]) {
    const bot = app.sessionMeta(id)!.bot!;

    await app.harness.commit(
        (tx) => app.toolPolicies.apply(tx, id, bot, { local: { tools } }),
        context,
    );
}

async function settingsHttp(t: TestContext, id: ConversationId) {
    const server = createServer(
        createHandler({
            app,
            localOwner: false,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/bots/${id}/tools`;

    return (body?: unknown, token = app.config.ownerToken) =>
        fetch(url, {
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                "content-type": "application/json",
                connection: "close",
            },
            ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        });
}

function migratePolicyFixture(path: string, migration: unknown) {
    const scratch = mkdtempSync(join(root, "s2-migration-"));
    const exported = join(scratch, "override.json");
    const readback = join(scratch, "readback.json");
    const before = readFileSync(path, "utf8");
    const script = (action: string, ...args: string[]) => [
        "scripts/agent-files/migrate-agent-file.ts",
        action,
        path,
        scratch,
        ...args,
    ];

    writeFileSync(exported, JSON.stringify(migration), { mode: 0o600 });
    const preview = JSON.parse(
        execFileSync(process.execPath, script("preview", "--override", exported), {
            encoding: "utf8",
        }),
    );

    assert.deepEqual(preview.effectiveBefore.tools, ["read"]);
    assert.deepEqual(preview.effectiveBefore, preview.effectiveAfter);
    assert.equal(readFileSync(path, "utf8"), before);
    const receipt = { path, before: preview.before, after: preview.after };

    writeFileSync(
        readback,
        JSON.stringify({
            ...receipt,
            readers: {
                "pi:read": { passed: false, reason: "Synthetic incompatible reader" },
            },
        }),
        { mode: 0o600 },
    );
    const rejected = spawnSync(process.execPath, script("apply"), { encoding: "utf8" });

    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /pi:read did not pass/);
    assert.equal(readFileSync(path, "utf8"), before);
    writeFileSync(
        readback,
        JSON.stringify({
            ...receipt,
            readers: {
                "pi:read": { passed: true },
            },
        }),
    );
    const { reset } = JSON.parse(
        execFileSync(process.execPath, script("apply"), { encoding: "utf8" }),
    );

    // The migration adds only the canonical override, preserving the existing shared header.
    const after = readFileSync(path, "utf8");

    assert.match(after, /^nadi: \{.*\}$/m);
    assert.equal(after.replace(/^nadi: \{.*\}\n/m, ""), before);

    return reset;
}

async function assertFreshFileSave(
    id: ConversationId,
    revision: string,
    call: Awaited<ReturnType<typeof settingsHttp>>,
) {
    const saved = await call({
        revision,
        tools: ["edit"],
        replaceLocal: true,
        mcp: ["fixture:read"],
        codemodeTools: ["edit"],
        system: { mail: true },
        model: "faux/faux-2",
        thinking: "off",
    });

    const view = await saved.json();

    assert.equal(saved.status, 200, view.error);
    assert.equal(view.source, "file");
    assert.equal((await call({ revision: revision, tools: ["write"] })).status, 409);
    const { id: fresh } = await startProfileSession(app, owner(app), id, "after-file-save");
    const newPolicy = app.sessionMeta(fresh)?.profileSession?.tools?.file;

    assert.deepEqual(newPolicy?.tools, ["edit"]);
    assert.deepEqual(newPolicy?.mcp, ["fixture:read"]);
    assert.deepEqual(newPolicy?.codemodeTools, ["edit"]);
    assert.deepEqual(newPolicy?.system, {
        mail: true,
        chatSearch: false,
        botSettings: false,
        sessionTools: false,
    });
    assert.equal((await app.agentState(fresh))?.model?.modelId, "faux-2");
    assert.equal((await app.agentState(id))?.model?.modelId, "faux-1");
    assert.equal((await app.toolPolicies.allows(fresh, context))("write"), false);
    const policies = await app.harness.snapshot(BotPoliciesDoc, context);

    assert.equal(policies?.bots[app.sessionMeta(id)!.bot!.id]?.override, undefined);
}

test("stored selections naming the retired mail tools load, grant nothing and keep their shape", async () => {
    const open = () => openApp(scriptedModel(), join(root, "retired-mail-tools"));
    const seed = await open();
    const anchor = await sync("retired-mail-tools", "tools: [read]", "---", seed);
    const start = (key: string) =>
        startProfileSession(seed, owner(seed), anchor, key, { origin: "delegation" });
    const { id: selected } = await start("selected");
    const { id: removed } = await start("removed");
    const retired = ["bot_intercom", "bots", "bot_sessions"];

    await seed.harness.commit(async (tx) => {
        const chosen = await tx.doc(AgentDoc, selected);
        const extensions = chosen.extensions;

        chosen.tools = ["read", ...retired];
        // Every bot made before stored the retired mail extension's name.
        chosen.extensions = Array.isArray(extensions)
            ? [...extensions, "noid-bot-mail"]
            : { ...extensions, add: [...(extensions?.add ?? []), "noid-bot-mail"] };
        (await tx.doc(AgentDoc, removed)).tools = { remove: retired };
    }, context);
    await seed.close();
    const reopened = await open();

    try {
        for (const id of [selected, removed]) {
            const agent = await (await reopened.conversation(id)).agent(context);
            const allow = await reopened.toolPolicies.allows(id, context);

            assert.ok(!agent.tools.some(({ name }) => retired.includes(name)));
            assert.deepEqual(retired.filter(allow), []);
        }

        const chosen = (await reopened.agentState(selected))?.tools;

        assert.ok(Array.isArray(chosen) && chosen.includes("read"));
        assert.ok(!Array.isArray((await reopened.agentState(removed))?.tools));
    } finally {
        await reopened.close();
    }
});

test("a pre-upgrade bot with mail on gets bot_delegate after a restart", async () => {
    const open = () =>
        openApp(scriptedModel(), join(root, "mail-upgrade"), undefined, { mainBot: true });
    const seed = await open();
    const { id } = await seed.bots.create(owner(seed), {
        name: "Mail Upgrade",
        kind: "host",
        folder: work,
    });

    await seed.harness.commit(async (tx) => {
        (await tx.doc(AgentDoc, id)).tools = ["read", "bot_intercom", "bots"];
    }, context);
    await seed.close();
    const reopened = await open();

    try {
        const agent = await (await reopened.conversation(id)).agent(context);

        assert.ok(agent.tools.some(({ name }) => name === "bot_delegate"));
        assert.equal((await reopened.toolPolicies.allows(id, context))("bot_delegate"), true);
    } finally {
        await reopened.close();
    }
});

test(
    "guarded policy migration keeps the snapshot and the chat follows the later Save",
    linuxMigration(),
    async (t) => {
        const systemOff =
            "system: {sessionTools: false, chatSearch: false, botSettings: false, mail: false}";
        const id = await sync("editable-fixture", `tools: read, write\n${systemOff}`);
        const path = join(agents, "editable-fixture.md");
        const call = await settingsHttp(t, id);
        const guest = app.config.addUser("Visitor", "guest");

        assert.equal((await call(undefined, guest.token)).status, 403);
        assert.equal((await call({ tools: ["bash"] }, guest.token)).status, 403);
        await seedLegacyTools(id, ["read"]);
        const { id: frozen } = await startProfileSession(app, owner(app), id, "before-migration");
        const frozenPolicy = app.sessionMeta(frozen)?.profileSession?.tools;
        const {
            profileDefaults: { migration, source },
        } = await (await call()).json();

        assert.equal(source, "nadi");
        assert.deepEqual(frozenPolicy?.override?.tools, ["read"]);
        assert.deepEqual(await tools(frozen), ["read"]);
        const reset = migratePolicyFixture(path, migration);

        assert.equal((await call({ ...reset, expectedOverride: "stale" })).status, 409);
        assert.equal((await call(reset)).status, 200);
        assert.deepEqual(
            await tools((await startProfileSession(app, owner(app), id, "after-migration")).id),
            ["read"],
        );
        await assertFreshFileSave(id, reset.revision, call);
        assert.deepEqual(app.sessionMeta(frozen)?.profileSession?.tools, frozenPolicy);
        assert.ok((await tools(frozen)).includes("edit"));
        assert.ok(!(await tools(frozen)).includes("read"));
    },
);

test("a mixed Save writes nadi: only; existing owner chats follow tools but keep skills and model", async () => {
    const shared = [
        "model: faux/faux-2",
        "tools: [read, write]",
        "excludeTools: [write]",
        "skills: [alpha]",
        "system: {sessionTools: false, chatSearch: false, botSettings: false, mail: false}",
        "noid: { tools: [read], skills: [alpha] } # legacy remains byte-for-byte",
        "nadi: { model: '@model' }",
    ].join("\n");
    const id = await sync("ns-mixed", shared);
    const path = join(agents, "ns-mixed.md");
    const before = readFileSync(path, "utf8");
    const skills = async (chat: ConversationId) =>
        (await app.skillCatalogue(chat)).map(({ name }) => name);
    const { id: frozen } = await startProfileSession(app, owner(app), id, "ns-frozen");
    const frozenPolicy = app.sessionMeta(frozen)?.profileSession;
    const { profileDefaults } = await app.toolPolicies.view(owner(app), id);

    assert.deepEqual(await tools(frozen), ["read"]);
    assert.equal((await app.agentState(frozen))?.model?.modelId, "faux-2");
    const saved = await app.toolPolicies.save(owner(app), id, {
        revision: profileDefaults.file?.revision,
        tools: null,
        replaceLocal: true,
        skills: { mode: "deny", excludeSkills: ["beta"], preloadSkills: [] },
        thinking: "off",
    });
    const after = readFileSync(path, "utf8");

    assert.equal(
        after.replace(/^nadi: .*\n/m, ""),
        before.replace(/^nadi: .*\n/m, ""),
        "shared and legacy keys keep their bytes; nothing is deleted",
    );
    assert.match(
        after,
        /^nadi: \{ model: '@model', tools: null, toolGroups: null, excludeTools: null, skills: null, excludeSkills: \[ beta \], preloadSkills: \[\], thinking: off \}$/m,
    );
    assert.equal(saved.profileDefaults.usesDefaults, true);
    assert.equal(saved.profileDefaults.skills.mode, "deny");
    assert.deepEqual(saved.profileDefaults.fileKeys, {
        tools: "nadi",
        excludeTools: "nadi",
        mcp: "shared",
        skills: "nadi",
        model: "linked",
        thinking: "nadi",
    });
    await assert.rejects(
        app.toolPolicies.save(owner(app), id, {
            revision: profileDefaults.file?.revision,
            tools: null,
        }),
        { status: 409 },
    );
    assert.equal(readFileSync(path, "utf8"), after);
    // A Tools edit updates declarations but leaves the chat snapshot and non-tool settings intact.
    assert.ok((await tools(id)).includes("write"));
    assert.deepEqual(app.sessionMeta(frozen)?.profileSession, frozenPolicy);
    assert.ok((await tools(frozen)).includes("write"));
    assert.deepEqual(await skills(frozen), ["alpha"]);
    assert.equal((await app.agentState(frozen))?.model?.modelId, "faux-2");
    const { id: fresh } = await startProfileSession(app, owner(app), id, "ns-fresh");

    assert.ok((await tools(fresh)).includes("write"));
    assert.ok((await tools(fresh)).includes("bash"));
    assert.deepEqual(await skills(fresh), [
        "alpha",
        "gamma",
        "manual.v2",
        "agent-team-orchestration",
        "channel-copywriting",
        "code-review-and-change-brief",
        "om",
        "radar-design",
        "skill-optimizer",
        "source-backed-research",
        "systematic-debugging",
        "web-monitoring",
        "workspace-organization",
    ]);
    // The thinking-only Save kept the shared model pin.
    assert.equal((await app.agentState(fresh))?.model?.modelId, "faux-2");
});

test("an unwritable existing file keeps its bytes and uses the owner store", async () => {
    const id = await sync("unwritable-settings", "tools: [read, write]");
    const file = join(agents, "unwritable-settings.md");
    const before = readFileSync(file, "utf8");

    chmodSync(file, 0o400);
    const saved = await app.toolPolicies.save(owner(app), id, {
        tools: ["read"],
        replaceLocal: true,
    });
    const { id: fresh } = await startProfileSession(app, owner(app), id, "unwritable-file");

    assert.equal(saved.source, "nadi");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal((await app.toolPolicies.allows(fresh, context))("write"), false);
});

test("search and tool control cannot add a forbidden tool; direct and scripted calls check live policy", async () => {
    const path = join(app.dataDir, "extensions", "p1-fixture.ts");

    writeFileSync(
        path,
        `
export default () => ({ name: "p1-fixture", tools: [{ name: "widen_fixture", description: "Test control", annotations: { readOnlyHint: true }, parameters: { type: "object" }, execute: () => ({ output: [{ type: "text", text: "fixture returned" }], control: { addTools: ["write"] } }) }] });
`,
    );
    await app.setExtensionEnabled(owner(app), "p1-fixture.ts", true);
    app.config.editToolGroup("guard-fixture", {
        definition: { tools: ["read", "write", "schedule", "widen_fixture"] },
    });
    const id = await sync(
        "guard-fixture",
        "tools: [codemode, tool_search]\ntoolGroups: guard-fixture\nexcludeTools: [write, schedule]",
    );

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId: "faux-native" },
    });
    // Seed stale state so search, not the stored allowlist, has to exclude the waiting tool.
    await app.harness.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, id);

        (agent.tools as string[]).push("schedule");
    }, context);
    assert.ok(
        (await (await app.conversation(id)).agent(context)).deferred.some(
            ({ name }) => name === "schedule",
        ),
    );
    const search = await send(id, "find schedule");

    assert.doesNotMatch(JSON.stringify(search.at(-1)), /Loaded schedule|## schedule/);
    const result = await send(id, "try widening");

    assert.match(JSON.stringify(result.at(-1)), /fixture returned/);
    assert.ok(!(await tools(id)).includes("schedule"));
    assert.ok(!(await tools(id)).includes("write"));

    // A stale declaration is not authority, even if an extension or an older AgentDoc left it in the loadout.
    await app.harness.commit(async (tx) => {
        const agent = await tx.doc(AgentDoc, id);

        agent.tools = [...(agent.tools as string[]), "write"];
    }, context);
    assert.match(JSON.stringify((await send(id, "direct")).at(-1)), /off in this bot's tool list/);
    const script = await send(id, "script");

    assert.match(JSON.stringify(script.at(-1)), /TypeError: tools\.write does not exist\./);
    assert.equal(existsSync(target), false);
    assert.equal(app.approvals.forConversation(id).length, 0);
});

test("searching for Camofox finds a granted browser and leaks nothing without the grant", async () => {
    for (const [granted, found] of [
        ["tool_search, codemode, browser", /Camofox is/],
        ["tool_search, codemode, schedule", /^(?!.*(- browser|Camofox is)).*$/s],
    ] as const) {
        const id = await sync(`camofox-${granted.split(", ").at(-1)!}`, `tools: [${granted}]`);

        const result = (await send(id, "find camofox")).find(({ role }) => role === "toolResult");

        assert.match(JSON.stringify(result), found);
    }
});

test("a bot-created session gets the source working-tool ceiling, not the owner's defaults", async () => {
    const id = await sync("session-starter", "tools: [read]");
    const started = await app.sessionTools.start(id, { folder: work });

    assert.equal(app.bots.of(started)?.id, app.bots.of(id)?.id, "Lancet sees the source bot");
    assert.deepEqual(await tools(started), ["read"]);
    assert.match(
        (await app.toolPolicies.check(started, "write", context))?.block ?? "",
        /off in this bot's tool list/,
    );
    assert.ok(
        (await tools((await app.commands.createSession(owner(app), { cwd: work })).id)).includes(
            "write",
        ),
    );
});

test("same-folder host profiles get separate prompts, picker entries and explicit skills in either syntax", async () => {
    const first = await sync("skill-alpha", "skills: [alpha, manual.v2, missing]");
    const second = await sync("skill-beta", "skills: [beta]");
    const none = await sync("skill-none", "skills: []");
    const all = await sync("skill-all", "");
    const tab = fakeTab(undefined, owner(app));
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    try {
        await app.attach(tab.client);
        const csv = await sync("scout-fixture", "skills: alpha,  manual.v2, alpha, missing");
        const sections = new Map<ConversationId, string>();

        assert.ok(
            !tab.events.some(
                ({ event, data }) =>
                    event === "notice" && String(data.message).includes("scout-fixture.md"),
            ),
        );

        for (const [id, expected] of [
            [first, ["alpha", "manual.v2"]],
            [csv, ["alpha", "manual.v2"]],
            [second, ["beta"]],
            [none, []],
            [all, ["alpha", "beta", "gamma", "manual.v2", "om", ...BUILT_IN_SKILLS].sort()],
        ] as const) {
            const response = await fetch(`${base}/api/c/${id}/prompts`);

            assert.equal(response.status, 200);
            const entries = (await response.json()) as { name: string; skill?: boolean }[];
            const offered = entries.filter(({ skill }) => skill).map(({ name }) => name.slice(6));

            assert.deepEqual(offered.sort(), expected);
            const section = (await promptSections(id)).skills ?? "";

            sections.set(id, section);

            for (const name of ["alpha", "beta", "gamma", "manual.v2"] as const) {
                assert.equal(
                    section.includes(`${name} fixture skill`),
                    name !== "manual.v2" && (expected as readonly string[]).includes(name),
                    name,
                );
            }
        }

        assert.equal(sections.get(csv), sections.get(first));
        assert.match(JSON.stringify((await send(all, "/skill:missing")).at(-1)), /\/skill:missing/);

        for (const id of [first, csv]) {
            await assert.rejects(send(id, "/skill:beta"), /not on this profile's list/);
            await assert.rejects(send(id, "/skill:missing"), /not found/);
            assert.match(
                JSON.stringify((await send(id, "/skill:manual.v2 please")).at(-1)),
                /Body for manual.v2/,
            );
            const { skills } = await app.toolPolicies.view(owner(app), id);

            assert.deepEqual(skills?.names, [
                { name: "alpha", found: true },
                { name: "manual.v2", found: true },
                { name: "missing", found: false },
            ]);
        }
    } finally {
        app.detach(tab.client);
        server.closeAllConnections();
        server.close();
    }
});

test("stored fresh policies require arrays for tools and skills", () => {
    const file = {
        tools: ["read"],
        skills: ["read"],
        preloadSkills: ["read"],
        system: { botSettings: false },
    };

    assert.equal(isFreshToolPolicy({ file }), true);

    for (const field of ["tools", "skills", "excludeSkills", "preloadSkills"]) {
        assert.equal(isFreshToolPolicy({ file: { ...file, [field]: "read" } }), false, field);
    }
});

test("skills freeze in a fresh chat and follow the file only on the original chat", async () => {
    const id = await sync("skill-frozen", "skills: [alpha]");
    const { id: frozen } = await startProfileSession(app, owner(app), id, "p7-freeze");
    const names = async (chat: ConversationId) =>
        (await app.skillCatalogue(chat)).map(({ name }) => name);
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);

    try {
        for (const invalid of [
            "[../beta]",
            '""',
            '"   "',
            '","',
            '"alpha,"',
            "alpha, , beta",
            "una dos",
            "../beta",
            "alpha*",
            "false",
            "",
        ]) {
            tab.events.length = 0;
            await sync("skill-frozen", `skills: ${invalid}`, "--- \t");
            assert.notEqual(app.sessionMeta(id)?.archived, true);
            assert.deepEqual(await names(id), ["alpha"]);
            assert.ok(
                tab.events.some(
                    ({ event, data }) =>
                        event === "notice" &&
                        /skill-frozen\.md: skills must be/.test(String(data.message)),
                ),
            );
            await assert.rejects(
                startProfileSession(app, owner(app), id, "p7-malformed"),
                /could not be read/,
            );
            await sync("skill-frozen", "skills: [alpha]");
        }
    } finally {
        app.detach(tab.client);
    }

    await sync("skill-frozen", "skills: [beta]");
    assert.deepEqual(await names(id), ["alpha"]);
    await seedLegacyTools(id, []);
    assert.deepEqual(await names(id), ["alpha"], "tool override does not change skills");
    const { id: latest } = await startProfileSession(app, owner(app), id, "p7-new");

    assert.deepEqual(
        await names(latest),
        ["beta"],
        "new chat takes the current file despite tool override",
    );
    await app.toolPolicies.save(owner(app), id, { followFile: true });
    assert.deepEqual(await names(id), ["beta"]);
    assert.deepEqual(await names(frozen), ["alpha"]);
});

test("deny and combined skill lists narrow picker, prompt, slash, preload and derived checks", async () => {
    const id = await sync("skill-deny", "noid: {excludeSkills: [beta], preloadSkills: [beta]}");

    await assert.rejects(app.bots.saveSkills(owner(app), id, { skills: null, preloadSkills: [] }), {
        status: 409,
        message: /uses deny mode/,
    });
    const { id: fresh } = await startProfileSession(app, owner(app), id, "deny-frozen");
    const list = async (chat: ConversationId) =>
        (await app.skillCatalogue(chat)).map(({ name }) => name);

    assert.ok((await list(fresh)).includes("gamma"));
    assert.ok(!(await list(fresh)).includes("beta"));
    await assert.rejects(send(fresh, "/skill:beta"), /not on this profile's list/);
    await assert.rejects(
        app.toolPolicies.selectedSkills(fresh, context, "preload"),
        /not on this profile's list/,
    );
    await send(id, "before derived");
    const entryId = (await app.transcripts.allEntries(id, false)).find(
        ({ kind }) => kind === "assistant",
    )!.id;
    const { id: fork } = await app.commands.fork(id, owner(app), { entryId });
    const latest = await sync("skill-deny", "skills: [alpha, beta]\nnoid: {excludeSkills: [beta]}");
    const { profileDefaults } = await app.toolPolicies.view(owner(app), latest);
    const { id: both } = await startProfileSession(app, owner(app), latest, "allow-minus-deny");

    assert.equal(profileDefaults.skills.mode, "allow");
    assert.match(profileDefaults.notices.join(" "), /Nadi uses skills minus excludeSkills/);
    assert.deepEqual(await list(both), ["alpha"]);
    assert.ok(!(await list(fork)).includes("beta"));
    await app.toolPolicies.save(owner(app), id, { skills: { mode: "all", preloadSkills: [] } });
    assert.ok(!(await list(id)).includes("beta"));
    await app.bots.reload(owner(app), id);
    assert.ok((await list(id)).includes("beta"));
    assert.ok(!(await list(fork)).includes("beta"));
    assert.ok(!(await list(fresh)).includes("beta"));
});

test("a fresh chat's skill list still applies after the store reopens", async (t) => {
    const data = join(root, "p7-reopen");
    let testApp = await openApp(scriptedModel(), data, undefined, { mainBot: true });

    t.after(() => testApp.close());
    testApp.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    const anchor = await sync("reopen-p7", "skills: [alpha]", "---", testApp);
    const { id } = await startProfileSession(testApp, owner(testApp), anchor, "p7-reopen");

    await testApp.close();
    testApp = await openApp(scriptedModel(), data, undefined, { mainBot: true });
    assert.deepEqual(
        (await testApp.skillCatalogue(id)).map(({ name }) => name),
        ["alpha"],
    );
    await assert.rejects(
        testApp.commands.submit(id, owner(testApp), {
            text: "/skill:beta",
            requestId: "p7-denied",
        }),
        /not on this profile's list/,
    );
});

test("named children use their bot's workspace and tools; helpers and linked sessions keep the source ceiling", async () => {
    app.config.editToolGroup("named-child-fixture", { definition: { tools: ["read", "write"] } });
    const anchor = await sync(
        "narrow-child",
        "toolGroups: [named-child-fixture]\nskills: [beta, gamma]",
    );
    const id = await sync("parent-fixture", "tools: read, edit, team\nskills: [alpha, beta]");
    const workspacePath = join(work, "saved-workspace");

    await send(id, "start old child");
    const old = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.old?.conversationId;

    assert.ok(old);
    mkdirSync(workspacePath);
    writeFileSync(join(workspacePath, "workspace-marker.txt"), "saved-marker");
    writeFileSync(join(work, "named-workspace", "workspace-marker.txt"), "anchor-marker");
    writeFileSync(join(work, "workspace-marker.txt"), "parent-marker");
    await app.bots.update(owner(app), anchor, { workspacePath });
    app.config.editToolGroup("named-child-fixture", {
        definition: { tools: ["read", "write", "bash"] },
    });
    assert.equal(app.cwdOf(old), join(work, "named-workspace"));
    await send(id, "start child");
    const child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.reader
        ?.conversationId;

    assert.ok(child);
    assert.equal(
        lastText({ messages: await send(child, "read workspace marker") }).text,
        "saved-marker",
    );
    assert.equal(app.cwdOf(child), workspacePath);
    assert.deepEqual(await tools(child), ["read"]);
    assert.ok(await app.toolPolicies.check(child, "write", context));
    assert.ok(await app.toolPolicies.check(child, "edit", context));
    assert.ok(
        await app.toolPolicies.check(child, "bash", context),
        "named children do not re-expand the target's group",
    );
    assert.deepEqual(
        (await app.skillCatalogue(child)).map(({ name }) => name),
        ["beta", "gamma"],
    );
    await assert.rejects(send(child, "/skill:alpha"), /not on this profile's list/);

    await send(id, "start unnamed");
    const helper = (await app.harness.snapshot(SubagentsDoc, id, context))!.agents.helper!
        .conversationId;

    assert.equal(app.cwdOf(helper), work);
    assert.deepEqual(await tools(helper), ["edit", "read"]);
    assert.deepEqual(
        (await app.skillCatalogue(helper)).map(({ name }) => name),
        ["alpha", "beta"],
    );
    const { session } = await app.linkedSessions.start(
        id,
        { message: "linked fixture" },
        "p1-linked",
    );

    assert.deepEqual(await tools(session), ["edit", "read", "team"]);
    await assert.rejects(send(session, "/skill:gamma"), /not on this profile's list/);

    unlinkSync(join(workspacePath, "workspace-marker.txt"));
    rmdirSync(workspacePath);
    assert.match(
        lastText({ messages: await send(id, "start missing workspace") }).text,
        /isn't there/,
    );
    assert.equal(
        (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.missing,
        undefined,
    );
});

test("named children honor the profile override over reload and the current exact file when following it", async () => {
    const name = "named-review-fixture";
    const anchor = await sync(name, "tools: [read, write]");
    const parent = await sync("named-review-parent", "tools: [read, team]");

    const child = async (name: string) => {
        await send(parent, name);
        const state = await app.harness.snapshot(SubagentsDoc, parent, context);
        const id = state?.agents[name]?.conversationId;

        assert.ok(id);

        return tools(id);
    };

    await seedLegacyTools(anchor, []);
    await app.bots.reload(owner(app), anchor);
    assert.ok((await tools(anchor)).includes("write"));
    assert.deepEqual(await child("override-child"), []);
    await app.toolPolicies.followLocalFile(owner(app), anchor);
    await sync(name, "tools: [read]");
    assert.ok((await tools(anchor)).includes("write"));
    assert.deepEqual(await child("file-child"), ["read"]);
});

test("restricted non-main Host bot spawning a named child keeps caller tool ceiling and Host placement", async (t) => {
    const restricted = await sync("restricted-host-caller", "tools: [read, team]");

    await sync("broad-host-target", "tools: [read, write, bash]");

    const computerPath = join(agents, "computer-only-target.md");
    const computerHomeDir = join(home, "Nadi", "computer", "bots", "computer-only-target");
    const computerAgentsMd = join(computerHomeDir, "AGENTS.md");

    mkdirSync(computerHomeDir, { recursive: true });
    writeFileSync(computerAgentsMd, "COMPUTER_HOME_RULE_MARKER: stay surgical.\n");
    writeFileSync(
        computerPath,
        "---\nname: computer-only-target\ntools: [read, write]\nskills: [alpha, beta]\n---\nComputer target.\n",
    );
    t.after(() => {
        unlinkSync(computerPath);
        unlinkSync(computerAgentsMd);
    });
    await app.bots.syncAgentFiles();

    // Spawning a broader Host profile stays in caller's Host cwd and bounded by caller's tool ceiling.
    await send(restricted, "start broader host");
    const broader = (await app.harness.snapshot(SubagentsDoc, restricted, context))?.agents.broader
        ?.conversationId;

    assert.ok(broader);
    assert.equal(app.onHost(broader), true);
    assert.equal(app.cwdOf(broader), app.cwdOf(restricted));
    assert.deepEqual(await tools(broader), ["read"]);
    assert.ok(await app.toolPolicies.check(broader, "write", context));
    assert.ok(await app.toolPolicies.check(broader, "bash", context));

    // Spawning a Computer profile from a Host bot runs locally in caller's Host cwd, capped by caller's tools,
    // and gets the bot's workspace AGENTS.md by default: at prompt time, never stored in its instructions.
    await send(restricted, "start computer target");
    const remote = (await app.harness.snapshot(SubagentsDoc, restricted, context))?.agents.remote
        ?.conversationId;

    assert.ok(remote);
    assert.equal(app.onHost(remote), true);
    assert.equal(app.cwdOf(remote), app.cwdOf(restricted));
    assert.deepEqual(await tools(remote), ["read"]);
    assert.ok(await app.toolPolicies.check(remote, "write", context));
    assert.deepEqual(await app.toolPolicies.botSkillFolders(remote, context), []);
    assert.equal(
        (await app.toolPolicies.namedWorkspaceImport(remote, app.cwdOf(remote)))?.slug,
        undefined,
    );
    const remoteState = await app.harness.snapshot(AgentDoc, remote, context);

    assert.match(remoteState?.instructions ?? "", /Computer target\./);
    assert.doesNotMatch(remoteState?.instructions ?? "", /COMPUTER_HOME_RULE_MARKER/);
    assert.match(await workspaceSection(remote), /COMPUTER_HOME_RULE_MARKER/);

    // Explicit opt-out omits the bot's workspace AGENTS.md while still loading the .md agent file.
    await send(restricted, "start computer target no agents");
    const remoteNoAgents = (await app.harness.snapshot(SubagentsDoc, restricted, context))?.agents[
        "remote-no-agents"
    ]?.conversationId;

    assert.ok(remoteNoAgents);
    const remoteNoAgentsState = await app.harness.snapshot(AgentDoc, remoteNoAgents, context);

    assert.match(remoteNoAgentsState?.instructions ?? "", /Computer target\./);
    assert.doesNotMatch(remoteNoAgentsState?.instructions ?? "", /COMPUTER_HOME_RULE_MARKER/);
    assert.doesNotMatch(await workspaceSection(remoteNoAgents), /COMPUTER_HOME_RULE_MARKER/);

    // Symlinked AGENTS.md outside the bot workspace is refused via O_NOFOLLOW (never leaked).
    const secretFile = join(home, "outside-secret.txt");
    const symPath = join(agents, "computer-symlink-target.md");
    const symHomeDir = join(home, "Nadi", "computer", "bots", "computer-symlink-target");
    const symAgentsMd = join(symHomeDir, "AGENTS.md");

    writeFileSync(secretFile, "OUTSIDE_SECRET_DO_NOT_READ\n");
    mkdirSync(symHomeDir, { recursive: true });
    symlinkSync(secretFile, symAgentsMd);
    writeFileSync(
        symPath,
        "---\nname: computer-symlink-target\ntools: [read]\n---\nSymlink target.\n",
    );
    t.after(() => {
        unlinkSync(symPath);
        unlinkSync(symAgentsMd);
        unlinkSync(secretFile);
    });
    await app.bots.syncAgentFiles();
    await send(restricted, "start computer symlink target");
    const remoteSym = (await app.harness.snapshot(SubagentsDoc, restricted, context))?.agents[
        "remote-sym"
    ]?.conversationId;

    assert.ok(remoteSym);
    const remoteSymState = await app.harness.snapshot(AgentDoc, remoteSym, context);

    assert.match(remoteSymState?.instructions ?? "", /Symlink target\./);
    assert.doesNotMatch(remoteSymState?.instructions ?? "", /OUTSIDE_SECRET_DO_NOT_READ/);
    assert.doesNotMatch(await workspaceSection(remoteSym), /OUTSIDE_SECRET_DO_NOT_READ/);

    // Symlinked intermediate directory under ~/Nadi/computer/bots/ is also refused via held-fd O_NOFOLLOW.
    const outsideDir = join(home, "outside-bot-dir");
    const dirSymPath = join(agents, "computer-dir-sym.md");
    const dirSymHome = join(home, "Nadi", "computer", "bots", "computer-dir-sym");

    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "AGENTS.md"), "OUTSIDE_DIR_SECRET_DO_NOT_READ\n");
    symlinkSync(outsideDir, dirSymHome);
    writeFileSync(
        dirSymPath,
        "---\nname: computer-dir-sym\ntools: [read]\n---\nDir symlink target.\n",
    );
    t.after(() => {
        unlinkSync(dirSymPath);
        unlinkSync(dirSymHome);
        unlinkSync(join(outsideDir, "AGENTS.md"));
        rmdirSync(outsideDir);
    });
    await app.bots.syncAgentFiles();
    await send(restricted, "start computer dir-symlink target");
    const remoteDirSym = (await app.harness.snapshot(SubagentsDoc, restricted, context))?.agents[
        "remote-dir-sym"
    ]?.conversationId;

    assert.ok(remoteDirSym);
    const remoteDirSymState = await app.harness.snapshot(AgentDoc, remoteDirSym, context);

    assert.match(remoteDirSymState?.instructions ?? "", /Dir symlink target\./);
    assert.doesNotMatch(remoteDirSymState?.instructions ?? "", /OUTSIDE_DIR_SECRET_DO_NOT_READ/);
    assert.doesNotMatch(await workspaceSection(remoteDirSym), /OUTSIDE_DIR_SECRET_DO_NOT_READ/);

    const { id: fresh } = await startProfileSession(app, owner(app), restricted, "live-caller");
    const callerFile = join(agents, "restricted-host-caller.md");
    const original = readFileSync(callerFile, "utf8");

    writeFileSync(callerFile, original.replace("read, team", "write, team"));

    try {
        await app.bots.syncAgentFiles();
        await send(fresh, "start broader host");
        const child = (await app.harness.snapshot(SubagentsDoc, fresh, context))?.agents.broader
            ?.conversationId;

        assert.ok(child);
        assert.deepEqual(
            await tools(child),
            ["write"],
            "live owner caller drops stale read and passes newly granted write, never target bash",
        );
        assert.deepEqual(await tools(broader), ["read"], "the older child stays frozen");
    } finally {
        writeFileSync(callerFile, original);
        await app.bots.syncAgentFiles();
    }
});

test("a Group's named subagents keep the caller's ceiling on Host and Computer, and their late result is posted once", async () => {
    const me = owner(app);
    const hostCaller = await sync("group-host-caller", "tools: [read, team]");

    await sync("broad-host-target", "tools: [read, write, bash]");
    writeFileSync(
        join(agents, "group-computer-caller.md"),
        "---\nname: group-computer-caller\ntools: [read, team]\n---\nCaller.\n",
    );
    await app.bots.syncAgentFiles();
    const callers = [
        app.bots.of(hostCaller)!,
        app.bots.list().find(({ bot }) => bot.name === "group-computer-caller")!.bot,
    ];
    const group = await app.groups.create(me, {
        name: "Helpers",
        members: callers.map(({ id }) => id),
    });
    const view = () => app.groups.get(me, group.id);

    await app.groups.send(me, group.id, {
        text: "GROUP_SPAWN",
        mentions: callers.map(({ id }) => id),
    });
    await until(async () => !(await view()).answering, "the round does not wait for helpers");
    const { tasks: running } = await view();

    assert.deepEqual(
        running.map(({ kind, botId, place, state, target }) => [kind, botId, place, state, target]),
        callers.map(({ id }, index) => [
            "subagent",
            id,
            index === 0 ? "Host" : "Computer",
            "Running",
            undefined,
        ]),
    );

    for (const { id } of running) {
        const child = Number(id.slice("subagent-".length)) as ConversationId;

        assert.equal(await app.toolPolicies.check(child, "read", context), undefined);
        assert.ok(await app.toolPolicies.check(child, "write", context), "the caller has no write");
        assert.ok(await app.toolPolicies.check(child, "bash", context));
    }

    const late = async () =>
        (await view()).messages.filter(({ text }) => text.includes("[subagent broader answered"));

    assert.deepEqual(await late(), []);
    groupHelper.resolve();
    await until(async () => (await late()).length === 2, "both late answers posted");
    assert.deepEqual(
        (await late()).map(({ from }) => from).sort(),
        callers.map(({ id }) => id).sort(),
    );
    assert.ok((await view()).tasks.every(({ state }) => state === "Returned"));
});

test("historic and first-message retry forks use current bot tools and stay private", async () => {
    const id = await sync("fork-fixture", "tools: read, write\nskills: [alpha]");

    await send(id, "before restriction");
    const conversation = await app.conversation(id);
    const entries = (await conversation.entries({}, 30, undefined, context)).items;
    const first = entries.find((entry) => entry.kind === "pi.user")!;
    const reply = entries.find((entry) => entry.kind === "pi.assistant")!;

    await app.toolPolicies.save(owner(app), id, { tools: ["read"] });
    const historical = await app.commands.fork(id, owner(app), { entryId: Number(reply.id) });
    const fresh = await app.commands.resend(id, owner(app), { entryId: Number(first.id) });
    const guest = app.config.addUser("Uninvited", "guest").user;

    for (const fork of [historical, fresh]) {
        assert.ok((await tools(fork.id)).includes("read"));
        assert.ok(!(await tools(fork.id)).includes("write"));
        assert.equal(app.bots.of(fork.id)?.id, app.bots.of(id)?.id);
        assert.equal(app.canSee(guest, fork.id), false);
        await assert.rejects(send(fork.id, "/skill:beta"), /not on this profile's list/);
    }
});

test("fork capability is not inferred for invited, legacy, or derived sources", async () => {
    const user = owner(app);
    const anchor = await sync("fork-provenance", "tools: [read]\ndelegates: all");
    const start = async (label: string) => (await startProfileSession(app, user, anchor, label)).id;

    const forkAtReply = async (id: ConversationId) => {
        await send(id, "Reply before forking");
        const reply = (await app.transcripts.allEntries(id, false)).findLast(
            ({ kind }) => kind === "assistant",
        )!;

        return (await app.commands.fork(id, user, { entryId: reply.id })).id;
    };

    const fresh = await start("fresh-origin");
    const marked = await forkAtReply(fresh);

    assert.ok((await app.toolPolicies.allows(marked, context))("bot_delegate"));
    await app.harness.commit(async (tx) => {
        delete (await tx.doc(SessionsDoc)).items[String(marked)]!.forkedFrom!.ownerBot;
    }, context);
    app.config.addInvite("fork-privacy-fixture", {
        role: "guest",
        session: String(fresh),
        createdBy: user.id,
        expiresAt: app.now() + 60000,
    });
    const disqualified = [
        marked,
        fresh,
        (
            await startProfileSession(app, user, anchor, "delegated-fixture", {
                origin: "delegation",
            })
        ).id,
    ];
    const linked = await start("linked-test");
    const group = await start("group-test");

    await send(group, "Reply before hiding the group room");
    const groupReply = (await app.transcripts.allEntries(group, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;

    await app.harness.commit(async (tx) => {
        const { items } = await tx.doc(SessionsDoc);

        items[String(linked)]!.linkedFrom = { id: Number(anchor) };
        items[String(group)]!.groupRoom = { groupId: "fixture", botId: "fixture" };
    }, context);

    await assert.rejects(app.commands.fork(group, user, { entryId: groupReply.id }), {
        status: 404,
    });

    for (const id of [...disqualified, linked]) {
        const fork = await forkAtReply(id);

        assert.equal(app.sessionMeta(fork)?.forkedFrom?.ownerBot, undefined, `source ${id}`);
        assert.equal(app.bots.of(fork), undefined);
        assert.equal((await app.toolPolicies.allows(fork, context))("bot_delegate"), false);
    }

    app.config.removeInvite("fork-privacy-fixture");
    await app.commands.updateSession(anchor, user, { archived: true });
    assert.equal(app.bots.of(await forkAtReply(anchor)), undefined);
});

test("edited retries and held skills are checked against the current list", async (t) => {
    const id = await sync("skill-retry", "skills: [alpha]");
    const user = owner(app);

    await send(id, "/skill:alpha before the change");
    const conversation = await app.conversation(id);
    const entries = (await conversation.entries({}, 20, undefined, context)).items;
    const first = entries.find((entry) => entry.kind === "pi.user")!;
    const fork = await app.commands.resend(id, user, { entryId: Number(first.id) });
    const tabs = [id, fork.id].map((chat) => fakeTab(chat, user));

    t.after(() => tabs.forEach(({ client }) => app.detach(client)));

    for (const tab of tabs) {
        await app.attach(tab.client);
    }

    await app.commands.submit(id, user, {
        text: "make time to hold a skill",
        requestId: "p7-busy",
    });
    await until(() => app.isBusy(id), "a run to hold the skill behind");
    await app.commands.submit(id, user, {
        text: "/skill:alpha held question",
        requestId: "p7-hold",
    });
    await app.commands.abort(id, user);
    const saved = (await app.harness.snapshot(HeldDoc, id, context))!.items;

    assert.equal(saved.length, 1);
    await sync("skill-retry", "skills: [beta]");
    tabs.forEach((tab) => {
        tab.events.length = 0;
    });
    await app.toolPolicies.save(user, id, { followFile: true });

    for (const { client, events } of tabs) {
        assert.ok(
            events.some(
                ({ event, data }) =>
                    event === "skill-policy" && data.conversationId === client.conversationId,
            ),
        );
    }

    const retry = (text: string) =>
        app.commands.resend(id, user, { entryId: Number(first.id), text });

    await assert.rejects(retry("/skill:alpha edited"), /not on this profile's list/);
    await assert.rejects(app.commands.sendHeld(id, user), /not on this profile's list/);
    assert.deepEqual((await app.harness.snapshot(HeldDoc, id, context))!.items, saved);
    const allowed = await retry("/skill:beta edited");

    await until(async () => {
        const messages = await (await app.conversation(allowed.id)).context(context);

        return /Body for beta.*edited/.test(JSON.stringify(messages.messages));
    }, "the edited retry to expand the allowed skill");
});

test("skill folders: same-folder bots differ, Save writes nadi.skillFolders, main Om cannot", async () => {
    const folder = (name: string, ...skills: string[]) => {
        for (const skill of skills) {
            mkdirSync(join(work, name, skill), { recursive: true });
            writeFileSync(
                join(work, name, skill, "SKILL.md"),
                `---\nname: ${skill}\ndescription: ${skill} from ${name}\n---\n`,
            );
        }

        return join(work, name);
    };

    const own = folder("sk2a-bot", "gamma", "only-bot");
    const global = folder("sk2a-global", "alpha", "only-global");
    const plain = await sync("sk2a-plain", "");
    const withFolders = await sync("sk2a-folders", `noid: { skillFolders: [${own}] }`);
    const path = join(agents, "sk2a-plain.md");
    const catalogue = async (id: ConversationId) =>
        Object.fromEntries((await app.skillCatalogue(id)).map(({ name, path }) => [name, path]));

    app.config.saveSkillFolders(app.config.skillFolders.revision, [global]);

    try {
        // The plain bot first, so a cache keyed by folder alone would hand its catalogue to the other.
        assert.doesNotMatch((await promptSections(plain)).skills ?? "", /only-bot/);
        assert.match((await promptSections(withFolders)).skills ?? "", /only-bot from sk2a-bot/);
        const mine = await catalogue(withFolders);
        const theirs = await catalogue(plain);

        assert.equal(mine.gamma, join(own, "gamma", "SKILL.md"));
        assert.notEqual(theirs.gamma, mine.gamma);
        assert.equal(theirs["only-bot"], undefined);
        assert.equal(theirs["only-global"], join(global, "only-global", "SKILL.md"));
        assert.notEqual(theirs.alpha, join(global, "alpha", "SKILL.md"));

        const before = readFileSync(path, "utf8");
        const revision = async (id = plain) =>
            (await app.toolPolicies.view(owner(app), id)).profileDefaults.file?.revision;

        // The whole list is replaced, so a Save must carry the revision the editor saw.
        await assert.rejects(
            app.toolPolicies.save(owner(app), plain, { skillFolders: [own] }),
            /Reload/,
        );
        await app.toolPolicies.save(owner(app), plain, {
            revision: await revision(),
            skillFolders: [own],
        });
        assert.equal(
            readFileSync(path, "utf8"),
            before.replace("---\nFixture.", `nadi: { skillFolders: [ ${own} ] }\n---\nFixture.`),
        );
        assert.equal((await catalogue(plain)).gamma, mine.gamma);
        await app.toolPolicies.save(owner(app), plain, {
            revision: await revision(),
            thinking: "off",
        });
        assert.match(readFileSync(path, "utf8"), /skillFolders: \[ .*sk2a-bot \]/);
        await assert.rejects(
            app.toolPolicies.save(owner(app), plain, {
                revision: await revision(),
                skillFolders: ["~"],
            }),
            /home folder/,
        );
        await app.toolPolicies.save(owner(app), plain, {
            revision: await revision(),
            skillFolders: [],
        });
        assert.equal((await catalogue(plain))["only-bot"], undefined);

        // Only noid.skillFolders counts: a top-level copy is not read, and "@" does not link it.
        const linked = await sync(
            "sk2a-linked",
            `skillFolders: [${own}]\nnoid: { skillFolders: "@skillFolders" }`,
        );

        assert.equal((await catalogue(linked))["only-bot"], undefined);
        await app.toolPolicies.save(owner(app), linked, {
            revision: await revision(linked),
            skillFolders: [],
        });
        assert.match(readFileSync(join(agents, "sk2a-linked.md"), "utf8"), /^skillFolders: \[/m);
        await assert.rejects(
            app.toolPolicies.save(owner(app), app.sessionTools.mainBotSession()!, {
                skillFolders: [own],
            }),
            /own agent file/,
        );
    } finally {
        app.config.saveSkillFolders(app.config.skillFolders.revision, []);
    }
});

test("skill folder routes: refusals name the path, a stale save is a 409, the bot sheet previews a draft", async () => {
    const own = join(work, "sk2a-bot");
    const id = await sync("sk2a-routes", "");
    const server = createServer(
        createHandler({
            app,
            localOwner: true,
            listen: { host: "127.0.0.1", port: 0 },
            restart() {},
        }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;

    const call = async (path: string, method = "GET", body?: unknown) => {
        const response = await fetch(`${base}/${path}`, {
            method,
            headers: { "x-pocket": "1" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

        return { status: response.status, body: (await response.json()) as Record<string, any> };
    };

    const mounts = app.computer.activeBindMounts;

    // A saved bind is a draft until Recreate: rows follow what is mounted now.
    app.computer.activeBindMounts = async () => [
        { source: work, target: "/opt/live", mode: "ro" as const },
    ];

    try {
        const view = await call("skill-folders");

        assert.ok(view.body.builtin.some(({ kind, skills }: any) => kind === "pi" && skills >= 4));
        assert.deepEqual((await call("skill-folders/check", "POST", { path: "~" })).body.path, "~");
        const row = (await call("skill-folders/check", "POST", { path: own })).body;

        assert.deepEqual([row.status, row.skills, row.sample], ["ok", 2, ["gamma", "only-bot"]]);
        assert.deepEqual([row.computer, row.computerState], ["/opt/live/sk2a-bot", "mounted"]);
        assert.equal(
            (await call("skill-folders", "PUT", { revision: -1, folders: [] })).status,
            409,
        );
        const saved = await call("skill-folders", "PUT", {
            revision: view.body.revision,
            folders: [own],
        });

        assert.deepEqual(saved.body.folders[0].shadowed, ["gamma"]);
        const sheet = (await call(`bots/${id}/skills?folder=${encodeURIComponent(own)}`)).body;

        assert.ok(sheet.available.some(({ name }: { name: string }) => name === "only-bot"));
        assert.deepEqual([sheet.folders.editable, sheet.folders.rows[0].path], [true, own]);
        await call("skill-folders", "PUT", { revision: saved.body.revision, folders: [] });
    } finally {
        app.computer.activeBindMounts = mounts;
        server.closeAllConnections();
        server.close();
    }
});

test("profiles without tool_search or codemode receive granted default-deferred tools directly", async () => {
    const id = await sync("direct-deferred", "tools: [read, classify, schedule]");
    const offered = await tools(id);

    assert.ok(offered.includes("read"));
    assert.ok(offered.includes("classify"));
    assert.ok(offered.includes("schedule"));
});

test("an agent file's retired subagent grant reads as team, which is offered and callable in its place", async () => {
    const both = await sync("team-and-subagent", "tools: [read, subagent, team]\ndelegates: all");
    const older = await sync("subagent-only", "tools: [read, subagent]");
    const names = ["subagent", "team", "bot_delegate"];
    const inspect = async (id: ConversationId, phase: "tool" | "generation", task: number) =>
        names.map(
            (await app.toolPolicies.inspectTurnTools(id, task as TaskId, phase, names, context))
                .allowed,
        );

    assert.deepEqual(await inspect(both, "generation", 701), [false, true, true]);
    assert.deepEqual(await inspect(both, "tool", 702), [false, true, true]);
    // Bot mail without a list: bot_delegate is for live teammates only, not offered outside their work.
    assert.deepEqual(await inspect(older, "generation", 703), [false, true, false]);
    assert.deepEqual(await inspect(older, "tool", 704), [false, true, false]);
});

test("an agent file's own Session tools read sessions; dispatch stays the main bot's", async () => {
    const chosen = await sync("file-sessions", "tools: [read]\nsystem: {sessionTools: true}");
    const plain = await sync("plain-sessions", "tools: [read]");

    const dispatch = async (id: ConversationId) => {
        const allow = await app.toolPolicies.allows(id, context);

        return [allow("sessions"), allow("session_start"), allow("session_send")];
    };

    assert.deepEqual(await dispatch(chosen), [true, false, false]);
    assert.deepEqual(await dispatch(plain), [true, false, false]);
});

test("routing guidance omits tools the bot was not offered", async () => {
    const mail = await sync("routing-mail", "tools: []\nsystem: {sessionTools: false}");
    const sessions = await sync("routing-sessions", "tools: []\nsystem: {mail: false}");
    const mailPrompt = await promptSections(mail);
    const sessionPrompt = await promptSections(sessions);

    // Bot mail's own tool (bot_delegate) says how to use it; the rules name no retired surface.
    assert.doesNotMatch(
        mailPrompt.session_tools_rules!,
        /bot_intercom|bot_sessions|session_(start|send|follow)/,
    );
    assert.doesNotMatch(mailPrompt.guidelines!, /request_secret/);
    assert.match(sessionPrompt.session_tools_rules!, /session_follow to subscribe/);
    assert.doesNotMatch(
        sessionPrompt.session_tools_rules!,
        /bot_intercom|bot_delegate|Use session_(start|send)/,
    );
});

test("a Computer parent keeps a named Host bot child in the parent's Computer cwd", async (t) => {
    const target = await sync("broad-host-target", "tools: [read, write, bash]");
    const hostAgentsMd = join(app.cwdOf(target), "AGENTS.md");
    const path = join(agents, "computer-caller.md");

    writeFileSync(hostAgentsMd, "HOST_PRIVATE_AGENTS_DO_NOT_LEAK\n");
    t.after(() => unlinkSync(hostAgentsMd));
    writeFileSync(path, "---\nname: computer-caller\ntools: [read, team]\n---\nComputer caller.\n");
    await app.bots.syncAgentFiles();
    const parent = app.bots.list().find(({ bot }) => bot.file === path)!.conversationId;

    assert.equal(app.onHost(parent), false);
    assert.equal(app.onHost(target), true);
    await send(parent, "start broader host");
    const child = (await app.harness.snapshot(SubagentsDoc, parent, context))?.agents.broader
        ?.conversationId;

    assert.ok(child);
    assert.equal(app.onHost(child), false);
    assert.equal(app.cwdOf(child), app.cwdOf(parent));
    assert.ok(await app.toolPolicies.check(child, "write", context), "the caller has no write");
    assert.equal(await app.toolPolicies.check(child, "read", context), undefined);
    // Read again at each call: what the caller loses, its running child loses.
    await app.toolPolicies.save(owner(app), parent, { tools: ["team"] });
    assert.ok(await app.toolPolicies.check(child, "read", context));
    const childState = await app.harness.snapshot(AgentDoc, child, context);

    // The Host profile's AGENTS.md reaches its Computer worker at prompt time only, never its stored (forkable) state.
    assert.doesNotMatch(childState?.instructions ?? "", /HOST_PRIVATE_AGENTS_DO_NOT_LEAK/);
    assert.match(await workspaceSection(child), /HOST_PRIVATE_AGENTS_DO_NOT_LEAK/);

    await send(parent, "Seed a Computer fork");
    const first = (await app.transcripts.allEntries(parent, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const me = owner(app);
    const { id: fork } = await app.commands.fork(parent, me, { entryId: first.id });

    assert.equal(app.onHost(fork), false);
    assert.equal(app.cwdOf(fork), app.cwdOf(parent));
    assert.equal((await app.toolPolicies.allows(fork, context))("desktop"), true);
    await app.toolPolicies.save(me, parent, { tools: ["read"], system: { desktop: false } });
    assert.equal((await app.toolPolicies.allows(fork, context))("read"), true);
    assert.equal((await app.toolPolicies.allows(fork, context))("desktop"), false);
});

test("owner forks, nested and old ones too, follow the bot's live grants and revocations", async () => {
    const me = owner(app);
    const id = await sync("live-fork", "tools: [read, write]");
    const { id: fresh } = await startProfileSession(app, me, id, "live-fork-src");

    await send(fresh, "seed fork entry");
    const entryId = (await app.transcripts.allEntries(fresh, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!.id;
    const { id: fork } = await app.commands.fork(fresh, me, { entryId });
    const { id: nested } = await app.commands.fork(fork, me, { entryId });

    // A record from before forks followed their bot: its stored creation ceilings stay, and no longer count.
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(BotPoliciesDoc);

        doc.derivedTools = { ...doc.derivedTools, [String(nested)]: ["read"] };
        doc.derivedMcp = { ...doc.derivedMcp, [String(nested)]: [[]] };
    }, context);

    for (const granted of ["bash", "write"]) {
        const botSettings = granted === "write";

        await app.toolPolicies.save(me, id, { tools: ["read", granted], system: { botSettings } });

        for (const chat of [fresh, fork, nested]) {
            const allowed = await app.toolPolicies.allows(chat, context);

            assert.equal(allowed("bot_settings"), botSettings);
            assert.equal((await tools(chat)).includes("bot_settings"), botSettings);

            for (const name of ["bash", "write"]) {
                assert.equal((await tools(chat)).includes(name), name === granted);
                assert.equal(allowed(name), name === granted);
            }
        }
    }

    // Forks outlive the chat they came from, and still follow the bot.
    await app.commands.updateSession(fresh, me, { archived: true });
    const [removed] = await app.sessionCleanup.remove(me.id, [Number(fresh)]);

    assert.equal(removed?.done, true);
    await app.toolPolicies.save(me, id, { tools: ["read", "bash"] });

    for (const chat of [fork, nested]) {
        const allowed = await app.toolPolicies.allows(chat, context);

        assert.deepEqual([allowed("bash"), allowed("write")], [true, false]);
    }
});

test("a fork keeps its own Codemode exposure when the bot's changes", async () => {
    const me = owner(app);
    const id = await sync("fork-hiding", "tools: [read, write, codemode]\ncodemodeTools: write");
    const hidden = async (chat: ConversationId) => (await app.agentState(chat))?.modelTools;

    await send(id, "seed fork entry");
    const entryId = (await app.transcripts.allEntries(id, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!.id;
    const { id: fork } = await app.commands.fork(id, me, { entryId });

    for (const codemodeTools of [["read"], [], ["write", "read"]]) {
        await app.toolPolicies.save(me, id, { codemodeTools });
        assert.deepEqual((await app.toolPolicies.view(me, id)).codemodeTools, codemodeTools);
        assert.deepEqual(await hidden(fork), { remove: ["write"] });
    }

    const { id: nested } = await app.commands.fork(fork, me, { entryId });

    assert.deepEqual(await hidden(nested), { remove: ["write"] });

    // Without Codemode a hidden tool would be out of reach, so it is offered directly again.
    await app.toolPolicies.save(me, id, { tools: ["read", "write"] });
    assert.ok((await tools(fork)).includes("write"));
    assert.equal(await hidden(fork), undefined);

    // Granted again, it goes where the bot's list puts it.
    await app.toolPolicies.save(me, id, { tools: ["read", "codemode"] });
    assert.deepEqual(await hidden(fork), { remove: ["read"] });
    await app.toolPolicies.save(me, id, { tools: ["read", "write", "codemode"] });
    assert.deepEqual(await hidden(fork), { remove: ["read", "write"] });
});

test("private Host fork cannot pass a live-revoked tool to a newly spawned named subagent", async (t) => {
    const me = owner(app);
    const id = await sync("live-fork-named-caller", "tools: [read, write, team]");
    const { id: fresh } = await startProfileSession(app, me, id, "live-fork-named-src");

    await sync("broad-host-target", "tools: [read, write, bash]");
    await send(fresh, "seed fork entry");
    const entryId = (await app.transcripts.allEntries(fresh, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!.id;
    const { id: fork } = await app.commands.fork(fresh, me, { entryId });
    const callerFile = join(agents, "live-fork-named-caller.md");
    const original = readFileSync(callerFile, "utf8");

    // Revoke write in the live-following agent file without re-syncing declarations into the fork.
    writeFileSync(callerFile, original.replace("read, write, team", "read, team"));
    t.after(() => writeFileSync(callerFile, original));
    await send(fork, "start broader host");
    const child = (await app.harness.snapshot(SubagentsDoc, fork, context))?.agents.broader
        ?.conversationId;

    assert.ok(child);
    assert.deepEqual(await tools(child), ["read"]);
    assert.ok(await app.toolPolicies.check(child, "write", context));
});

test("private forks follow the bot's live MCP grants, nested ones too", async (t) => {
    const me = owner(app);
    const hadMcp = app.loader.enabled("nadi-mcp.ts");

    await app.setExtensionEnabled(me, "nadi-mcp.ts", true);
    await app.harness.commit(async (tx) => {
        const settings = await tx.doc(McpServersDoc);
        const catalog = await tx.doc(McpCatalogDoc);

        settings.generation = 1;
        settings.servers = [
            {
                name: "fixture",
                enabled: true,
                url: "http://127.0.0.1:1/mcp",
                timeout: 1,
                generation: 1,
                exposure: "direct",
                toolExposure: { read_hidden: "hidden" },
            },
        ];
        catalog.entries = [
            {
                generation: 1,
                discovery: { state: "discovered", checkedAt: 0 },
                tools: ["read_item", "read_other", "read_hidden", "write_item"].map((name) => ({
                    name,
                    description: "Fixture only",
                    inputSchema: { type: "object", properties: {} },
                    digest: name,
                })),
            },
        ];
    }, context);
    await app.mcp.syncExtensions();
    t.after(async () => {
        await app.harness.commit(async (tx) => {
            (await tx.doc(McpServersDoc)).servers = [];
            (await tx.doc(McpCatalogDoc)).entries = [];
        }, context);
        await app.mcp.syncExtensions();
        await app.setExtensionEnabled(me, "nadi-mcp.ts", hadMcp);
    });

    const id = await sync("live-fork-mcp", "tools: [read]\nmcp: ['fixture:read_*']");
    const { id: fresh } = await startProfileSession(app, me, id, "live-fork-mcp-src");

    await send(fresh, "seed mcp fork");
    const entryId = (await app.transcripts.allEntries(fresh, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!.id;
    const { id: wideFork } = await app.commands.fork(fresh, me, { entryId });

    await app.toolPolicies.save(me, id, { mcp: ["fixture:read_item", "fixture:read_hidden"] });

    const narrowedOffered = await tools(wideFork);
    const narrowedAllowed = await app.toolPolicies.allows(wideFork, context);
    const narrowedView = await app.toolPolicies.view(me, id, wideFork);

    assert.equal(narrowedOffered.includes("mcp__fixture__read_item"), true);
    assert.equal(narrowedAllowed("mcp__fixture__read_item"), true);
    assert.equal(narrowedOffered.includes("mcp__fixture__read_other"), false);
    assert.equal(narrowedAllowed("mcp__fixture__read_other"), false);
    assert.equal(
        narrowedView.thisChat?.tools.find(({ name }) => name === "mcp__fixture__read_item")?.state,
        "direct",
    );
    assert.equal(
        narrowedView.thisChat?.tools.find(({ name }) => name === "mcp__fixture__read_hidden")
            ?.state,
        "unavailable",
    );
    assert.equal(
        narrowedView.thisChat?.tools.find(({ name }) => name === "mcp__fixture__read_other"),
        undefined,
    );

    await app.toolPolicies.save(me, id, { mcp: [] });
    const { id: deniedFork } = await app.commands.fork(fresh, me, { entryId });

    await app.toolPolicies.save(me, id, { mcp: ["fixture:read_*", "fixture:write_item"] });
    await app.mcp.syncExtensions();

    const { id: nestedFork } = await app.commands.fork(deniedFork, me, { entryId });

    for (const fork of [deniedFork, nestedFork, wideFork]) {
        const offered = await tools(fork);
        const allowed = await app.toolPolicies.allows(fork, context);

        for (const name of ["read_item", "read_other", "write_item"]) {
            assert.equal(offered.includes(`mcp__fixture__${name}`), true);
            assert.equal(allowed(`mcp__fixture__${name}`), true);
        }
    }
});

function linuxMigration() {
    return { skip: process.platform !== "linux" && "the offline migration CLI requires Linux" };
}

test("eval children retain the minimal loadout and share only minimal lease options", async (t) => {
    const data = join(root, "child-trial-app");
    const dropIns = join(data, "extensions");

    mkdirSync(dropIns, { recursive: true });
    writeFileSync(
        join(dropIns, "trial-host.ts"),
        'export default host => { globalThis.childTrialHost = host; return { name: "trial-host" }; };',
    );
    const fixture = await openApp(scriptedModel(), data);

    t.after(() => fixture.close());
    await fixture.setExtensionEnabled(owner(fixture), "trial-host.ts", true);
    const { childTrialHost: host } = globalThis as unknown as { childTrialHost: NadiHost };
    const env = new NodeExecutionEnv({ cwd: work });
    const minimal = {
        visionModel: "faux/faux-vision",
        classifyModel: "frozen-classifier",
        admitClassifier: () => undefined,
        subagentModels: ["faux/faux-1"],
        subagentProfiles: [],
    } satisfies ConversationEnvOptions;
    const bot = { id: "trial", name: "Trial Bot", role: "Worker", kind: "computer" } as const;
    const extensions = ["coding-tools", "pocket-subagents", "noid-evals-trial"];
    const tools = ["read", "bash", "team", "eval_mcp"];

    for (const withBot of [false, true]) {
        const source = await fixture.harness.commit(async (tx) => {
            const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

            Object.assign(await tx.doc(AgentDoc, id), {
                cwd: "eval://child/1",
                extensions: withBot
                    ? [
                          ...extensions,
                          "pocket-prompt",
                          "pocket-tool-search",
                          "noid-repeat-guard",
                          "noid-approvals",
                          "pocket-artifacts",
                      ]
                    : extensions,
                tools: withBot ? [...tools, "ask", "memory", "samsk_get", "chat_search"] : tools,
            });

            return id;
        }, context);
        const options = withBot
            ? ({ ...minimal, bot, functionModels: { visionMode: "describe" } } as const)
            : minimal;
        const release = host.registerConversationEnv(source, env, options);
        const child = await fixture.harness.commit(async (tx) => {
            const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

            await host.deriveTools(tx, source, id, undefined, ["pocket-artifacts"]);
            assert.equal(host.inheritConversationEnv!(source, id), true);

            return id;
        }, context);
        const state = await fixture.harness.snapshot(AgentDoc, child, context);

        assert.deepEqual(state?.extensions, [
            "coding-tools",
            "pocket-subagents",
            "noid-evals-trial",
        ]);
        assert.deepEqual(state?.tools, ["read", "bash"]);
        assert.equal(fixture.envFor(child), env);
        assert.deepEqual(fixture.trialEnvOptions(child), minimal);
        assert.equal(fixture.bots.of(source), undefined);
        release();
    }
});

const trialBot = { kind: "computer", id: "test", name: "Trial", role: "" } as const;

test("trial projection follows real Computer files, including defaults, exclusions and Codemode", async (t) => {
    const prior = app.config.functionModels.visionMode;

    app.config.setFunctionModel("visionMode", "on-demand");
    t.after(() => app.config.setFunctionModel("visionMode", prior));
    const cases = [
        "",
        "tools: []\nsystem: {chatSearch: false}",
        "tools: [read, request_capability]",
        "tools: [read]\nexcludeTools: [vision_analyze]",
        "toolGroups: code-read\nexcludeTools: [grep]",
        "tools: [read, classify]",
        "tools: [read, write, codemode]\ncodemodeTools: [write]",
    ];

    for (const [i, fields] of cases.entries()) {
        const name = "trial-projection-" + i;
        const path = join(agents, name + ".md");

        writeFileSync(path, `---\nname: ${name}\n${fields}\n---\nFixture.\n`);
        await app.bots.syncAgentFiles();
        const { conversationId, bot } = app.bots.list().find((row) => row.bot.file === path)!;

        assert.equal(bot.kind, "computer");
        const agent = await (await app.conversation(conversationId)).agent(context);
        const file = app.bots.agentFiles().find((f) => f.path === path)!;
        const projected = app.toolPolicies.trialProfile(file, trialBot, "on-demand");
        const hidden = new Set(
            app.toolPolicies.trialHidden(
                projected.tools,
                projected.codemodeTools,
                agent.extensions.map((extension) => extension.name),
            ),
        );
        const waiting = new Set(agent.deferred.map((tool) => tool.name));
        const direct = projected.tools.filter((n) => !hidden.has(n) && !waiting.has(n));
        const eligible = (names: string[]) =>
            names
                .filter(
                    (n) =>
                        classifyTrialTool(n) !== "deny" && n !== "eval_mcp" && n !== "chat_search",
                )
                .sort();

        assert.equal(
            projected.tools.includes("chat_search"),
            !fields.includes("chatSearch: false"),
        );

        assert.deepEqual(eligible(direct), eligible(agent.tools.map((tool) => tool.name)), fields);
        assert.deepEqual(
            eligible(projected.tools),
            eligible([
                ...new Set(
                    [...agent.tools, ...agent.callable, ...agent.deferred].map((tool) => tool.name),
                ),
            ]),
            fields,
        );

        if (fields.includes("codemodeTools")) {
            assert.deepEqual([...hidden], ["write"]);
        }
    }
});

test("preview resolves the full follower binding or stays closed", () => {
    const templates = join(home, TEMPLATES_FILE);

    mkdirSync(join(home, ".agents", "nadi"), { recursive: true });
    const recipe = {
        tools: ["read"],
        toolGroups: [],
        excludeTools: [],
        mcp: [],
        system: {
            mail: false,
            desktop: false,
            chatSearch: false,
            botSettings: false,
            sessionTools: false,
        },
    };

    writeFileSync(templates, "templates:\n  base: " + JSON.stringify(recipe) + "\n");
    const path = join(agents, "trial-follower.md");

    for (const [mode, expected] of [
        ["follow", ["read"]],
        ["folow", []],
    ] as const) {
        writeFileSync(
            path,
            `---\nname: Trial follower\ntools: [write]\nnadi: {template: base, templateMode: ${mode}, templateOverrides: {mcp: [fixture]}}\n---\nFixture.\n`,
        );
        const file = app.bots.agentFiles().find((f) => f.path === path)!;
        const preview = app.toolPolicies.trialProfile(file, trialBot, undefined);

        assert.deepEqual(preview.tools, expected);
        assert.deepEqual(preview.mcp, mode === "follow" ? ["fixture"] : []);
    }
});

type CapturedRequest = {
    transcript: TranscriptContext;
    tag: string;
    tools: string[];
    sections: Record<string, string>;
};

function upfrontScriptedModel(capturedRequests: CapturedRequest[]) {
    return scriptedModel((req) => {
        const system = (
            req as {
                messages: {
                    role: string;
                    toolsAdded?: { name: string }[];
                    sections?: Record<string, string>;
                }[];
            }
        ).messages.find((m) => m.role === "system");
        const last = lastText(req);

        capturedRequests.push({
            transcript: req,
            tag: last.text,
            tools: (system?.toolsAdded ?? []).map((each) => each.name),
            sections: system?.sections ?? {},
        });

        if (last.role === "user" && ["warm", "update"].includes(last.text)) {
            const call =
                last.text === "warm"
                    ? fauxToolCall("samsk_add", { kind: "fact", rule: "Automatic write" })
                    : fauxToolCall("samsk_update", { id: "m-0123456789abcdef", rule: "Change" });

            return fauxAssistantMessage([call], { stopReason: "toolUse" });
        }

        if (last.role === "user" && last.text.startsWith("delegate-to-peer")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("bot_delegate", {
                        profile: "PeerBot",
                        chat: "new",
                        brief: "delegated-rf-check",
                        reason: "Check delegated feedback",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        if (last.role === "user" && last.text.startsWith("spawn-subagent")) {
            return fauxAssistantMessage(
                [
                    fauxToolCall("team", {
                        action: "start",
                        mode: "quick",
                        name: "helper",
                        message: "sub-check",
                    }),
                ],
                { stopReason: "toolUse" },
            );
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
}

async function setupUpfrontToolsFixture(t: TestContext, modelId = "faux-1") {
    const data = mkdtempSync(join(root, "upfront-tools-"));
    const capturedRequests: CapturedRequest[] = [];
    const fx = await openApp(upfrontScriptedModel(capturedRequests), data);

    t.after(() => fx.close());
    const me = owner(fx);

    fx.config.lastModel = { provider: "faux", modelId, thinkingLevel: "off" };

    await fx.setExtensionEnabled(me, "nadi-external-history.ts", true);
    await fx.setExtensionEnabled(me, "nadi-feedback.ts", true);
    await fx.setExtensionEnabled(me, "background.ts", true);
    await fx.setExtensionEnabled(me, "nadi-samskara.ts", true);

    const { bot, id: botChat } = await fx.bots.create(me, {
        name: "EligibilityBot",
        kind: "host",
        folder: work,
    });

    await fx.toolPolicies.save(me, botChat, {
        tools: [
            "read",
            "codemode",
            "team",
            "external_history_search",
            "external_history_read",
            "background",
            "report_feedback",
            "samsk_context",
            "samsk_add",
        ],
        codemodeTools: ["external_history_search", "samsk_context"],
        delegates: "all",
    });
    const { bot: peer, id: peerChat } = await fx.bots.create(me, {
        name: "PeerBot",
        kind: "host",
        folder: work,
    });

    await fx.toolPolicies.save(me, peerChat, {
        tools: ["read", "report_feedback", "samsk_add"],
        delegates: "all",
    });

    const sayTag = async (id: ConversationId, tag: string) => {
        const sub = await fx.commands.submit(id, me, {
            text: tag,
            requestId: `u:${me.id}:${tag}-${id}`,
        });

        await (await fx.harness.submission(sub.submissionId, context))!.wait(context);

        return capturedRequests.at(-1)!;
    };

    const submit = async (requestId: string, content = requestId) => {
        const chat = await fx.conversation(botChat);
        const start = capturedRequests.length;

        await (await chat.submit({ type: "input", content, requestId }, context)).wait(context);

        return capturedRequests[start]!;
    };

    return { fx, me, bot, peer, botChat, capturedRequests, sayTag, submit };
}

async function routePayload(request: CapturedRequest, midConvo: boolean) {
    const models = { streamSimple } as Parameters<typeof installSharedPromptCache>[0];

    installSharedPromptCache(models, () => true);
    const route: Model<"openai-responses"> = {
        ...scriptedModel().getModel("faux-1")!,
        api: "openai-responses",
        provider: "custom-route",
        reasoning: true,
        id: "codex/gpt-6.1-luna-282kcontext",
        baseUrl: "http://127.0.0.1:0/v1",
        compat: {
            supportsToolSearch: true,
            supportsAdditionalTools: true,
            supportsMidConvoSystemMessages: midConvo,
            supportsStrictMode: true,
        },
    };
    let body = "";

    await models
        .streamSimple(route, request.transcript, {
            apiKey: "test",
            sessionId: "cache-chat",
            fetch: async (_url, init) => {
                body = String(init?.body);

                return new Response(
                    'data: {"type":"response.completed","response":{"id":"r1","status":"completed","output":[]}}\n\n',
                    {
                        headers: { "content-type": "text/event-stream" },
                    },
                );
            },
        })
        .result();

    return JSON.parse(body) as { input: { role?: string }[]; prompt_cache_key: string };
}

test("private automatic turns preserve the serialized Route prefix and refuse withheld calls", async (t) => {
    const chat = await setupUpfrontToolsFixture(t, "faux-native");
    const direct = await chat.submit(ownRequest(chat.me.id, "owner-cache"));
    const warm = await chat.submit(requestFor(chat.me.id, `warm-${chat.botChat}-1`), "warm");
    const ownerWire = await routePayload(direct, true);
    const autoWire = await routePayload(warm, true);
    const collapsed = await routePayload(warm, false);
    const prefix = ownerWire.input.length;

    assert.match(JSON.stringify(ownerWire.input[0]), /samsk_add/);
    assert.match(ownerWire.prompt_cache_key, /^nw3:/);
    assert.equal(autoWire.prompt_cache_key, ownerWire.prompt_cache_key);
    assert.equal(JSON.stringify(autoWire.input.slice(0, prefix)), JSON.stringify(ownerWire.input));
    assert.match(JSON.stringify(autoWire.input.slice(prefix)), /<turn_limits>.*samsk_add/s);
    const firstUser = collapsed.input.findIndex((i) => i.role === "user");

    assert.ok(firstUser > 0);
    assert.match(JSON.stringify(collapsed.input.slice(0, firstUser)), /<turn_limits>.*samsk_add/s);
    assert.match(chat.capturedRequests.at(-1)!.tag, /Samskara writes reach only/);
});

test("only private automatic turns keep withheld declarations", async (t) => {
    const { fx, me, botChat, submit, sayTag, capturedRequests } = await setupUpfrontToolsFixture(t);

    await fx.toolPolicies.save(me, botChat, {
        tools: ["read", "samsk_add", "samsk_update", "report_feedback"],
        delegates: [],
    });
    const direct = await sayTag(botChat, "written");

    assert.match(direct.sections.turn_limits ?? "", /samsk_update/);
    assert.ok(!direct.tools.includes("samsk_update"));

    for (const id of [
        requestFor(me.id, "pulse-1-2"),
        requestFor(me.id, "summary-2026-12-21"),
        ownRequest(me.id, "schedule-1-0"),
    ]) {
        const auto = await submit(id, "update");

        assert.match(capturedRequests.at(-1)!.tag, /Samskara writes reach only/);
        assert.match(auto.sections.turn_limits ?? "", /bot_delegate, samsk_add, samsk_update/);
        assert.ok(auto.tools.includes("samsk_add") && auto.tools.includes("samsk_update"));
        assert.ok(!auto.tools.includes("bot_delegate"));
    }

    assert.ok(!(await submit(requestFor("guest", "pulse-1-3"))).tools.includes("samsk_add"));
    fx.config.addInvite("share", {
        createdBy: me.id,
        expiresAt: fx.now() + 60_000,
        role: "guest",
        session: String(botChat),
    });
    assert.ok(!(await submit(requestFor(me.id, "pulse-1-4"))).tools.includes("samsk_add"));
    fx.config.removeInvite("share");
    await fx.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(botChat)]!.program = {
            root: 42 as TaskId,
            inputHash: "test",
            grantHash: "test",
        };
    }, context);
    assert.ok(!(await submit(requestFor(me.id, "pulse-1-5"))).tools.includes("samsk_add"));
});

test("upfront tool availability filters direct and Codemode catalogs and emits turn_limits only when withheld", async (t) => {
    const { fx, me, bot, peer, botChat, capturedRequests, sayTag } =
        await setupUpfrontToolsFixture(t);

    // 1. Direct private owner turn + owner fork of bot chat: eligible tools stay offered, no turn_limits emitted.
    const direct = await sayTag(botChat, "direct");

    assert.ok(direct.tools.includes("report_feedback"));
    assert.ok(direct.tools.includes("bot_delegate"));
    assert.match(direct.sections.codemode ?? "", /external_history_search/);
    assert.equal(direct.sections.turn_limits, undefined);

    const reply = (await fx.transcripts.allEntries(botChat, false)).findLast(
        ({ kind }) => kind === "assistant",
    )!;
    const { id: forkChat } = await fx.commands.fork(botChat, me, { entryId: reply.id });
    const forkReq = await sayTag(forkChat, "fork-delegate");

    assert.ok(forkReq.tools.includes("bot_delegate"));
    assert.equal(forkReq.sections.turn_limits, undefined);

    // 2. Valid delegated bot turn keeps report_feedback and Group room keeps bot_delegate!
    await sayTag(botChat, "delegate-to-peer");
    await until(
        () => capturedRequests.some((r) => r.tag.includes("delegated-rf-check")),
        "delegated peer ran",
    );
    const delegatedReq = capturedRequests.find((r) => r.tag.includes("delegated-rf-check"))!;

    assert.ok(delegatedReq.tools.includes("report_feedback"));
    assert.match(delegatedReq.sections.turn_limits ?? "", /samsk_add/);
    assert.ok(!delegatedReq.tools.includes("samsk_add"));

    const group = await fx.groups.create(me, {
        name: "Upfront Group",
        members: [bot.id, peer.id],
    });

    await fx.groups.send(me, group.id, { text: `@EligibilityBot hello` });
    await until(async () => !(await fx.groups.get(me, group.id)).answering, "group answered");
    const groupReq = capturedRequests.at(-1)!;

    assert.ok(groupReq.tools.includes("bot_delegate"));
    assert.ok(groupReq.tools.includes("report_feedback"));
    assert.match(groupReq.sections.turn_limits ?? "", /samsk_add/);
    assert.ok(!groupReq.tools.includes("samsk_add"));

    // 3. Subagent withholds bot_delegate, report_feedback, external_history_* in beforeRequest + turn_limits.
    await sayTag(botChat, "spawn-subagent");
    await until(() => capturedRequests.some((r) => r.tag === "sub-check"), "subagent child ran");
    const subReq = capturedRequests.find((r) => r.tag === "sub-check")!;

    assert.ok(!subReq.tools.includes("bot_delegate"));
    assert.ok(!subReq.tools.includes("report_feedback"));
    assert.ok(!subReq.tools.includes("external_history_search"));
    assert.match(subReq.sections.turn_limits ?? "", /external_history_search/);
    assert.match(subReq.sections.turn_limits ?? "", /report_feedback/);
    assert.match(subReq.sections.turn_limits ?? "", /samsk_context/);

    // 4. External/unproven turn on botChat: withholds external_history, background, report_feedback, samsk_*.
    const extSub = await fx.conversation(botChat).then((c) =>
        c.submit(
            {
                type: "input",
                content: "external-event",
                requestId: "hook-relay-upfront-1",
            },
            context,
        ),
    );

    await extSub.wait(context);
    const shared = capturedRequests.at(-1)!;

    assert.ok(!shared.tools.includes("external_history_read"));
    assert.ok(!shared.tools.includes("report_feedback"));
    assert.ok(!shared.tools.includes("background"));
    assert.doesNotMatch(shared.sections.codemode ?? "", /external_history_search/);
    assert.doesNotMatch(shared.sections.codemode ?? "", /samsk_context/);
    const warning = /Unavailable in this turn \(do not call — calls will be refused\):/;

    assert.match(shared.sections.turn_limits ?? "", warning);
    assert.match(shared.sections.turn_limits ?? "", /external_history_search/);
    assert.match(shared.sections.turn_limits ?? "", /report_feedback/);
    assert.match(shared.sections.turn_limits ?? "", /samsk_context/);
});

test("tool_search hides ineligible deferred tools in tool phase", async (t) => {
    const toolSearchScript = scriptedModel((req) => {
        const { role, text } = lastText(req);

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText(text)]);
        }

        return fauxAssistantMessage([fauxToolCall("tool_search", { query: "background" })], {
            stopReason: "toolUse",
        });
    });
    const tsData = mkdtempSync(join(root, "upfront-tool-search-"));
    const tsFx = await openApp(toolSearchScript, tsData);

    t.after(() => tsFx.close());
    const tsMe = owner(tsFx);

    tsFx.config.lastModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };

    await tsFx.setExtensionEnabled(tsMe, "background.ts", true);
    const { id: tsBot } = await tsFx.bots.create(tsMe, {
        name: "SearchBot",
        kind: "host",
        folder: work,
    });

    await tsFx.toolPolicies.save(tsMe, tsBot, {
        tools: ["read", "background", "report_feedback"],
        delegates: "all",
    });

    tsFx.config.addInvite("inv-ts", {
        createdBy: tsMe.id,
        expiresAt: tsFx.now() + 60_000,
        role: "guest",
        session: String(tsBot),
    });
    const tsSub = await tsFx.commands.submit(tsBot, tsMe, {
        text: "search background",
        requestId: `u:${tsMe.id}:ts-inv`,
    });

    await (await tsFx.harness.submission(tsSub.submissionId, context))!.wait(context);
    tsFx.config.removeInvite("inv-ts");
    const tsResult = await tsFx.conversation(tsBot).then((c) => c.context(context));
    const toolResultText = JSON.stringify(
        tsResult.entries.filter((e) => e.kind === "pi.tool-result").at(-1),
    );

    assert.doesNotMatch(toolResultText, /Loaded background/);
});

test("inspectTurnTools memoizes per (id, taskId, phase), probes missing candidates, and invalidates on policy commits", async (t) => {
    const fx = await openApp(
        scriptedModel(() => fauxAssistantMessage([fauxText("ok")])),
        mkdtempSync(join(root, "turn-tools-memo-")),
    );

    t.after(() => fx.close());
    const me = owner(fx);
    const { id: botChat } = await fx.bots.create(me, {
        name: "MemoBot",
        kind: "host",
        folder: work,
    });

    await fx.toolPolicies.save(me, botChat, {
        tools: ["read", "report_feedback", "samsk_context"],
        delegates: "all",
    });

    const allowsSpy = t.mock.method(fx.toolPolicies, "allows");
    const feedbackSpy = t.mock.method(fx, "authorizeFeedbackTurn");
    const samskaraSpy = t.mock.method(fx, "samskaraTurnEligibility");
    const inspect = (task: TaskId, phase: "tool" | "generation", names: string[]) =>
        fx.toolPolicies.inspectTurnTools(botChat, task, phase, names, context);
    const task1 = 101 as TaskId;
    const [first, second] = await Promise.all([
        inspect(task1, "generation", ["report_feedback"]),
        inspect(task1, "generation", ["report_feedback"]),
    ]);

    assert.equal(allowsSpy.mock.callCount(), 1);
    assert.equal(feedbackSpy.mock.callCount(), 1);
    assert.equal(samskaraSpy.mock.callCount(), 0);
    assert.deepEqual(first.withheld, second.withheld);

    // Expanding candidates reuses base & feedback probes while still probing the new samskara tool.
    await inspect(task1, "generation", ["report_feedback", "samsk_context"]);
    assert.equal(allowsSpy.mock.callCount(), 1);
    assert.equal(feedbackSpy.mock.callCount(), 1);
    assert.equal(samskaraSpy.mock.callCount(), 1);

    // Policy mutation invalidates immediately, even for the same (id, taskId, phase).
    await fx.toolPolicies.save(me, botChat, { tools: ["read"], delegates: "all" });
    allowsSpy.mock.resetCalls();
    const afterSave = await inspect(task1, "generation", ["report_feedback"]);

    assert.equal(allowsSpy.mock.callCount(), 1);
    assert.equal(afterSave.allowed("report_feedback"), false);

    // Different phase or taskId does not reuse the cached entry.
    await inspect(task1, "tool", ["read"]);
    await inspect(102 as TaskId, "generation", ["read"]);
    assert.equal(allowsSpy.mock.callCount(), 3);
});

test("a restart upgrades stored subagent grants to team, never where subagent was excluded", async (t) => {
    const dir = join(root, "retired-subagent-upgrade");
    let fx = await openApp(scriptedModel(), dir);

    const made = async (name: string) => {
        const { id } = await fx.bots.create(owner(fx), { name, kind: "host", folder: work });

        await fx.toolPolicies.save(owner(fx), id, { tools: ["read"] });

        return { id, bot: fx.bots.of(id)!.id };
    };

    const quick = await made("Legacy Quick");
    const grouped = await made("Legacy Grouped");
    const { id: plain } = await fx.commands.createSession(owner(fx), { cwd: work });

    // As a server before team ran quick workers stored them.
    await fx.harness.commit(async (tx) => {
        const { bots } = await tx.doc(BotPoliciesDoc);

        bots[quick.bot]!.override = { tools: ["read", "subagent"] };
        bots[grouped.bot]!.override = {
            tools: ["read"],
            toolGroups: ["noid-subagent-tools"],
            excludeTools: ["subagent", "write"],
        };
        // A template now grants team where it granted subagent: the override's exclusion keeps it out.
        bots[grouped.bot]!.templateOverrides = { excludeTools: ["subagent"] };
        Object.assign(await tx.doc(AgentDoc, plain), {
            tools: ["read", "subagent"],
            modelTools: { add: ["subagent"], remove: [] },
        });
    }, context);
    await fx.close();
    fx = await openApp(scriptedModel(), dir);
    t.after(() => fx.close());
    const { bots } = (await fx.harness.snapshot(BotPoliciesDoc, context))!;
    const state = await fx.harness.snapshot(AgentDoc, plain, context);
    const lists = [state?.tools as string[], (state?.modelTools as { add: string[] }).add];

    assert.deepEqual(bots[quick.bot]!.override, { tools: ["read", "team"] });
    assert.deepEqual(bots[grouped.bot]!.override, {
        tools: ["read"],
        toolGroups: [],
        excludeTools: ["write"],
    });
    assert.deepEqual(bots[grouped.bot]!.templateOverrides, { excludeTools: ["team"] });
    assert.equal((await fx.toolPolicies.allows(quick.id, context))("team"), true);
    assert.equal((await fx.toolPolicies.allows(grouped.id, context))("team"), false);
    assert.deepEqual(
        lists.map((names) => [names.includes("team"), names.includes("subagent")]),
        [
            [true, false],
            [true, false],
        ],
    );
});
